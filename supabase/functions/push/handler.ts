// Remembers which phones want notifications (see migration 0005). Kept apart from index.ts so it can be
// tested without a live project (see supabase/tests/push.test.ts). Sending is not here on purpose: nothing
// on the internet can trigger an announcement (scripts/announce.ts sends them).
//
// POST { action: 'register', token, previous?, appVersion? } → { ok: true }
// POST { action: 'unregister', token }                      → { ok: true }
//
// Works signed out, since reading needs no account. A token can only be guessed by the phone that holds it.

export type PushDeps = {
  save(token: string, appVersion: string | null): Promise<void>;
  remove(token: string): Promise<void>;
  /** Take one unit of today's allowance for new registrations, across everyone; false when used up. */
  consume(): Promise<boolean>;
  log(message: string): void;
};

const TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,64}\]$/;
const isToken = (v: unknown): v is string => typeof v === 'string' && TOKEN.test(v);

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });

export function createPushHandler(deps: PushDeps) {
  return async function handle(req: Request): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
    if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
    const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    if (body.action !== 'register' && body.action !== 'unregister') {
      return json({ error: "action must be 'register' or 'unregister'" }, 400);
    }
    if (!isToken(body.token)) return json({ error: 'not a push token' }, 400);

    try {
      if (body.action === 'unregister') {
        await deps.remove(body.token);
        return json({ ok: true });
      }
      if (!(await deps.consume())) return json({ error: 'try again tomorrow' }, 429);
      const version = typeof body.appVersion === 'string' && /^[\d.]{1,20}$/.test(body.appVersion) ? body.appVersion : null;
      await deps.save(body.token, version);
      // The phone got a new token: the old one is dead.
      if (isToken(body.previous) && body.previous !== body.token) await deps.remove(body.previous);
      return json({ ok: true });
    } catch (e) {
      deps.log(e instanceof Error ? e.message : String(e));
      return json({ error: 'unavailable' }, 503);
    }
  };
}
