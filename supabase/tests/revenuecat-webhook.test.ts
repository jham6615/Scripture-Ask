// Tests for supabase/functions/revenuecat-webhook/handler.ts against an in-memory entitlements table.
// Run: deno test --no-lock --no-prompt supabase/tests

import { assert, assertEquals } from 'jsr:@std/assert@1';

import { createHandler, type Db } from '../functions/revenuecat-webhook/handler.ts';
import { FakeDb as BaseFakeDb, quietConsole } from './fake-db.ts';

const SECRET = 'test-secret';
const NOW = Date.parse('2026-12-07T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const GONE = '99999999-9999-4999-8999-999999999999'; // not in auth.users
const RC_ANON = '$RCAnonymousID:ecf7175e832448b4b795df72fef998e2';

/** The shared fake, with accounts A and B existing in auth.users. */
class FakeDb extends BaseFakeDb {
  constructor() {
    super([A, B]);
  }
}

function post(event: unknown, auth: string | null = SECRET): Request {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth !== null) headers.Authorization = auth;
  return new Request('https://example.test/revenuecat-webhook', {
    method: 'POST',
    headers,
    body: typeof event === 'string' ? event : JSON.stringify({ api_version: '1.0', event }),
  });
}

async function send(db: FakeDb, event: unknown, auth: string | null = SECRET) {
  const res = await createHandler(db as unknown as Db, SECRET, () => NOW)(post(event, auth));
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // plain-text responses stay strings
  }
  return { status: res.status, body };
}

const purchase = (overrides: Record<string, unknown> = {}) => ({
  type: 'INITIAL_PURCHASE',
  app_user_id: RC_ANON,
  original_app_user_id: RC_ANON,
  aliases: [RC_ANON, A],
  entitlement_ids: ['premium'],
  expiration_at_ms: NOW + 30 * DAY,
  ...overrides,
});

const activeAppleRow = (userId: string, periodEnd: string | null) => ({
  user_id: userId,
  source: 'apple',
  is_active: true,
  status: 'INITIAL_PURCHASE',
  rc_app_user_id: userId,
  current_period_end: periodEnd,
  updated_at: '2026-12-01T00:00:00.000Z',
});

// ── auth and parsing ─────────────────────────────────────────────────────────────────────────────

Deno.test('rejects a missing or wrong Authorization header', async () => {
  const db = new FakeDb();
  assertEquals((await send(db, purchase(), null)).status, 401);
  assertEquals((await send(db, purchase(), 'Bearer test-secret')).status, 401);
  assertEquals(db.writes, 0);
});

Deno.test('rejects everything when no secret is configured', async () => {
  const db = new FakeDb();
  const res = await createHandler(db as unknown as Db, '', () => NOW)(post(purchase(), ''));
  assertEquals(res.status, 401);
});

Deno.test('rejects a body that is not JSON', async () => {
  assertEquals((await send(new FakeDb(), 'not json')).status, 400);
});

// ── lifecycle events ─────────────────────────────────────────────────────────────────────────────

Deno.test('TEST events are acknowledged and write nothing', async () => {
  const db = new FakeDb();
  const res = await send(db, { type: 'TEST', app_user_id: A, expiration_at_ms: NOW + DAY });
  assertEquals(res, { status: 200, body: { received: true, ignored: 'TEST' } });
  assertEquals(db.writes, 0);
});

Deno.test('INITIAL_PURCHASE finds the Supabase user in the aliases and grants premium', async () => {
  const db = new FakeDb();
  assertEquals((await send(db, purchase())).status, 200);
  const row = db.row(A)!;
  assertEquals(row.is_active, true);
  assertEquals(row.status, 'INITIAL_PURCHASE');
  assertEquals(row.current_period_end, new Date(NOW + 30 * DAY).toISOString());
  assertEquals(row.rc_app_user_id, RC_ANON);
});

Deno.test('a later event updates the same row instead of adding one', async () => {
  const db = new FakeDb();
  await send(db, purchase());
  await send(db, purchase({ type: 'RENEWAL', expiration_at_ms: NOW + 60 * DAY }));
  assertEquals(db.rows.length, 1);
  assertEquals(db.row(A)!.current_period_end, new Date(NOW + 60 * DAY).toISOString());
});

