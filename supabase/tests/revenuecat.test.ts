// Tests for supabase/functions/ai/revenuecat.ts: reading RevenueCat's GET /v1/subscribers answer.
// Run: deno test --no-lock --no-prompt supabase/tests

import { assert, assertEquals, assertRejects, assertStringIncludes } from 'jsr:@std/assert@1';

import { createRevenueCatLookup, premiumFromSubscriber, revenueCatLookupFromEnv } from '../functions/ai/revenuecat.ts';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const KEY = 'appl_test_public_key';
const USER = 'b6c247d4-b3ce-4e38-9500-73b3e21c75d3';
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z'); // RevenueCat's format

/** A GET /v1/subscribers body (abridged) with these entitlements. */
const subscriber = (entitlements: Record<string, unknown>) => ({
  request_date: iso(NOW),
  request_date_ms: NOW,
  subscriber: {
    original_app_user_id: '$RCAnonymousID:ecf7175e832448b4b795df72fef998e2',
    entitlements,
    subscriptions: {},
  },
});

const premium = (expires: string | null, grace: string | null = null) => ({
  premium: { expires_date: expires, grace_period_expires_date: grace, product_identifier: 'premium_monthly' },
});

// ── premiumFromSubscriber ────────────────────────────────────────────────────────────────────────

Deno.test('premium until its expiry date', () => {
  assertEquals(premiumFromSubscriber(subscriber(premium(iso(NOW + 27 * DAY))), NOW), {
    active: true,
    expiresAt: new Date(NOW + 27 * DAY).toISOString(),
  });
});

Deno.test('an expired entitlement is still listed, but is not premium', () => {
  assertEquals(premiumFromSubscriber(subscriber(premium(iso(NOW - DAY))), NOW), { active: false });
  assertEquals(premiumFromSubscriber(subscriber(premium(iso(NOW))), NOW), { active: false });
});

Deno.test('only expires_date decides, as in the SDK (RevenueCat moves it to the end of a billing grace)', () => {
  // In a grace period expires_date already equals the grace end:
  assertEquals(premiumFromSubscriber(subscriber(premium(iso(NOW + 5 * DAY), iso(NOW + 5 * DAY))), NOW), {
    active: true,
    expiresAt: new Date(NOW + 5 * DAY).toISOString(),
  });
  // A grace date later than an expiry RevenueCat has already ended doesn't bring access back:
  assertEquals(premiumFromSubscriber(subscriber(premium(iso(NOW - DAY), iso(NOW + 5 * DAY))), NOW), {
    active: false,
  });
});

Deno.test('no expiry (lifetime or open-ended grant): premium with no end date (premium.ts caps what it saves)', () => {
  assertEquals(premiumFromSubscriber(subscriber(premium(null)), NOW), { active: true, expiresAt: null });
});

Deno.test('no premium entitlement, or only a different one: not premium', () => {
  assertEquals(premiumFromSubscriber(subscriber({}), NOW), { active: false });
  assertEquals(premiumFromSubscriber(subscriber({ other: { expires_date: iso(NOW + DAY) } }), NOW), {
    active: false,
  });
  assertEquals(premiumFromSubscriber({}, NOW), { active: false });
});

Deno.test('an unreadable or missing expiry throws instead of guessing', () => {
  let threw = 0;
  for (const ent of [{ expires_date: 'soon' }, {}, { expires_date: 12345 }]) {
    try {
      premiumFromSubscriber(subscriber({ premium: ent }), NOW);
    } catch {
      threw++;
    }
  }
  assertEquals(threw, 3);
});

// ── createRevenueCatLookup ───────────────────────────────────────────────────────────────────────

