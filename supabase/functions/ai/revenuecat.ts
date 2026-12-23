// Asks RevenueCat directly whether a user has premium: REST API v1, GET /v1/subscribers/{app_user_id}.
// premium.ts calls this before refusing a signed-in user, in case a webhook was lost. Kept apart so it
// can be tested without the network (see supabase/tests/revenuecat.test.ts).
//
// Why v1: RevenueCat documents that looking up any merged App User ID returns the same customer. That
// matters here: a purchase made before Purchases.logIn leaves the customer under an $RCAnonymousID with
// the Supabase user id only as an alias (the first subscriber is like that). v2 doesn't document alias
// lookups, and its active entitlements come back by internal id rather than the 'premium' lookup key.
//
// Edge Function secret:
//   REVENUECAT_API_KEY  the app's public iOS SDK key (appl_..., also in src/lib/revenuecat.ts). This is
//                       the same read the SDK makes, and the key already ships inside the app, so a leak
//                       costs nothing. Don't use a v1 secret key (sk_...): it can also change customers.
// Without it, the lookup is off and the table alone decides (revenueCatLookupFromEnv returns null).
//
// Side effects and limits:
// - Like the SDK, this GET creates an empty RevenueCat customer for an id it hasn't seen (answer 201).
//   iOS accounts are logged in to RevenueCat anyway; a signed-in web user who hits the paywall also
//   gets an empty customer under their Supabase id. Harmless, but RevenueCat's customer count includes them.
// - App Store sandbox purchases (TestFlight, App Review) are included, matching the webhook and the SDK.
//   Xcode StoreKit-configuration test purchases are NOT: test this path with a TestFlight purchase.

import { PREMIUM_ENTITLEMENT } from '../_shared/entitlement.ts';
import type { RcLookup, RcPremium } from './premium.ts';

const SUBSCRIBERS_URL = 'https://api.revenuecat.com/v1/subscribers/';
/** Give up on RevenueCat after this long, so a slow answer doesn't hold up the paywall reply. */
export const RC_TIMEOUT_MS = 4000;

type V1Entitlement = { expires_date?: string | null };
type V1Subscriber = { subscriber?: { entitlements?: Record<string, V1Entitlement | undefined> } };

/**
 * Read the premium entitlement out of a GET /v1/subscribers response. The entitlements object also
 * lists EXPIRED entitlements, so the date decides: premium while expires_date is ahead, the same rule
 * the RevenueCat SDK in the app uses (during an App Store billing grace period RevenueCat moves
 * expires_date to the end of the grace). expires_date null means no expiry (a lifetime purchase or an
 * open-ended grant). Throws on a missing or unreadable date rather than guessing either way.
 */
export function premiumFromSubscriber(body: unknown, nowMs: number): RcPremium {
  const ent = (body as V1Subscriber | null)?.subscriber?.entitlements?.[PREMIUM_ENTITLEMENT];
  if (!ent) return { active: false };
  if (ent.expires_date === null) return { active: true, expiresAt: null };
  const end = typeof ent.expires_date === 'string' ? Date.parse(ent.expires_date) : Number.NaN;
  if (Number.isNaN(end)) {
    throw new Error(`unreadable premium expires_date from RevenueCat: ${JSON.stringify(ent.expires_date)}`);
  }
  return end > nowMs ? { active: true, expiresAt: new Date(end).toISOString() } : { active: false };
}

export type LookupOptions = {
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
};

/** A lookup that asks RevenueCat with this API key. Throws on network errors, timeouts and non-2xx answers. */
export function createRevenueCatLookup(apiKey: string, opts: LookupOptions = {}): RcLookup {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? RC_TIMEOUT_MS;
  return async (userId) => {
    // No X-Platform header: RevenueCat says to leave it out for informational reads (it updates last_seen).
    const res = await doFetch(SUBSCRIBERS_URL + encodeURIComponent(userId), {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      // RevenueCat's error bodies are short JSON like {"code":7225,"message":"Invalid API Key."}.
      const body = (await res.text()).slice(0, 200);
      // A bad key silently turns the whole fallback off, so make it easy to find in the logs.
      const hint = res.status === 401 || res.status === 403 ? ' REVENUECAT_API_KEY rejected:' : '';
      throw new Error(`RevenueCat ${res.status}:${hint} ${body}`);
    }
    // 200 = known customer; 201 = customer just created, so it has no purchases (handled the same way).
    return premiumFromSubscriber(await res.json(), now());
  };
}

/** The lookup configured by the REVENUECAT_API_KEY secret, or null when it isn't set. */
export function revenueCatLookupFromEnv(
  getEnv: (name: string) => string | undefined = (name) => Deno.env.get(name),
): RcLookup | null {
  const key = getEnv('REVENUECAT_API_KEY')?.trim();
  return key ? createRevenueCatLookup(key) : null;
}
