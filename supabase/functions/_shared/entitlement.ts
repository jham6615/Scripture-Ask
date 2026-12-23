// When does a public.entitlements row still unlock premium? Used by the ai function's premium check
// and by revenuecat-webhook's TRANSFER handling, and kept on its own so it can be tested without a
// live project (see supabase/tests/entitlement.test.ts).

/** Our entitlement id (lookup key) in RevenueCat that unlocks premium. */
export const PREMIUM_ENTITLEMENT = 'premium';

/**
 * How long past current_period_end a row still counts. Webhooks for a renewal can land a little after
 * the old period ends, so a short grace keeps a renewing subscriber from being cut off. It also caps
 * how long a missed expiration (a webhook that never arrived) can leave someone premium.
 */
export const ENTITLEMENT_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

export type EntitlementRow = { is_active: boolean | null; current_period_end: string | null };

/**
 * Premium when the row is active and its period has not ended (plus the grace). A row with no known
 * period end (for example a Stripe row written without one) stays premium while it is active.
 */
export function entitlementActive(row: EntitlementRow, nowMs: number): boolean {
  if (row.is_active !== true) return false;
  if (!row.current_period_end) return true;
  const end = Date.parse(row.current_period_end);
  // An unreadable date shouldn't lock a paying user out; trust is_active then.
  return Number.isNaN(end) || end + ENTITLEMENT_GRACE_MS > nowMs;
}
