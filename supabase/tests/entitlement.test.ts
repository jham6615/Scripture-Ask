// Tests for supabase/functions/_shared/entitlement.ts (who counts as premium).
// Run: deno test --no-lock --no-prompt supabase/tests

import { assertEquals } from 'jsr:@std/assert@1';

import { ENTITLEMENT_GRACE_MS, entitlementActive } from '../functions/_shared/entitlement.ts';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

Deno.test('an inactive row is never premium', () => {
  assertEquals(entitlementActive({ is_active: false, current_period_end: iso(NOW + 1e9) }, NOW), false);
  assertEquals(entitlementActive({ is_active: null, current_period_end: null }, NOW), false);
});

Deno.test('an active row with no known period end stays premium', () => {
  assertEquals(entitlementActive({ is_active: true, current_period_end: null }, NOW), true);
});

Deno.test('an active row is premium until its period end plus the grace', () => {
  assertEquals(entitlementActive({ is_active: true, current_period_end: iso(NOW + 1000) }, NOW), true);
  assertEquals(entitlementActive({ is_active: true, current_period_end: iso(NOW - 1000) }, NOW), true);
  assertEquals(
    entitlementActive({ is_active: true, current_period_end: iso(NOW - ENTITLEMENT_GRACE_MS + 1000) }, NOW),
    true,
  );
  assertEquals(
    entitlementActive({ is_active: true, current_period_end: iso(NOW - ENTITLEMENT_GRACE_MS - 1000) }, NOW),
    false,
  );
});

Deno.test('Postgres timestamp text parses the same way', () => {
  // PostgREST returns timestamptz like "2027-01-04T18:01:00+00:00".
  assertEquals(entitlementActive({ is_active: true, current_period_end: '2027-01-04T18:01:00+00:00' }, NOW), true);
  assertEquals(entitlementActive({ is_active: true, current_period_end: '2026-11-01T00:00:00+00:00' }, NOW), false);
});

Deno.test('an unreadable date falls back to is_active', () => {
  assertEquals(entitlementActive({ is_active: true, current_period_end: 'not a date' }, NOW), true);
});

Deno.test('the grace is three days', () => {
  assertEquals(ENTITLEMENT_GRACE_MS, 3 * 24 * 60 * 60 * 1000);
});
