// End-to-end tests of the ai function's access decision: the real authorize.ts and premium.ts wired
// to an in-memory entitlements table, an ai_consume-like counter and a fake RevenueCat.
// Run: deno test --no-lock --no-prompt supabase/tests

import { assertEquals } from 'jsr:@std/assert@1';

import { type Caller, createAuthorizer, type Grant, PAYWALL } from '../functions/ai/authorize.ts';
import { createPremiumCheck, type Db, RC_SYNC_STATUS, type RcPremium } from '../functions/ai/premium.ts';
import { FakeDb, quietConsole, UsageCounter } from './fake-db.ts';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const U = '11111111-1111-4111-8111-111111111111';
const CALLER: Caller = { id: U, isAnonymous: false };
const SUBJECT = `user:${U}`;
const iso = (ms: number) => new Date(ms).toISOString();
const LIMITS = {
  freeChat: 1,
  premiumDaily: 100,
  premiumMonthly: 1500,
  premiumSlowedDaily: 20,
  suggestionsDaily: 60,
  rcChecksDaily: 10,
  refundsDaily: 20,
};

/** RevenueCat's answer (an Error = RevenueCat can't be reached); set world.rc.now to change it. */
function world(rc: RcPremium | Error, rows: Record<string, unknown>[] = []) {
  const db = new FakeDb([U]);
  db.rows.push(...(rows as never[]));
  const usage = new UsageCounter();
  const rcCalls: string[] = [];
  const answer = { now: rc };
  let clock = NOW;
  const premium = createPremiumCheck(db as unknown as Db, (id) => {
    rcCalls.push(id);
    return answer.now instanceof Error ? Promise.reject(answer.now) : Promise.resolve(answer.now);
  }, () => clock);
  const authorize = createAuthorizer({
    consume: usage.consume,
    refund: usage.refund,
    premium,
    limits: LIMITS,
    today: () => iso(clock).slice(0, 10),
  });
  return { db, usage, rcCalls, authorize, rc: answer, advance: (ms: number) => void (clock += ms) };
}

async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const console_ = quietConsole();
  try {
    return await fn();
  } finally {
    console_.restore();
  }
}

Deno.test('a payer whose webhook was lost: one RevenueCat call, the row is saved, then the fast path', async () => {
  const w = world({ active: true, expiresAt: iso(NOW + 30 * DAY) });
  assertEquals((await w.authorize(CALLER, 'chat') as Grant).buckets[0], 'free_chat');
  assertEquals((await quietly(() => w.authorize(CALLER, 'chat')) as Grant).buckets[0], 'chat:2026-12-07');
  assertEquals(w.rcCalls.length, 1);
  assertEquals(w.db.row(U)!.status, RC_SYNC_STATUS);
  for (let i = 0; i < 5; i++) await w.authorize(CALLER, 'chat');
  assertEquals(w.rcCalls.length, 1); // later questions come from the table
  assertEquals(w.usage.count(SUBJECT, 'rc_check:2026-12-07'), 1);
});

Deno.test('the saved grant runs out after 7 days (+ grace) and RevenueCat is asked again', async () => {
  const w = world({ active: true, expiresAt: iso(NOW + 360 * DAY) });
  await w.authorize(CALLER, 'chat');
  await quietly(() => w.authorize(CALLER, 'chat'));
  w.advance(11 * DAY);
  assertEquals((await quietly(() => w.authorize(CALLER, 'chat')) as Grant).buckets[0], 'chat:2026-12-18');
  assertEquals(w.rcCalls.length, 2);
});

Deno.test('a premium row in the table (like the hand-made grant) never calls RevenueCat', async () => {
  const w = world({ active: false }, [{
    user_id: U, source: 'apple', is_active: true, status: 'MANUAL_GRANT', current_period_end: iso(NOW + 28 * DAY),
    updated_at: iso(NOW - 2 * DAY),
  }]);
  for (let i = 0; i < 3; i++) assertEquals((await w.authorize(CALLER, 'chat') as Grant).buckets[0], 'chat:2026-12-07');
  assertEquals(w.rcCalls, []);
  assertEquals(w.usage.count(SUBJECT, 'free_chat'), 0);
});