Deno.test('CANCELLATION keeps access until the paid period ends; a refund revokes it', async () => {
  const db = new FakeDb();
  await send(db, purchase({ type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE' }));
  assertEquals(db.row(A)!.is_active, true);
  await send(db, purchase({ type: 'CANCELLATION', cancel_reason: 'CUSTOMER_SUPPORT', expiration_at_ms: NOW - 1000 }));
  assertEquals(db.row(A)!.is_active, false);
});

Deno.test('EXPIRATION revokes premium', async () => {
  const db = new FakeDb();
  await send(db, purchase());
  await send(db, purchase({ type: 'EXPIRATION', expiration_at_ms: NOW - 1000 }));
  assertEquals(db.row(A)!.is_active, false);
});

Deno.test('events for another entitlement are ignored', async () => {
  const db = new FakeDb();
  const res = await send(db, purchase({ entitlement_ids: ['something_else'] }));
  assertEquals(res.body, { received: true, ignored: 'not premium' });
  assertEquals(db.writes, 0);
});

Deno.test('events with no Supabase user id are ignored', async () => {
  const db = new FakeDb();
  const res = await send(db, purchase({ aliases: [RC_ANON] }));
  assertEquals(res.body, { received: true, ignored: 'no supabase user id' });
});

// ── gap 1: database failures must not be acknowledged ────────────────────────────────────────────

Deno.test('a failed write returns 500 and is logged, so RevenueCat retries', async () => {
  const db = new FakeDb();
  db.fail('upsert', { code: '08006', message: 'connection failure' });
  const console_ = quietConsole();
  try {
    const res = await send(db, purchase());
    assertEquals(res.status, 500);
    assertEquals(db.writes, 0);
    assert(console_.logged.some((l) => l.startsWith('error:') && l.includes('connection failure')));
  } finally {
    console_.restore();
  }
  // RevenueCat's retry then succeeds.
  assertEquals((await send(db, purchase())).status, 200);
  assertEquals(db.row(A)!.is_active, true);
});

Deno.test('a deleted Supabase user is acknowledged (no retry) but logged', async () => {
  const db = new FakeDb();
  const console_ = quietConsole();
  try {
    const res = await send(db, purchase({ aliases: [RC_ANON, GONE] }));
    assertEquals(res, { status: 200, body: { received: true, ignored: 'unknown supabase user' } });
    assert(console_.logged.some((l) => l.startsWith('warn:')));
  } finally {
    console_.restore();
  }
});

Deno.test('an unexpected exception returns 500', async () => {
  const throwing = { from() { throw new Error('boom'); } } as unknown as Db;
  const console_ = quietConsole();
  try {
    const res = await createHandler(throwing, SECRET, () => NOW)(post(purchase()));
    assertEquals(res.status, 500);
  } finally {
    console_.restore();
  }
});

// ── gap 2: TRANSFER moves the entitlement ────────────────────────────────────────────────────────

const transfer = (from: string[], to: string[]) => ({
  type: 'TRANSFER',
  transferred_from: from,
  transferred_to: to,
  store: 'APP_STORE',
  environment: 'PRODUCTION',
});

Deno.test('TRANSFER gives the destination account the active period and revokes the source', async () => {
  const db = new FakeDb();
  db.rows.push(activeAppleRow(A, '2027-01-04T18:01:00.000Z'));
  const res = await send(db, transfer([RC_ANON, A], [B]));
  assertEquals(res, { status: 200, body: { received: true } });
  assertEquals(db.row(B)!.is_active, true);
  assertEquals(db.row(B)!.current_period_end, '2027-01-04T18:01:00.000Z');
  assertEquals(db.row(B)!.status, 'TRANSFER');
  assertEquals(db.row(A)!.is_active, false);
  assertEquals(db.row(A)!.status, 'TRANSFER');
});

Deno.test('a retried TRANSFER after success changes nothing', async () => {
  const db = new FakeDb();
  db.rows.push(activeAppleRow(A, '2027-01-04T18:01:00.000Z'));
  await send(db, transfer([A], [B]));
  const writes = db.writes;
  const res = await send(db, transfer([A], [B]));
  assertEquals(res.body, { received: true, ignored: 'nothing active to transfer' });
  assertEquals(db.writes, writes);
  assertEquals(db.row(B)!.is_active, true);
});

Deno.test('TRANSFER: a failed grant returns 500 and leaves the source untouched; the retry completes', async () => {
  const db = new FakeDb();
  db.rows.push(activeAppleRow(A, '2027-01-04T18:01:00.000Z'));
  db.fail('upsert', { message: 'timeout' });
  const console_ = quietConsole();
  try {
    assertEquals((await send(db, transfer([A], [B]))).status, 500);
  } finally {
    console_.restore();
  }
  assertEquals(db.row(A)!.is_active, true);
  assertEquals(db.row(B), undefined);
  assertEquals((await send(db, transfer([A], [B]))).status, 200);
  assertEquals(db.row(B)!.is_active, true);
  assertEquals(db.row(A)!.is_active, false);
});

Deno.test('TRANSFER: a failed revoke returns 500; the retry re-grants safely and revokes', async () => {
  const db = new FakeDb();
  db.rows.push(activeAppleRow(A, '2027-01-04T18:01:00.000Z'));
  db.fail('update', { message: 'timeout' });
  const console_ = quietConsole();
  try {
    assertEquals((await send(db, transfer([A], [B]))).status, 500);
  } finally {
    console_.restore();
  }
  assertEquals(db.row(A)!.is_active, true); // not revoked yet
  assertEquals(db.row(B)!.is_active, true); // already granted
  assertEquals((await send(db, transfer([A], [B]))).status, 200);
  assertEquals(db.row(A)!.is_active, false);
  assertEquals(db.row(B)!.current_period_end, '2027-01-04T18:01:00.000Z');
  assertEquals(db.rows.filter((r) => r.user_id === B).length, 1);
});

Deno.test('TRANSFER: a failed read returns 500', async () => {
  const db = new FakeDb();
  db.rows.push(activeAppleRow(A, null));
  db.fail('select', { message: 'timeout' });
  const console_ = quietConsole();
  try {
    assertEquals((await send(db, transfer([A], [B]))).status, 500);
  } finally {
    console_.restore();
  }
});

Deno.test('TRANSFER keeps the longest period when several source accounts were active', async () => {
  const db = new FakeDb();
  const C = '33333333-3333-4333-8333-333333333333';
  db.users.add(C);
  db.rows.push(activeAppleRow(A, '2027-01-04T00:00:00.000Z'), activeAppleRow(C, '2027-06-01T00:00:00.000Z'));
  await send(db, transfer([A, C], [B]));
  assertEquals(db.row(B)!.current_period_end, '2027-06-01T00:00:00.000Z');
  assertEquals(db.row(A)!.is_active, false);
  assertEquals(db.row(C)!.is_active, false);
});

Deno.test('TRANSFER leaves Stripe rows and inactive Apple rows alone', async () => {
  const db = new FakeDb();
  db.rows.push(
    { ...activeAppleRow(A, '2027-01-04T00:00:00.000Z'), is_active: false },
    { user_id: A, source: 'stripe', is_active: true, current_period_end: null },
  );
  const res = await send(db, transfer([A], [B]));
  assertEquals(res.body, { received: true, ignored: 'nothing active to transfer' });
  assertEquals(db.row(A, 'stripe')!.is_active, true);
  assertEquals(db.row(B), undefined);
});

Deno.test('TRANSFER with no Supabase ids on either side is ignored', async () => {
  const db = new FakeDb();
  const res = await send(db, transfer([RC_ANON], ['$RCAnonymousID:other']));
  assertEquals(res.body, { received: true, ignored: 'transfer without supabase user ids' });
});

Deno.test('TRANSFER ignores an id that appears on both sides', async () => {
  const db = new FakeDb();
  db.rows.push(activeAppleRow(B, '2027-01-04T00:00:00.000Z'));
  const res = await send(db, transfer([B], [B]));
  assertEquals(res.body, { received: true, ignored: 'transfer without supabase user ids' });
  assertEquals(db.row(B)!.is_active, true);
});

Deno.test('TRANSFER keeps the destination’s own period when it ends later', async () => {
  const db = new FakeDb();
  db.rows.push(activeAppleRow(A, '2027-01-04T00:00:00.000Z'), activeAppleRow(B, '2027-12-01T00:00:00.000Z'));
  assertEquals((await send(db, transfer([A], [B]))).body, { received: true });
  assertEquals(db.row(B)!.current_period_end, '2027-12-01T00:00:00.000Z');
  assertEquals(db.row(B)!.is_active, true);
  assertEquals(db.row(A)!.is_active, false);
});

Deno.test('TRANSFER extends a destination whose own period ends sooner', async () => {
  const db = new FakeDb();
  db.rows.push(activeAppleRow(A, '2027-06-01T00:00:00.000Z'), activeAppleRow(B, '2027-01-04T00:00:00.000Z'));
  await send(db, transfer([A], [B]));
  assertEquals(db.row(B)!.current_period_end, '2027-06-01T00:00:00.000Z');
});

Deno.test('TRANSFER does not copy a source period that already ended; the source is still switched off', async () => {
  const db = new FakeDb();
  db.rows.push(activeAppleRow(A, new Date(NOW - 10 * DAY).toISOString()));
  const res = await send(db, transfer([A], [B]));
  assertEquals(res, { status: 200, body: { received: true, ignored: 'source period already ended' } });
  assertEquals(db.row(B), undefined);
  assertEquals(db.row(A)!.is_active, false);
});

Deno.test('TRANSFER with an ended source leaves the destination’s own period alone', async () => {
  const db = new FakeDb();
  db.rows.push(
    activeAppleRow(A, new Date(NOW - 10 * DAY).toISOString()),
    activeAppleRow(B, '2027-03-01T00:00:00.000Z'),
  );
  await send(db, transfer([A], [B]));
  assertEquals(db.row(B)!.current_period_end, '2027-03-01T00:00:00.000Z');
  assertEquals(db.row(B)!.status, 'INITIAL_PURCHASE'); // not rewritten
  assertEquals(db.row(A)!.is_active, false);
});

Deno.test('TRANSFER still copies a source period that ended within the grace', async () => {
  const db = new FakeDb();
  const end = new Date(NOW - 1 * DAY).toISOString();
  db.rows.push(activeAppleRow(A, end));
  assertEquals((await send(db, transfer([A], [B]))).body, { received: true });
  assertEquals(db.row(B)!.current_period_end, end);
  assertEquals(db.row(B)!.is_active, true);
});

Deno.test('TRANSFER to an id that is not a Supabase account is ignored; the source row runs out with its period', async () => {
  // Switching the source off at once would cut off a subscriber whose renewal was posted while signed out.
  const db = new FakeDb();
  db.rows.push(activeAppleRow(A, '2027-01-04T18:01:00.000Z'));
  const res = await send(db, transfer([RC_ANON, A], ['$RCAnonymousID:new']));
  assertEquals(res.body, { received: true, ignored: 'transfer without supabase user ids' });
  assertEquals(db.row(A)!.is_active, true);
  assertEquals(db.writes, 0);
});

// A free trial is an ordinary subscription whose first period costs nothing. RevenueCat marks it with
// period_type TRIAL and sends the trial's end as the expiry, so access must follow that date alone.
Deno.test('free trial: Premium from the start, kept after canceling, ended at expiry', async () => {
  const db = new FakeDb();
  const trial = { app_user_id: A, period_type: 'TRIAL', expiration_at_ms: NOW + 31 * DAY };
  assertEquals((await send(db, purchase(trial))).status, 200);
  assertEquals([db.row(A)!.is_active, db.row(A)!.current_period_end], [true, new Date(NOW + 31 * DAY).toISOString()]);
  await send(db, purchase({ ...trial, type: 'CANCELLATION', cancel_reason: 'UNSUBSCRIBE' }));
  assertEquals(db.row(A)!.is_active, true); // canceled trials run to their end
  await send(db, purchase({ ...trial, type: 'EXPIRATION', expiration_at_ms: NOW - 1000 }));
  assertEquals(db.row(A)!.is_active, false);
});

Deno.test('free trial that turns paid: the renewal moves the end date on', async () => {
  const db = new FakeDb();
  await send(db, purchase({ app_user_id: A, period_type: 'TRIAL', expiration_at_ms: NOW + DAY }));
  await send(db, purchase({ app_user_id: A, type: 'RENEWAL', period_type: 'NORMAL', is_trial_conversion: true, expiration_at_ms: NOW + 366 * DAY }));
  assertEquals([db.row(A)!.is_active, db.row(A)!.current_period_end], [true, new Date(NOW + 366 * DAY).toISOString()]);
});
