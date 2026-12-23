// Tests for supabase/functions/ai/authorize.ts: which bucket a request uses, and when RevenueCat is asked.
// Run: deno test --no-lock --no-prompt supabase/tests

import { assertEquals, assertRejects } from 'jsr:@std/assert@1';

import {
  type Caller,
  callerFromUser,
  createAuthorizer,
  type Grant,
  type Limits,
  PAYWALL,
  RATE_LIMITED,
  refundGrant,
  utcDay,
} from '../functions/ai/authorize.ts';
import type { RcCheck } from '../functions/ai/premium.ts';
import { UsageCounter } from './fake-db.ts';

const REAL: Caller = { id: 'u1', isAnonymous: false };
const ANON: Caller = { id: 'u2', isAnonymous: true };
// Every limit different, so using the wrong one for a bucket shows up.
const LIMITS: Limits = {
  freeChat: 1,
  premiumDaily: 3,
  premiumMonthly: 8,
  premiumSlowedDaily: 2,
  suggestionsDaily: 5,
  rcChecksDaily: 4,
  refundsDaily: 6,
};

type Opts = { limits?: Partial<Limits>; table?: boolean; revenueCat?: RcCheck; canAsk?: boolean; tableError?: boolean; day?: string };

function setup(opts: Opts = {}) {
  const usage = new UsageCounter();
  const rcCalls: string[] = [];
  const state = { day: opts.day ?? '2026-12-07' };
  const authorize = createAuthorizer({
    consume: (subject, bucket, limit) => usage.consume(subject, bucket, limit), // looked up per call, so tests can wrap it
    refund: usage.refund,
    premium: {
      fromTable: () => (opts.tableError ? Promise.reject(new Error('db down')) : Promise.resolve(opts.table ?? false)),
      confirmWithRevenueCat: (id) => {
        rcCalls.push(id);
        return Promise.resolve(opts.revenueCat ?? 'not_premium');
      },
      canAskRevenueCat: opts.canAsk ?? true,
    },
    limits: { ...LIMITS, ...opts.limits },
    today: () => state.day,
  });
  return { authorize, usage, rcCalls, state };
}

const S = 'user:u1';

Deno.test('suggestions use their own daily bucket with their own limit, and never check premium', async () => {
  const { authorize, usage, rcCalls } = setup({ table: true });
  for (let i = 0; i < 5; i++) {
    assertEquals(await authorize(REAL, 'suggestions'), { subject: S, buckets: ['suggest:2026-12-07'] });
  }
  assertEquals(await authorize(REAL, 'suggestions'), RATE_LIMITED); // limit 5
  assertEquals(usage.calls.every((c) => c.limit === LIMITS.suggestionsDaily), true);
  assertEquals(rcCalls, []);
});

Deno.test('premium in the table: the daily premium bucket up to its limit, no free question used, no RevenueCat call', async () => {
  const { authorize, usage, rcCalls } = setup({ table: true });
  for (let i = 0; i < 3; i++) assertEquals(await authorize(REAL, 'chat'), { subject: S, buckets: ['chat:2026-12-07', 'chat_month:2026-12'] });
  assertEquals(await authorize(REAL, 'chat'), RATE_LIMITED); // limit 3
  assertEquals(usage.count(S, 'free_chat'), 0);
  assertEquals(usage.calls.filter((c) => c.bucket === 'chat:2026-12-07').every((c) => c.limit === LIMITS.premiumDaily), true);
  assertEquals(usage.calls.filter((c) => c.bucket === 'chat_month:2026-12').every((c) => c.limit === LIMITS.premiumMonthly), true);
  assertEquals(rcCalls, []);
});

Deno.test('not premium: exactly one free question, then RevenueCat is asked before the paywall', async () => {
  const { authorize, usage, rcCalls } = setup({ revenueCat: 'not_premium' });
  assertEquals(await authorize(REAL, 'chat'), { subject: S, buckets: ['free_chat'] });
  assertEquals(rcCalls, []); // a free question left: no RevenueCat call
  assertEquals(await authorize(REAL, 'chat'), PAYWALL);
  assertEquals(rcCalls, ['u1']);
  assertEquals(usage.count(S, 'free_chat'), 1);
  assertEquals(usage.calls.find((c) => c.bucket === 'free_chat')!.limit, LIMITS.freeChat);
});