Deno.test('a lapsed subscriber: paywall, the stale row is switched off, and RevenueCat checks stop at the cap', async () => {
  const w = world({ active: false }, [{
    user_id: U, source: 'apple', is_active: true, status: 'RENEWAL', current_period_end: iso(NOW - 10 * DAY),
    updated_at: iso(NOW - 40 * DAY),
  }]);
  await w.authorize(CALLER, 'chat'); // the free question premium users never spent
  assertEquals(await w.authorize(CALLER, 'chat'), PAYWALL);
  assertEquals(w.db.row(U)!.is_active, false);
  for (let i = 0; i < 20; i++) await w.authorize(CALLER, 'chat');
  assertEquals(w.rcCalls.length, LIMITS.rcChecksDaily);
});

Deno.test('a payer whose webhook was lost, during a RevenueCat outage: paywall, then answered once RevenueCat recovers that day', async () => {
  const w = world(new Error('RevenueCat 503'));
  await w.authorize(CALLER, 'chat'); // the free question
  for (let i = 0; i < 2 * LIMITS.rcChecksDaily; i++) assertEquals(await quietly(() => w.authorize(CALLER, 'chat')), PAYWALL);
  assertEquals(w.rcCalls.length, 2 * LIMITS.rcChecksDaily); // past the cap: failed checks don't count
  assertEquals(w.db.writes, 0);
  w.rc.now = { active: true, expiresAt: iso(NOW + 30 * DAY) };
  w.advance(60 * 60 * 1000);
  assertEquals((await quietly(() => w.authorize(CALLER, 'chat')) as Grant).buckets[0], 'chat:2026-12-07');
  assertEquals(w.db.row(U)!.status, RC_SYNC_STATUS);
  assertEquals(w.usage.count(SUBJECT, 'rc_check:2026-12-07'), 1);
});

Deno.test('a refunded purchase whose CANCELLATION lands during the RevenueCat call stays revoked', async () => {
  const w = world({ active: true, expiresAt: iso(NOW + 20 * DAY) }, [{
    user_id: U, source: 'apple', is_active: true, status: 'RENEWAL', current_period_end: iso(NOW - 10 * DAY),
    updated_at: iso(NOW - 40 * DAY),
  }]);
  await w.authorize(CALLER, 'chat'); // the free question
  // The webhook writes while RevenueCat is being asked:
  const original = w.db.from.bind(w.db);
  let raced = false;
  w.rc.now = { active: true, expiresAt: iso(NOW + 20 * DAY) };
  w.db.from = ((table: 'entitlements') => {
    const q = original(table);
    if (!raced && w.rcCalls.length === 1) {
      raced = true;
      w.advance(500);
      Object.assign(w.db.row(U)!, {
        is_active: false, status: 'CANCELLATION', current_period_end: iso(NOW + 500), updated_at: iso(NOW + 500),
      });
    }
    return q;
  }) as typeof w.db.from;
  await quietly(() => w.authorize(CALLER, 'chat'));
  assertEquals([w.db.row(U)!.is_active, w.db.row(U)!.status], [false, 'CANCELLATION']);
});

Deno.test('if saving the grant keeps failing, each question asks RevenueCat until the daily cap, then paywall', async () => {
  // Documented limit: a payer is still answered while RevenueCat says yes, up to rcChecksDaily a day.
  const w = world({ active: true, expiresAt: iso(NOW + 30 * DAY) });
  await w.authorize(CALLER, 'chat');
  for (let i = 0; i < LIMITS.rcChecksDaily; i++) {
    w.db.fail('upsert', { message: 'timeout' });
    assertEquals((await quietly(() => w.authorize(CALLER, 'chat')) as Grant).buckets[0], 'chat:2026-12-07');
  }
  w.db.fail('upsert', { message: 'timeout' });
  assertEquals(await quietly(() => w.authorize(CALLER, 'chat')), PAYWALL);
});
