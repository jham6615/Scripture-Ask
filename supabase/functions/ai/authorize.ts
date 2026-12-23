// Decides whether a caller may use the model and which usage bucket the request counts against.
// Kept apart from index.ts so the order of checks can be tested (see supabase/tests/authorize.test.ts).

import type { RcCheck } from './premium.ts';

export type Kind = 'chat' | 'suggestions';
export type Caller = { id: string; isAnonymous: boolean };
/** An allowed request, and every bucket it was counted in (so all of them can be given back). */
export type Grant = { subject: string; buckets: string[] };
export type Denial = { status: number; code: 'auth_required' | 'paywall' | 'rate_limited'; error: string };
export type Limits = {
  freeChat: number;
  premiumDaily: number;
  /** Premium questions in a calendar month; 0 = no monthly limit. Past it the reader is only slowed (premiumSlowedDaily). */
  premiumMonthly: number;
  premiumSlowedDaily: number;
  suggestionsDaily: number;
  rcChecksDaily: number;
  /** Failed requests given back per user per day. OpenAI bills some of them, so it can't be endless. */
  refundsDaily: number;
};

export const PAYWALL: Denial = {
  status: 402,
  code: 'paywall',
  error: 'You have used your free question. Start Premium to keep asking.',
};
export const RATE_LIMITED: Denial = {
  status: 429,
  code: 'rate_limited',
  error: 'You have reached the fair-use limit for now. You can ask again within 24 hours.',
};

export type AuthorizeDeps = {
  /** Take one unit from a usage bucket; false when the bucket is full. Throws if it can't be recorded. */
  consume(subject: string, bucket: string, limit: number): Promise<boolean>;
  /** Give back one unit taken from a bucket (ai_refund). Failures are ignored. */
  refund(subject: string, bucket: string): Promise<void>;
  premium: {
    fromTable(userId: string): Promise<boolean>;
    confirmWithRevenueCat(userId: string): Promise<RcCheck>;
    /** False when no RevenueCat key is configured. */
    canAskRevenueCat: boolean;
  };
  limits: Limits;
  /** Today's date as YYYY-MM-DD (UTC), for the daily buckets (see utcDay). */
  today(): string;
};

/** A date as YYYY-MM-DD in UTC: the key of the daily usage buckets. */
export const utcDay = (date: Date): string => date.toISOString().slice(0, 10);

/** The caller as this module needs it, from the Supabase user that auth.getUser returned. */
export function callerFromUser(user: { id: string; is_anonymous?: boolean }): Caller {
  // Only an explicit true counts as anonymous; a missing flag costs at most one RevenueCat check.
  return { id: user.id, isAnonymous: user.is_anonymous === true };
}

export function createAuthorizer(deps: AuthorizeDeps) {
  const take = async (subject: string, bucket: string, limit: number, onFull: Denial): Promise<Grant | Denial> =>
    (await deps.consume(subject, bucket, limit)) ? { subject, buckets: [bucket] } : onFull;

  return async function authorize(caller: Caller, kind: Kind): Promise<Grant | Denial> {
    const subject = `user:${caller.id}`;

    if (kind === 'suggestions') {
      return take(subject, `suggest:${deps.today()}`, deps.limits.suggestionsDaily, RATE_LIMITED);
    }
    if (await deps.premium.fromTable(caller.id)) return premiumChat(subject);

    const free = await take(subject, 'free_chat', deps.limits.freeChat, PAYWALL);
    if (!('code' in free)) return free;

    // About to show the paywall. A real account may have paid while its webhook went missing, so ask
    // RevenueCat first. Anonymous users can't buy (the paywall asks them to sign in), so skip them.
    if (!caller.isAnonymous && deps.premium.canAskRevenueCat) {
      const bucket = `rc_check:${deps.today()}`;
      if (await mayAskRevenueCat(subject, bucket)) {
        const answer = await deps.premium.confirmWithRevenueCat(caller.id);
        if (answer === 'premium') return premiumChat(subject);
        // RevenueCat couldn't be asked: don't count the check, so an outage doesn't use up the day's
        // checks and lock a payer out after RevenueCat recovers.
        if (answer === 'unavailable') await giveBack(subject, bucket);
      }
    }
    return free;
  };

  /**
   * A Premium question counts against the day and, when there is a monthly limit, the month. Once the month is used up, the reader still gets
   * premiumSlowedDaily a day, so "ask again within 24 hours" is always true. supabase/queries/heavy-users.sql
   * lists who came close.
   */
  async function premiumChat(subject: string): Promise<Grant | Denial> {
    const day = deps.today();
    const dayBucket = `chat:${day}`;
    const monthBucket = `chat_month:${day.slice(0, 7)}`;
    const { premiumDaily, premiumMonthly, premiumSlowedDaily } = deps.limits;

    if (premiumMonthly === 0) {
      if (await deps.consume(subject, dayBucket, premiumDaily)) return { subject, buckets: [dayBucket] };
      await noteHit(subject, day);
      return RATE_LIMITED;
    }

    const inMonth = await deps.consume(subject, monthBucket, premiumMonthly);
    if (await deps.consume(subject, dayBucket, inMonth ? premiumDaily : premiumSlowedDaily)) {
      return { subject, buckets: inMonth ? [dayBucket, monthBucket] : [dayBucket] };
    }
    if (inMonth) await giveBack(subject, monthBucket);
    await noteHit(subject, day);
    return RATE_LIMITED;
  }

  /** Count a Premium question that was turned away. Only for the owner's list, so a failure is ignored. */
  async function noteHit(subject: string, day: string): Promise<void> {
    try {
      await deps.consume(subject, `hit:${day}`, 1_000_000);
    } catch {
      // Ignored: the reader gets the same answer either way.
    }
  }

  /**
   * At most limits.rcChecksDaily RevenueCat checks per user per day, so tapping send on the paywall
   * over and over doesn't call RevenueCat every time. Counted in ai_usage like the other buckets. If
   * the count can't be recorded, skip the check: the user gets the paywall they'd have got anyway.
   */
  async function mayAskRevenueCat(subject: string, bucket: string): Promise<boolean> {
    try {
      return await deps.consume(subject, bucket, deps.limits.rcChecksDaily);
    } catch {
      return false;
    }
  }

  async function giveBack(subject: string, bucket: string): Promise<void> {
    try {
      await deps.refund(subject, bucket);
    } catch {
      // Ignored: at worst the check counts against today's cap.
    }
  }
}

/**
 * Give a failed request back, at most limits.refundsDaily times per user per day. Never throws.
 * Suggestion cards load on their own and fail unseen, so their refunds are counted apart: during an outage
 * they would otherwise use up the refunds that a reader's one free question depends on.
 */
export async function refundGrant(
  deps: Pick<AuthorizeDeps, 'consume' | 'refund' | 'limits' | 'today'>,
  grant: Grant,
): Promise<void> {
  const kind = grant.buckets[0].startsWith('suggest:') ? 'refund_suggest' : 'refund';
  try {
    if (!(await deps.consume(grant.subject, `${kind}:${deps.today()}`, deps.limits.refundsDaily))) return;
  } catch {
    // The refund couldn't be counted: give it back anyway, the failure wasn't the reader's.
  }
  await Promise.all(grant.buckets.map((bucket) => deps.refund(grant.subject, bucket).catch(() => {})));
}