type Call = { url: string; init: RequestInit };

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchFn = ((url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return Promise.resolve(respond(call));
  }) as typeof fetch;
  return { fetchFn, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.test('asks GET /v1/subscribers/{id} with the key as a Bearer token and no X-Platform header', async () => {
  const { fetchFn, calls } = fakeFetch(() => json(subscriber(premium(iso(NOW + DAY)))));
  const lookup = createRevenueCatLookup(KEY, { fetch: fetchFn, now: () => NOW });
  assertEquals((await lookup(USER)).active, true);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].url, `https://api.revenuecat.com/v1/subscribers/${USER}`);
  const headers = new Headers(calls[0].init.headers);
  assertEquals(headers.get('Authorization'), `Bearer ${KEY}`);
  assertEquals(headers.get('X-Platform'), null);
  assert(calls[0].init.signal instanceof AbortSignal, 'the request has a timeout');
  assertEquals(calls[0].init.method ?? 'GET', 'GET');
});

Deno.test('the id is URL-encoded', async () => {
  const { fetchFn, calls } = fakeFetch(() => json(subscriber({})));
  await createRevenueCatLookup(KEY, { fetch: fetchFn })('$RCAnonymousID:abc/def');
  assertEquals(calls[0].url, 'https://api.revenuecat.com/v1/subscribers/%24RCAnonymousID%3Aabc%2Fdef');
});

Deno.test('201 (RevenueCat just created the customer) means no purchases: not premium', async () => {
  const { fetchFn } = fakeFetch(() => json(subscriber({}), 201));
  assertEquals(await createRevenueCatLookup(KEY, { fetch: fetchFn })(USER), { active: false });
});

Deno.test('an error answer throws with its status, without the key in the message', async () => {
  for (const [status, body] of [[401, { code: 7225, message: 'Invalid API Key.' }], [429, {}], [500, {}]] as const) {
    const { fetchFn } = fakeFetch(() => json(body, status));
    const err = await assertRejects(() => createRevenueCatLookup(KEY, { fetch: fetchFn })(USER));
    assertStringIncludes(String(err), `RevenueCat ${status}`);
    assert(!String(err).includes(KEY), 'the key must not be logged');
  }
});

Deno.test('a rejected key (401/403) gets a searchable message; other errors do not', async () => {
  for (const status of [401, 403]) {
    const { fetchFn } = fakeFetch(() => json({ code: 7225, message: 'Invalid API Key.' }, status));
    const err = await assertRejects(() => createRevenueCatLookup(KEY, { fetch: fetchFn })(USER));
    assertStringIncludes(String(err), 'REVENUECAT_API_KEY rejected');
  }
  const { fetchFn } = fakeFetch(() => json({}, 500));
  const err = await assertRejects(() => createRevenueCatLookup(KEY, { fetch: fetchFn })(USER));
  assert(!String(err).includes('REVENUECAT_API_KEY rejected'));
});

Deno.test('a network error is passed on to the caller (who treats it as "unavailable": write nothing, do not count the check)', async () => {
  const fetchFn = (() => Promise.reject(new TypeError('connection refused'))) as typeof fetch;
  await assertRejects(() => createRevenueCatLookup(KEY, { fetch: fetchFn })(USER), TypeError);
});

Deno.test('a slow RevenueCat is abandoned after the timeout', async () => {
  const fetchFn = ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    })) as typeof fetch;
  const started = Date.now();
  await assertRejects(() => createRevenueCatLookup(KEY, { fetch: fetchFn, timeoutMs: 20 })(USER));
  assert(Date.now() - started < 2000);
});

Deno.test('a 200 with a body that is not JSON throws', async () => {
  const { fetchFn } = fakeFetch(() => new Response('<html>oops</html>', { status: 200 }));
  await assertRejects(() => createRevenueCatLookup(KEY, { fetch: fetchFn })(USER));
});

// ── revenueCatLookupFromEnv ──────────────────────────────────────────────────────────────────────

Deno.test('the lookup is off when REVENUECAT_API_KEY is unset or blank, on when it is set', () => {
  assertEquals(revenueCatLookupFromEnv(() => undefined), null);
  assertEquals(revenueCatLookupFromEnv(() => '   '), null);
  assertEquals(typeof revenueCatLookupFromEnv((name) => (name === 'REVENUECAT_API_KEY' ? KEY : undefined)), 'function');
});
