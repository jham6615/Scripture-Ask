// Who gets premium answers, kept apart from index.ts so it can be tested without a live project
// (see supabase/tests/premium.test.ts).
//
// The fast path reads public.entitlements, which the RevenueCat and Stripe webhooks keep up to date.
// Webhooks can be lost (RevenueCat stops retrying after about 80 minutes), so before refusing a
// signed-in user, authorize.ts asks RevenueCat itself (confirmWithRevenueCat) and this module writes
// the answer back to the table. That also corrects what the app sees, since the app reads the same rows.
//
// Those writes never replace a row that changed while RevenueCat was being asked: a webhook that
// landed meanwhile is newer than RevenueCat's answer.

import { ENTITLEMENT_GRACE_MS, entitlementActive, type EntitlementRow } from '../_shared/entitlement.ts';

/** What RevenueCat says about a customer's premium entitlement right now (expiresAt: ISO 8601, null = no expiry). */
export type RcPremium = { active: true; expiresAt: string | null } | { active: false };

/** Ask RevenueCat about one Supabase user. Throws when RevenueCat can't be reached or answers with an error. */
export type RcLookup = (userId: string) => Promise<RcPremium>;

/**
 * What confirmWithRevenueCat found: RevenueCat says premium, RevenueCat says not premium, or
 * RevenueCat couldn't be asked (no key, network error, timeout or an error answer).
 */
export type RcCheck = 'premium' | 'not_premium' | 'unavailable';

type DbError = { code?: string; message: string };
type DbResult<T = unknown> = { data: T | null; error: DbError | null };

/** The slice of the Supabase client used here. Query builders resolve to { data, error } and don't throw. */
// deno-lint-ignore no-explicit-any
export type Db = { from(table: 'entitlements'): any };

/** Status written on rows this module changes, so they can be told apart from webhook writes. */
export const RC_SYNC_STATUS = 'RC_API_SYNC';

/**
 * A grant saved from RevenueCat's answer lasts at most this long (plus the usual grace), even when the
 * subscription runs for a year or has no expiry. Normally a webhook writes the real period well before
 * then; if it never does, the next refused request asks RevenueCat again. This bounds the damage from a
 * stale or wrong answer (for example one that raced a revoking webhook, or a purchase that later moved
 * to another account), and re-checks open-ended promotional grants, which RevenueCat revokes by moving
 * their expiry earlier.
 */
export const RC_SYNC_MAX_MS = 7 * 24 * 60 * 60 * 1000;

const log = (message: string) => console.error(`[ai premium] ${message}`);

export function createPremiumCheck(db: Db, lookup: RcLookup | null, now: () => number = Date.now) {
  /** Premium according to public.entitlements alone. Throws if the table can't be read. */
  async function fromTable(userId: string): Promise<boolean> {
    const { data, error } = (await db
      .from('entitlements')
      .select('is_active, current_period_end')
      .eq('user_id', userId)) as DbResult<EntitlementRow[]>;
    if (error) throw new Error(`entitlement check failed: ${error.message}`);
    const nowMs = now();
    return (data ?? []).some((row) => entitlementActive(row, nowMs));
  }

  /**
   * Ask RevenueCat whether this user has premium, and write the answer into their 'apple' row (the
   * row RevenueCat's webhook keeps). Only call this when fromTable said no; authorize.ts also caps how
   * often it runs per user. Never throws. On 'premium' the user gets in even if saving the answer
   * failed; on 'unavailable' nothing is written and the caller refuses as it would have without this.
   */
  async function confirmWithRevenueCat(userId: string): Promise<RcCheck> {
    if (!lookup) return 'unavailable';
    // Rows written after this moment are newer than RevenueCat's answer: the writes below skip them.
    const startedIso = new Date(now()).toISOString();
    let rc: RcPremium;
    try {
      rc = await lookup(userId);
    } catch (e) {
      log(`RevenueCat lookup failed for ${userId}: ${e instanceof Error ? e.message : e}`);
      return 'unavailable';
    }
    const nowMs = now();

    if (rc.active) {
      await saveGrant(userId, rc.expiresAt, nowMs, startedIso).catch((e) => log(`saving premium for ${userId} threw: ${e}`));
      return 'premium';
    }

    // The app treats any is_active row as premium. Switch off an 'apple' row whose period ended more
    // than the grace ago, so the app shows the paywall instead of "Premium is still activating".
    // Rows still inside their period are left alone (a webhook may be about to update them).
    const { error } = (await db
      .from('entitlements')
      .update({ is_active: false, status: RC_SYNC_STATUS, updated_at: new Date(nowMs).toISOString() })
      .eq('user_id', userId)
      .eq('source', 'apple')
      .eq('is_active', true)
      .lt('current_period_end', new Date(nowMs - ENTITLEMENT_GRACE_MS).toISOString())
      .lt('updated_at', startedIso)) as DbResult;
    if (error) log(`switching off the lapsed row for ${userId} failed: ${error.code ?? ''} ${error.message}`);
    return 'not_premium';
  }

  /** Save RevenueCat's "premium" answer, capped at RC_SYNC_MAX_MS. Logs failures instead of throwing. */
  async function saveGrant(userId: string, expiresAt: string | null, nowMs: number, startedIso: string) {
    const cap = nowMs + RC_SYNC_MAX_MS;
    const rcEnd = expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(expiresAt);
    const end = Number.isNaN(rcEnd) ? cap : Math.min(rcEnd, cap); // never throw on a bad date
    const grant = {
      is_active: true,
      status: RC_SYNC_STATUS,
      current_period_end: new Date(end).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    };
    const failed = (what: string, e: DbError) =>
      log(`${what} RevenueCat premium for ${userId} failed: ${e.code ?? ''} ${e.message}`);

    // Replace the user's 'apple' row, unless something wrote it since the lookup started.
    const { data: replaced, error: updateError } = (await db
      .from('entitlements')
      .update(grant)
      .eq('user_id', userId)
      .eq('source', 'apple')
      .lt('updated_at', startedIso)
      .select('user_id')) as DbResult<unknown[]>;
    if (updateError) failed('saving', updateError);
    else if (replaced?.length) return log(`premium restored from RevenueCat for ${userId} (a webhook was missed)`);

    // Nothing replaced: the user has no 'apple' row yet (its first webhook was lost), or a webhook
    // wrote it during the lookup. Insert one, leaving an existing row as it is.
    const { data: inserted, error: insertError } = (await db
      .from('entitlements')
      .upsert({ user_id: userId, source: 'apple', ...grant }, { onConflict: 'user_id,source', ignoreDuplicates: true })
      .select('user_id')) as DbResult<unknown[]>;
    if (insertError) failed('inserting', insertError);
    else if (inserted?.length) log(`premium restored from RevenueCat for ${userId} (a webhook was missed)`);
    else if (!updateError) log(`RevenueCat premium for ${userId} not saved: the row changed during the check`);
  }

  return {
    fromTable,
    confirmWithRevenueCat,
    /** False when no RevenueCat key is configured, so callers can skip counting a check that won't happen. */
    canAskRevenueCat: lookup !== null,
  };
}