Deno.test('free question used up, RevenueCat says premium: answered from the premium bucket', async () => {
  const { authorize, usage, rcCalls } = setup({ revenueCat: 'premium' });
  await authorize(REAL, 'chat'); // the free question
  assertEquals(await authorize(REAL, 'chat'), { subject: S, buckets: ['chat:2026-12-07', 'chat_month:2026-12'] });
  assertEquals(rcCalls, ['u1']);
  assertEquals(usage.count(S, 'rc_check:2026-12-07'), 1);
  assertEquals(usage.count(S, 'chat:2026-12-07'), 1);
});

Deno.test('RevenueCat checks are capped per user per day, and the next day allows them again', async () => {
  const { authorize, usage, rcCalls, state } = setup({ revenueCat: 'not_premium' });
  await authorize(REAL, 'chat'); // the free question
  for (let i = 0; i < 6; i++) assertEquals(await authorize(REAL, 'chat'), PAYWALL);
  assertEquals(rcCalls.length, 4); // limit 4
  assertEquals(usage.calls.filter((c) => c.bucket.startsWith('rc_check:')).every((c) => c.subject === S), true);
  assertEquals(usage.calls.find((c) => c.bucket === 'rc_check:2026-12-07')!.limit, LIMITS.rcChecksDaily);
  state.day = '2026-12-08';
  await authorize(REAL, 'chat');
  assertEquals(rcCalls.length, 5);
});

Deno.test("one user's RevenueCat checks don't use up another's", async () => {
  const { authorize, rcCalls } = setup({ revenueCat: 'not_premium' });
  const other: Caller = { id: 'u3', isAnonymous: false };
  await authorize(REAL, 'chat');
  for (let i = 0; i < 4; i++) await authorize(REAL, 'chat');
  await authorize(other, 'chat');
  await authorize(other, 'chat');
  assertEquals(rcCalls.filter((id) => id === 'u3').length, 1);
});

Deno.test('a "not premium" answer counts as a check and is not given back', async () => {
  const { authorize, usage } = setup({ revenueCat: 'not_premium' });
  await authorize(REAL, 'chat');
  assertEquals(await authorize(REAL, 'chat'), PAYWALL);
  assertEquals(usage.count(S, 'rc_check:2026-12-07'), 1);
  assertEquals(usage.refunds, []);
});

Deno.test('RevenueCat unreachable: paywall, and the check is given back so an outage cannot use up the day', async () => {
  const { authorize, usage, rcCalls } = setup({ revenueCat: 'unavailable' });
  await authorize(REAL, 'chat'); // the free question
  for (let i = 0; i < 6; i++) assertEquals(await authorize(REAL, 'chat'), PAYWALL);
  assertEquals(rcCalls.length, 6); // more than the cap of 4: none of them counted
  assertEquals(usage.count(S, 'rc_check:2026-12-07'), 0);
  assertEquals(usage.refunds.every((r) => r.subject === S && r.bucket === 'rc_check:2026-12-07'), true);
  assertEquals(usage.count(S, 'free_chat'), 1); // the free question is not given back
});

Deno.test('if giving the check back fails, still the paywall (not a 500)', async () => {
  const { authorize, usage } = setup({ revenueCat: 'unavailable' });
  await authorize(REAL, 'chat');
  usage.broken.add('refund:rc_check:2026-12-07');
  assertEquals(await authorize(REAL, 'chat'), PAYWALL);
  assertEquals(usage.count(S, 'rc_check:2026-12-07'), 1);
});

