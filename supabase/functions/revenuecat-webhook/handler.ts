// The RevenueCat webhook's logic, kept apart from index.ts so it can be tested without a live
// Supabase project (see supabase/tests/revenuecat-webhook.test.ts). index.ts only wires in the real
// Supabase client and the shared secret.
//
// RevenueCat retries any non-200 response up to 5 times over about 80 minutes, so:
//   - 200 means "handled, or deliberately ignored": RevenueCat will not send it again.
//   - 500 means "try again later": used when a database write fails, so the event isn't lost.

import { entitlementActive, PREMIUM_ENTITLEMENT } from '../_shared/entitlement.ts';

/** Postgres foreign_key_violation: the Supabase user no longer exists (for example, a deleted account). */
const FK_VIOLATION = '23503';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type RCEvent = {
  type?: string;
  app_user_id?: string;
  original_app_user_id?: string;
  aliases?: string[];
  entitlement_id?: string | null;
  entitlement_ids?: string[] | null;
  expiration_at_ms?: number | null;
  // TRANSFER events carry only these two lists (no app_user_id, aliases, entitlements or expiry).
  transferred_from?: string[] | null;
  transferred_to?: string[] | null;
};

type DbError = { code?: string; message: string };
type DbResult<T = unknown> = { data: T | null; error: DbError | null };

/**
 * The slice of the Supabase client this handler uses. supabase-js query builders are thenables that
 * resolve to { data, error } and do NOT throw on database or network errors, so every call's error
 * must be checked.
 */
// deno-lint-ignore no-explicit-any
export type Db = { from(table: 'entitlements'): any };

type ActiveAppleRow = { user_id: string; current_period_end: string | null };

/** The distinct Supabase user ids (UUIDs) in a list of RevenueCat ids, in their original order. */
function supabaseIds(ids: (string | null | undefined)[]): string[] {
  return [...new Set(ids.filter((id): id is string => !!id && UUID_RE.test(id)))];
}

/** Pick the Supabase user id (a UUID) from the event's id fields. */
export function supabaseUserId(ev: RCEvent): string | null {
  return supabaseIds([ev.app_user_id, ...(ev.aliases ?? []), ev.original_app_user_id])[0] ?? null;
}

/** Whether this event concerns our premium entitlement (permissive when RC omits entitlement info). */
export function concernsPremium(ev: RCEvent): boolean {
  if (Array.isArray(ev.entitlement_ids) && ev.entitlement_ids.length) {
    return ev.entitlement_ids.includes(PREMIUM_ENTITLEMENT);
  }
  if (ev.entitlement_id) return ev.entitlement_id === PREMIUM_ENTITLEMENT;
  return true;
}

/**
 * Decide active state from the event. Subscription events carry expiration_at_ms (access lasts until
 * then, even after a CANCELLATION), so future expiry = active. EXPIRATION lands in the past = inactive.
 * A refund is a CANCELLATION whose expiration_at_ms RevenueCat moves back to the refund time, so it
 * revokes too. Returns null for events we shouldn't act on (e.g. TEST, or no expiry information).
 */
export function activeFromEvent(ev: RCEvent, nowMs: number): boolean | null {
  if (ev.type === 'TEST') return null;
  if (typeof ev.expiration_at_ms === 'number') return ev.expiration_at_ms > nowMs;
  if (ev.type === 'EXPIRATION') return false;
  return null;
}

/**
 * Answer a failed database write. A missing Supabase user can never succeed on retry, so acknowledge
 * it (200) but log it; anything else gets a 500 so RevenueCat sends the event again.
 */
function dbFailure(context: string, error: DbError): Response {
  if (error.code === FK_VIOLATION) {
    console.warn(`[revenuecat-webhook] ${context}: Supabase user not found, skipping (${error.message})`);
    return Response.json({ received: true, ignored: 'unknown supabase user' });
  }
  console.error(`[revenuecat-webhook] ${context} failed: ${error.code ?? 'no code'} ${error.message}`);
  return new Response('Database write failed', { status: 500 });
}

/** Sort key for picking the longest-lasting row: a row with no known end counts as the latest. */
const periodEnd = (row: ActiveAppleRow): number =>
  row.current_period_end ? Date.parse(row.current_period_end) : Number.POSITIVE_INFINITY;

const longest = (rows: ActiveAppleRow[]): ActiveAppleRow =>
  rows.reduce((best, row) => (periodEnd(row) > periodEnd(best) ? row : best));

/**
 * TRANSFER: RevenueCat moved purchases from one set of App User IDs to another. In this app that
 * happens when someone restores purchases while signed in to a different account (the project's
 * transfer behavior is "Transfer to new App User ID"). The event has no expiry, so we move the Apple
 * entitlement row across instead: the destination account takes over the source account's active
 * period, then the source account loses it.
 *
 * - A source row whose period has already ended (past the grace) unlocks nothing, so it is switched
 *   off but not copied.
 * - A destination that already has its own active period keeps it if it ends later.
 * - A purchase that moved only to ids that aren't Supabase accounts (an anonymous RevenueCat id) is
 *   ignored, so the source row runs out at the end of its period (renewals now go to the other id).
 *   Switching it off at once was tried and dropped: a subscriber who signs out, gets a renewal posted
 *   while signed out, and signs back in would lose access at once, and logging in doesn't bring the
 *   purchase back (only Restore does).
 *
 * Retry-safe: only rows that are still active are copied. If a retry arrives after the source rows
 * were already switched off, there is nothing left to copy and the destination is left untouched.
 */
