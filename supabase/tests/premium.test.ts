// Tests for supabase/functions/ai/premium.ts: the table check and the RevenueCat fallback.
// Run: deno test --no-lock --no-prompt supabase/tests

import { assertEquals, assertRejects } from 'jsr:@std/assert@1';

import {
  createPremiumCheck,
  type Db,
  RC_SYNC_MAX_MS,
  RC_SYNC_STATUS,
  type RcLookup,
  type RcPremium,
} from '../functions/ai/premium.ts';
import { FakeDb, quietConsole } from './fake-db.ts';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const U = '11111111-1111-4111-8111-111111111111';
const V = '22222222-2222-4222-8222-222222222222'; // another user, whose rows must never be read or changed
const iso = (ms: number) => new Date(ms).toISOString();

const appleRow = (periodEnd: string | null, overrides: Record<string, unknown> = {}) => ({
  user_id: U,
  source: 'apple',
  is_active: true,
  status: 'RENEWAL',
  rc_app_user_id: '$RCAnonymousID:abc',
  current_period_end: periodEnd,
  updated_at: iso(NOW - 40 * DAY),
  ...overrides,
});

/** A RevenueCat stand-in that records calls and answers from a queue (or throws an Error from it). */
function fakeLookup(...answers: (RcPremium | Error)[]) {
  const calls: string[] = [];
  const lookup: RcLookup = (userId) => {
    calls.push(userId);
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  return { lookup, calls };
}

function setup(lookup: RcLookup | null, rows: Record<string, unknown>[] = []) {
  const db = new FakeDb([U, V]);
  db.rows.push(...(rows as never[]));
  let clock = NOW;
  const check = createPremiumCheck(db as unknown as Db, lookup, () => clock);
  return { db, check, advance: (ms: number) => void (clock += ms) };
}

/** Run with console.error captured, returning what was logged. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ value: T; logged: string[] }> {
  const console_ = quietConsole();
  try {
    return { value: await fn(), logged: console_.logged };
  } finally {
    console_.restore();
  }
}

// ── fromTable ────────────────────────────────────────────────────────────────────────────────────

Deno.test('fromTable: an active row within its period (or the grace) is premium', async () => {
  assertEquals(await setup(null, [appleRow(iso(NOW + DAY))]).check.fromTable(U), true);
  assertEquals(await setup(null, [appleRow(iso(NOW - DAY))]).check.fromTable(U), true);
  assertEquals(await setup(null, [appleRow(iso(NOW - 4 * DAY))]).check.fromTable(U), false);
  assertEquals(await setup(null, []).check.fromTable(U), false);
});

Deno.test("fromTable: another user's premium row doesn't count", async () => {
  const { check } = setup(null, [appleRow(iso(NOW + 30 * DAY), { user_id: V })]);
  assertEquals(await check.fromTable(U), false);
  assertEquals(await check.fromTable(V), true);
});

Deno.test('fromTable: any active source counts (a Stripe row with no end date)', async () => {
  const { check } = setup(null, [
    appleRow(iso(NOW - 10 * DAY)),
    { user_id: U, source: 'stripe', is_active: true, current_period_end: null },
  ]);
  assertEquals(await check.fromTable(U), true);
});

Deno.test('fromTable: a read error throws (the request fails rather than guessing)', async () => {
  const { db, check } = setup(null, [appleRow(iso(NOW + DAY))]);
  db.fail('select', { message: 'timeout' });
  await assertRejects(() => check.fromTable(U), Error, 'entitlement check failed');
});

// ── confirmWithRevenueCat ────────────────────────────────────────────────────────────────────────

Deno.test('without a RevenueCat key configured, the fallback is skipped', async () => {
  const { db, check } = setup(null, [appleRow(iso(NOW - 10 * DAY))]);
  assertEquals(await check.confirmWithRevenueCat(U), 'unavailable');
  assertEquals(db.writes, 0);
});

Deno.test('canAskRevenueCat says whether a RevenueCat key is configured', () => {
  assertEquals(setup(null).check.canAskRevenueCat, false);
  assertEquals(setup(fakeLookup({ active: false }).lookup).check.canAskRevenueCat, true);
});

Deno.test('RevenueCat says premium: the user gets in and the row is restored', async () => {
  const end = iso(NOW + 5 * DAY); // inside the 7-day cap, so saved as is
  const { lookup, calls } = fakeLookup({ active: true, expiresAt: end });
  const { db, check } = setup(lookup, [appleRow(iso(NOW - 10 * DAY))]);
  const { value, logged } = await quietly(() => check.confirmWithRevenueCat(U));
  assertEquals(value, 'premium');
  assertEquals(calls, [U]);
  const row = db.row(U)!;
  assertEquals([row.is_active, row.status, row.current_period_end], [true, RC_SYNC_STATUS, end]);
  assertEquals(row.rc_app_user_id, '$RCAnonymousID:abc'); // not overwritten
  assertEquals(db.rows.length, 1);
  assertEquals(logged.length, 1); // a missed webhook is worth a log line
  assertEquals(await check.fromTable(U), true); // later requests take the fast path
});

Deno.test('RevenueCat says premium for a user with no row at all (its first webhook was lost)', async () => {
  const end = iso(NOW + 2 * DAY);
  const { lookup } = fakeLookup({ active: true, expiresAt: end });
  const { db, check } = setup(lookup, [appleRow(iso(NOW - 10 * DAY), { user_id: V })]);
  assertEquals((await quietly(() => check.confirmWithRevenueCat(U))).value, 'premium');
  assertEquals(db.row(U)!.current_period_end, end);
  assertEquals(db.row(U)!.source, 'apple');
  assertEquals(db.row(V)!.is_active, true); // another user's row untouched
  assertEquals(db.row(V)!.current_period_end, iso(NOW - 10 * DAY));
});

Deno.test('a grant from RevenueCat is saved for at most 7 days, however long the subscription runs', async () => {
  assertEquals(RC_SYNC_MAX_MS, 7 * DAY);
  for (const expiresAt of [iso(NOW + 360 * DAY), null, '2224-01-01T00:00:00Z']) {
    const { lookup } = fakeLookup({ active: true, expiresAt });
    const { db, check, advance } = setup(lookup, []);
    assertEquals((await quietly(() => check.confirmWithRevenueCat(U))).value, 'premium');
    assertEquals(db.row(U)!.current_period_end, iso(NOW + 7 * DAY));
    // Premium from the table until then (plus the grace), and not after: then RevenueCat is asked again.
    advance(9 * DAY);
    assertEquals(await check.fromTable(U), true);
    advance(2 * DAY);
    assertEquals(await check.fromTable(U), false);
  }
});

Deno.test('an unreadable expiry from the lookup is saved as the 7-day cap instead of throwing', async () => {
  const { lookup } = fakeLookup({ active: true, expiresAt: 'not a date' });
  const { db, check } = setup(lookup, []);
  assertEquals((await quietly(() => check.confirmWithRevenueCat(U))).value, 'premium');
  assertEquals(db.row(U)!.current_period_end, iso(NOW + 7 * DAY));
});

Deno.test('RevenueCat says premium but saving fails: still let them in, and log it', async () => {
  const { lookup } = fakeLookup({ active: true, expiresAt: iso(NOW + DAY) });
  const { db, check } = setup(lookup, []);
  db.fail('upsert', { message: 'timeout' });
  const { value, logged } = await quietly(() => check.confirmWithRevenueCat(U));
  assertEquals(value, 'premium');
  assertEquals(logged.some((l) => l.includes('failed')), true);
});

Deno.test('RevenueCat says not premium: a lapsed active row is switched off so the app shows the paywall', async () => {
  const { lookup } = fakeLookup({ active: false });
  const { db, check } = setup(lookup, [
    appleRow(iso(NOW - 10 * DAY)),
    // An active Stripe row that also lapsed (a missed Stripe webhook): not this check's to change.
    {
      user_id: U, source: 'stripe', is_active: true, status: 'active',
      current_period_end: iso(NOW - 10 * DAY), updated_at: iso(NOW - 40 * DAY),
    },
    // Another user's lapsed Apple row: must not be touched.
    appleRow(iso(NOW - 10 * DAY), { user_id: V }),
  ]);
  assertEquals(await check.confirmWithRevenueCat(U), 'not_premium');
  assertEquals(db.row(U)!.is_active, false);
  assertEquals(db.row(U)!.status, RC_SYNC_STATUS);
  assertEquals([db.row(U, 'stripe')!.is_active, db.row(U, 'stripe')!.status], [true, 'active']);
  assertEquals([db.row(V)!.is_active, db.row(V)!.status], [true, 'RENEWAL']);
});

Deno.test('RevenueCat says not premium: a row still inside its period or grace is left alone', async () => {
  const { lookup } = fakeLookup({ active: false });
  const { db, check } = setup(lookup, [appleRow(iso(NOW - 2 * DAY))]);
  assertEquals(await check.confirmWithRevenueCat(U), 'not_premium');
  assertEquals(db.row(U)!.is_active, true);
  assertEquals(db.row(U)!.status, 'RENEWAL');
});

Deno.test('RevenueCat says not premium: inactive rows are left alone, even long-lapsed ones', async () => {
  const { lookup } = fakeLookup({ active: false });
  const { db, check } = setup(lookup, [appleRow(iso(NOW - 10 * DAY), { is_active: false, status: 'EXPIRATION' })]);
  assertEquals(await check.confirmWithRevenueCat(U), 'not_premium');
  assertEquals(db.row(U)!.status, 'EXPIRATION');
  assertEquals(db.writes, 0);
});

Deno.test('a "not premium" answer is not remembered: a later purchase is seen at the next check', async () => {
  // How often the check runs is capped in authorize.ts (rc_check bucket), not here.
  const { lookup, calls } = fakeLookup({ active: false }, { active: true, expiresAt: iso(NOW + 30 * DAY) });
  const { check, advance } = setup(lookup, []);
  assertEquals(await check.confirmWithRevenueCat(U), 'not_premium');
  advance(1000);
  assertEquals((await quietly(() => check.confirmWithRevenueCat(U))).value, 'premium');
  assertEquals(calls.length, 2);
});

Deno.test('RevenueCat unreachable: "unavailable", logged, nothing written, and the next request tries again', async () => {
  const { lookup, calls } = fakeLookup(new Error('RevenueCat 503'), { active: false });
  const { db, check } = setup(lookup, [appleRow(iso(NOW - 10 * DAY))]);
  const { value, logged } = await quietly(() => check.confirmWithRevenueCat(U));
  assertEquals(value, 'unavailable');
  assertEquals(logged.some((l) => l.includes('RevenueCat 503')), true);
  assertEquals(db.writes, 0);
  assertEquals(db.row(U)!.is_active, true);
  await check.confirmWithRevenueCat(U);
  assertEquals(calls.length, 2); // errors are not cached
});

Deno.test('a failed switch-off is logged and still answers not premium', async () => {
  const { lookup } = fakeLookup({ active: false });
  const { db, check } = setup(lookup, [appleRow(iso(NOW - 10 * DAY))]);
  db.fail('update', { message: 'timeout' });
  const { value, logged } = await quietly(() => check.confirmWithRevenueCat(U));
  assertEquals(value, 'not_premium');
  assertEquals(logged.some((l) => l.includes('switching off')), true);
});

// ── rows that change while RevenueCat is being asked ─────────────────────────────────────────────

/** A lookup that, while "in flight", lets a webhook write first (the clock moves on by a second). */
function racingLookup(rc: RcPremium, duringCall: () => void, advance: (ms: number) => void): RcLookup {
  return () => {
    advance(1000);
    duringCall();
    return Promise.resolve(rc);
  };
}

function raceSetup(rc: RcPremium, rows: Record<string, unknown>[], webhook: (db: FakeDb, nowIso: string) => void) {
  const db = new FakeDb([U, V]);
  db.rows.push(...(rows as never[]));
  let clock = NOW;
  const advance = (ms: number) => void (clock += ms);
  const lookup = racingLookup(rc, () => webhook(db, iso(clock)), advance);
  return { db, check: createPremiumCheck(db as unknown as Db, lookup, () => clock) };
}

Deno.test('premium answer, but a webhook revoked the row during the lookup: the revocation stands', async () => {
  // A refund's CANCELLATION lands while RevenueCat (a moment behind) still answers "premium".
  const { db, check } = raceSetup(
    { active: true, expiresAt: iso(NOW + 20 * DAY) },
    [appleRow(iso(NOW + 20 * DAY), { is_active: true, status: 'RENEWAL' })],
    (db, nowIso) => Object.assign(db.row(U)!, { is_active: false, status: 'CANCELLATION', current_period_end: nowIso, updated_at: nowIso }),
  );
  const { value, logged } = await quietly(() => check.confirmWithRevenueCat(U));
  assertEquals(value, 'premium'); // this one request is answered: RevenueCat said yes
  assertEquals([db.row(U)!.is_active, db.row(U)!.status], [false, 'CANCELLATION']);
  assertEquals(db.rows.length, 1);
  assertEquals(logged.some((l) => l.includes('changed during the check')), true);
});

Deno.test("premium answer, and the user's first webhook arrived during the lookup: the webhook's row stands", async () => {
  const { db, check } = raceSetup(
    { active: true, expiresAt: iso(NOW + 365 * DAY) },
    [],
    (db, nowIso) => db.rows.push({ ...appleRow(iso(NOW + 365 * DAY)), status: 'INITIAL_PURCHASE', updated_at: nowIso }),
  );
  assertEquals((await quietly(() => check.confirmWithRevenueCat(U))).value, 'premium');
  assertEquals(db.rows.length, 1);
  // The real year-long period, not the 7-day cap a RevenueCat sync would have written:
  assertEquals([db.row(U)!.status, db.row(U)!.current_period_end], ['INITIAL_PURCHASE', iso(NOW + 365 * DAY)]);
});

Deno.test('not-premium answer, but a webhook touched the lapsed row during the lookup: left alone', async () => {
  const { db, check } = raceSetup({ active: false }, [appleRow(iso(NOW - 10 * DAY))], (db, nowIso) => {
    db.row(U)!.updated_at = nowIso;
  });
  assertEquals(await check.confirmWithRevenueCat(U), 'not_premium');
  assertEquals([db.row(U)!.is_active, db.row(U)!.status], [true, 'RENEWAL']);
});

Deno.test("premium answer: another user's row is never replaced or inserted over", async () => {
  const { lookup } = fakeLookup({ active: true, expiresAt: iso(NOW + 3 * DAY) });
  const { db, check } = setup(lookup, [appleRow(iso(NOW - 10 * DAY), { user_id: V })]);
  await quietly(() => check.confirmWithRevenueCat(U));
  assertEquals([db.row(V)!.status, db.row(V)!.current_period_end], ['RENEWAL', iso(NOW - 10 * DAY)]);
  assertEquals(db.row(U)!.current_period_end, iso(NOW + 3 * DAY));
});

Deno.test("premium answer: the user's Stripe row is never changed; the grant goes in an 'apple' row", async () => {
  const { lookup } = fakeLookup({ active: true, expiresAt: iso(NOW + 3 * DAY) });
  const stripe = {
    user_id: U, source: 'stripe', is_active: false, status: 'canceled',
    current_period_end: iso(NOW - 30 * DAY), updated_at: iso(NOW - 30 * DAY),
  };
  const { db, check } = setup(lookup, [stripe]);
  await quietly(() => check.confirmWithRevenueCat(U));
  assertEquals(db.row(U, 'stripe'), stripe);
  assertEquals([db.row(U)!.is_active, db.row(U)!.status], [true, RC_SYNC_STATUS]);
  assertEquals(db.rows.length, 2);
});

Deno.test('if replacing the row fails, a missing row is still inserted', async () => {
  const { lookup } = fakeLookup({ active: true, expiresAt: iso(NOW + 3 * DAY) });
  const { db, check } = setup(lookup, []);
  db.fail('update', { message: 'timeout' });
  const { value, logged } = await quietly(() => check.confirmWithRevenueCat(U));
  assertEquals(value, 'premium');
  assertEquals(db.row(U)!.status, RC_SYNC_STATUS);
  assertEquals(logged.some((l) => l.includes('saving RevenueCat premium') && l.includes('timeout')), true);
});

Deno.test('if replacing an existing stale row fails, it is left for the next check (no misleading log)', async () => {
  const { lookup } = fakeLookup({ active: true, expiresAt: iso(NOW + 3 * DAY) });
  const { db, check } = setup(lookup, [appleRow(iso(NOW - 10 * DAY))]);
  db.fail('update', { message: 'timeout' });
  const { value, logged } = await quietly(() => check.confirmWithRevenueCat(U));
  assertEquals(value, 'premium');
  assertEquals(db.row(U)!.status, 'RENEWAL');
  assertEquals(logged.some((l) => l.includes('changed during the check')), false);
});