Deno.test('the check and its refund use the same day, even across midnight', async () => {
  const { authorize, usage, state } = setup({ revenueCat: 'unavailable' });
  await authorize(REAL, 'chat');
  // today() moves to the next day after the check was counted:
  const realConsume = usage.consume;
  usage.consume = (subject, bucket, limit) => {
    const result = realConsume(subject, bucket, limit);
    if (bucket.startsWith('rc_check:')) state.day = '2026-12-08';
    return result;
  };
  await authorize(REAL, 'chat');
  assertEquals(usage.refunds.map((r) => r.bucket), ['rc_check:2026-12-07']);
});

Deno.test('if the RevenueCat-check count cannot be recorded, paywall without asking (not a 500)', async () => {
  const { authorize, usage, rcCalls } = setup({ revenueCat: 'premium' });
  await authorize(REAL, 'chat');
  usage.broken.add('rc_check:2026-12-07');
  assertEquals(await authorize(REAL, 'chat'), PAYWALL);
  assertEquals(rcCalls, []);
});

Deno.test('without a RevenueCat key, nothing is asked and no check is counted', async () => {
  const { authorize, usage, rcCalls } = setup({ revenueCat: 'premium', canAsk: false });
  await authorize(REAL, 'chat');
  assertEquals(await authorize(REAL, 'chat'), PAYWALL);
  assertEquals(rcCalls, []);
  assertEquals(usage.calls.some((c) => c.bucket.startsWith('rc_check:')), false);
});

Deno.test('anonymous users get the paywall without a RevenueCat call or a check counted', async () => {
  const { authorize, usage, rcCalls } = setup({ revenueCat: 'premium' });
  assertEquals(await authorize(ANON, 'chat'), { subject: 'user:u2', buckets: ['free_chat'] });
  assertEquals(await authorize(ANON, 'chat'), PAYWALL);
  assertEquals(rcCalls, []);
  assertEquals(usage.calls.some((c) => c.bucket.startsWith('rc_check:')), false);
});

Deno.test('confirmed by RevenueCat but over the daily premium cap: rate limited', async () => {
  const { authorize } = setup({ revenueCat: 'premium' });
  await authorize(REAL, 'chat'); // free
  for (let i = 0; i < 3; i++) assertEquals((await authorize(REAL, 'chat') as Grant).buckets[0], 'chat:2026-12-07');
  assertEquals(await authorize(REAL, 'chat'), RATE_LIMITED);
});

Deno.test('a table read error fails the request instead of guessing', async () => {
  const { authorize } = setup({ tableError: true });
  await assertRejects(() => authorize(REAL, 'chat'), Error, 'db down');
});

// ── fair-use limits ──────────────────────────────────────────────────────────────────────────────

Deno.test('a question turned away for the day is noted for the owner and not counted in the month', async () => {
  const { authorize, usage, state } = setup({ table: true });
  for (let i = 0; i < 3; i++) await authorize(REAL, 'chat');
  for (let i = 0; i < 4; i++) assertEquals(await authorize(REAL, 'chat'), RATE_LIMITED);
  assertEquals(usage.count(S, 'hit:2026-12-07'), 4);
  assertEquals(usage.count(S, 'chat_month:2026-12'), 3);
  state.day = '2026-12-08';
  assertEquals((await authorize(REAL, 'chat') as Grant).buckets[0], 'chat:2026-12-08'); // the next day works again
});

Deno.test('past the monthly limit: slowed to a few a day, never stopped, and normal again next month', async () => {
  const { authorize, usage, state } = setup({ table: true });
  for (const day of ['2026-12-01', '2026-12-02', '2026-12-03']) {
    state.day = day;
    for (let i = 0; i < 3; i++) await authorize(REAL, 'chat');
  }
  assertEquals(usage.count(S, 'chat_month:2026-12'), 8); // limit 8; the ninth question was a slowed one
  for (const day of ['2026-12-04', '2026-12-31']) {
    state.day = day;
    for (let i = 0; i < 2; i++) assertEquals(await authorize(REAL, 'chat'), { subject: S, buckets: [`chat:${day}`] });
    assertEquals(await authorize(REAL, 'chat'), RATE_LIMITED); // slowed limit 2
  }
  state.day = '2027-01-01';
  for (let i = 0; i < 3; i++) {
    assertEquals(await authorize(REAL, 'chat'), { subject: S, buckets: ['chat:2027-01-01', 'chat_month:2027-01'] });
  }
});