async function handleTransfer(db: Db, ev: RCEvent, nowMs: number): Promise<Response> {
  const toIds = supabaseIds(ev.transferred_to ?? []);
  const fromIds = supabaseIds(ev.transferred_from ?? []).filter((id) => !toIds.includes(id));
  if (!toIds.length || !fromIds.length) {
    return Response.json({ received: true, ignored: 'transfer without supabase user ids' });
  }
  const nowIso = new Date(nowMs).toISOString();

  const { data, error: readError } = (await db
    .from('entitlements')
    .select('user_id, current_period_end')
    .eq('source', 'apple')
    .eq('is_active', true)
    .in('user_id', [...fromIds, ...toIds])) as DbResult<ActiveAppleRow[]>;
  if (readError) return dbFailure('TRANSFER read', readError);
  const rows = data ?? [];
  const sourceRows = rows.filter((r) => fromIds.includes(r.user_id));
  if (!sourceRows.length) return Response.json({ received: true, ignored: 'nothing active to transfer' });

  const liveSourceRows = sourceRows.filter((r) =>
    entitlementActive({ is_active: true, current_period_end: r.current_period_end }, nowMs)
  );

  if (liveSourceRows.length) {
    const source = longest(liveSourceRows);
    // Grant the destination first, so a failure part-way through errs on the side of access.
    const { error: grantError } = (await db.from('entitlements').upsert(
      toIds.map((userId) => ({
        user_id: userId,
        source: 'apple',
        is_active: true,
        status: 'TRANSFER',
        rc_app_user_id: userId,
        current_period_end: longest([source, ...rows.filter((r) => r.user_id === userId)]).current_period_end,
        updated_at: nowIso,
      })),
      { onConflict: 'user_id,source' },
    )) as DbResult;
    if (grantError) return dbFailure('TRANSFER grant', grantError);
  }

  const { error: revokeError } = (await db
    .from('entitlements')
    .update({ is_active: false, status: 'TRANSFER', updated_at: nowIso })
    .eq('source', 'apple')
    .in('user_id', fromIds)) as DbResult;
  if (revokeError) return dbFailure('TRANSFER revoke', revokeError);

  if (!liveSourceRows.length) return Response.json({ received: true, ignored: 'source period already ended' });
  return Response.json({ received: true });
}

/** Mirror one subscription lifecycle event into the user's 'apple' entitlement row. */
async function handleLifecycle(db: Db, ev: RCEvent, nowMs: number): Promise<Response> {
  // Always 200 for events we intentionally ignore, so RevenueCat doesn't retry them.
  if (!concernsPremium(ev)) return Response.json({ received: true, ignored: 'not premium' });

  const active = activeFromEvent(ev, nowMs);
  if (active === null) return Response.json({ received: true, ignored: ev.type ?? 'unknown' });

  const userId = supabaseUserId(ev);
  if (!userId) return Response.json({ received: true, ignored: 'no supabase user id' });

  const { error } = (await db.from('entitlements').upsert(
    {
      user_id: userId,
      source: 'apple',
      is_active: active,
      status: ev.type ?? null,
      rc_app_user_id: ev.app_user_id ?? null,
      current_period_end:
        typeof ev.expiration_at_ms === 'number' ? new Date(ev.expiration_at_ms).toISOString() : null,
      updated_at: new Date(nowMs).toISOString(),
    },
    { onConflict: 'user_id,source' },
  )) as DbResult;
  if (error) return dbFailure(ev.type ?? 'event', error);

  return Response.json({ received: true });
}

/** Build the request handler. `now` is injectable for tests. */
export function createHandler(
  db: Db,
  expectedAuth: string,
  now: () => number = Date.now,
): (req: Request) => Promise<Response> {
  return async (req) => {
    // Shared-secret auth. With no secret configured, every request is refused.
    const auth = req.headers.get('Authorization') ?? '';
    if (!expectedAuth || auth !== expectedAuth) {
      return new Response('Unauthorized', { status: 401 });
    }

    let event: RCEvent;
    try {
      const body = await req.json();
      event = (body?.event ?? {}) as RCEvent;
    } catch {
      return new Response('Bad JSON', { status: 400 });
    }

    try {
      const nowMs = now();
      if (event.type === 'TRANSFER') return await handleTransfer(db, event, nowMs);
      return await handleLifecycle(db, event, nowMs);
    } catch (e) {
      console.error(`[revenuecat-webhook] ${event.type ?? 'event'} handler error:`, e);
      return new Response(`Handler error: ${e instanceof Error ? e.message : e}`, { status: 500 });
    }
  };
}