Deno.test('with no monthly limit only the day counts, and nothing is recorded for the month', async () => {
  const { authorize, usage, state } = setup({ table: true, limits: { premiumMonthly: 0 } });
  for (const day of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) {
    state.day = day;
    for (let i = 0; i < 3; i++) assertEquals(await authorize(REAL, 'chat'), { subject: S, buckets: [`chat:${day}`] });
    assertEquals(await authorize(REAL, 'chat'), RATE_LIMITED);
    assertEquals(usage.count(S, `hit:${day}`), 1);
  }
  assertEquals(usage.calls.some((c) => c.bucket.startsWith('chat_month')), false);
});

Deno.test('if the note for the owner cannot be written, the answer is still the limit (not a 500)', async () => {
  const { authorize, usage } = setup({ table: true });
  for (let i = 0; i < 3; i++) await authorize(REAL, 'chat');
  usage.broken.add('hit:2026-12-07');
  assertEquals(await authorize(REAL, 'chat'), RATE_LIMITED);
});

const refunder = (usage: UsageCounter) => ({ consume: usage.consume, refund: usage.refund, limits: LIMITS, today: () => '2026-12-07' });

Deno.test('a failed answer is given back to the day and the month', async () => {
  const { authorize, usage } = setup({ table: true });
  await refundGrant(refunder(usage), await authorize(REAL, 'chat') as Grant);
  assertEquals(usage.count(S, 'chat:2026-12-07'), 0);
  assertEquals(usage.count(S, 'chat_month:2026-12'), 0);
});

Deno.test('failed answers stop being given back after the daily number of refunds', async () => {
  const { authorize, usage } = setup();
  for (let i = 0; i < 6; i++) await refundGrant(refunder(usage), await authorize(REAL, 'chat') as Grant);
  assertEquals(usage.count(S, 'free_chat'), 0); // limit 6
  await refundGrant(refunder(usage), await authorize(REAL, 'chat') as Grant);
  assertEquals(usage.count(S, 'free_chat'), 1);
});

Deno.test('failed suggestion cards do not use up the refunds a free question depends on', async () => {
  const { authorize, usage } = setup();
  for (let i = 0; i < 9; i++) {
    const cards = await authorize(REAL, 'suggestions');
    if ('buckets' in cards) await refundGrant(refunder(usage), cards);
  }
  await refundGrant(refunder(usage), await authorize(REAL, 'chat') as Grant);
  assertEquals(usage.count(S, 'free_chat'), 0);
});

Deno.test('refundGrant never throws, and gives back when the refund itself cannot be counted', async () => {
  const { authorize, usage } = setup({ table: true });
  const grant = await authorize(REAL, 'chat') as Grant;
  usage.broken.add('refund:2026-12-07');
  usage.broken.add('refund:chat:2026-12-07');
  await refundGrant(refunder(usage), grant);
  assertEquals(usage.count(S, 'chat_month:2026-12'), 0);
});

// ── helpers used by index.ts ─────────────────────────────────────────────────────────────────────

Deno.test('utcDay is the UTC date, whatever the local time', () => {
  assertEquals(utcDay(new Date('2026-12-07T23:59:59Z')), '2026-12-07');
  assertEquals(utcDay(new Date('2026-12-08T00:00:00Z')), '2026-12-08');
  assertEquals(utcDay(new Date('2026-12-07T20:30:00-05:00')), '2026-12-08');
});

Deno.test('callerFromUser: only an explicit is_anonymous=true counts as anonymous', () => {
  assertEquals(callerFromUser({ id: 'a', is_anonymous: true }), { id: 'a', isAnonymous: true });
  assertEquals(callerFromUser({ id: 'b', is_anonymous: false }), { id: 'b', isAnonymous: false });
  assertEquals(callerFromUser({ id: 'c' }), { id: 'c', isAnonymous: false });
});
