// Supabase Edge Function — AI proxy for Easy Bible, with server-side metering.
//
// The app sends ready-made chat messages; this adds the secret OpenAI key (Secret OPENAI_API_KEY,
// never written in code) and returns the model's reply. Before calling the model it decides whether
// the caller may, so the free tier and the abuse caps can't be bypassed by editing the app or calling
// this endpoint directly. Counting happens in public.ai_usage (migration 0004), per Supabase user.
// Caveat: a signed-out reader who reinstalls gets a new anonymous user, and with it one more free
// question; Supabase's anonymous sign-in rate limit (and CAPTCHA, if enabled) bounds that.
//
// Every request must carry:
//   - a Supabase user JWT: a real account, or the anonymous user the app creates for a signed-out
//     reader (src/lib/api.ts, ensureAiSession). No user → 401 { code: 'auth_required' }.
//   - `kind: 'chat' | 'suggestions'`. Anything else → 400.
//
// Limits (each can be overridden with an Edge Function secret of the same name):
//   AI_FREE_CHAT_LIMIT          1    lifetime chat questions for a non-premium user
//   AI_PREMIUM_DAILY_LIMIT      300  chat questions per day for premium (a fair-use ceiling; the app says there
//                                    is one but not the number)
//   AI_PREMIUM_MONTHLY_LIMIT    0    chat questions per calendar month for premium; 0 = no monthly limit (off for
//                                    now, owner's decision 2026-12-22). When set, after that many...
//   AI_PREMIUM_SLOWED_LIMIT     20   ...this many a day until the month ends
//   AI_SUGGESTIONS_DAILY_LIMIT  60   suggestion-card generations per user per day
//   AI_RC_CHECKS_DAILY_LIMIT    10   RevenueCat checks per signed-in user per day, made only when
//                                    they would otherwise get the paywall (see below)
//   AI_REFUNDS_DAILY_LIMIT      20   failed requests given back per user per day
// Days and months are UTC. supabase/queries/heavy-users.sql shows who comes close to the premium limits.
//
// The caller's messages are shortened, and for suggestions the instructions are replaced: see messages.ts.
//
// The model is gpt-6-luna; the AI_MODEL secret overrides it (see model.ts).
//
// Premium = any active row in public.entitlements (written by stripe-webhook / revenuecat-webhook)
// whose current_period_end hasn't passed, allowing a short grace (see _shared/entitlement.ts).
// Before refusing a signed-in user, it also asks RevenueCat directly, in case a webhook was lost, and
// saves the answer (authorize.ts, premium.ts, revenuecat.ts). That needs the REVENUECAT_API_KEY secret
// described in revenuecat.ts; without it the check is skipped and the table alone decides.
// Auto-injected by Supabase: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// config.toml sets verify_jwt = false: the gateway doesn't check the JWT, this function does (below),
// so it can answer with a clear auth_required code instead of a bare gateway 401.

import { createClient } from 'jsr:@supabase/supabase-js@2';

import {
  callerFromUser,
  createAuthorizer,
  type Caller,
  type Denial,
  type Grant,
  type Kind,
  refundGrant,
  utcDay,
} from './authorize.ts';
import { MAX_BODY_BYTES, modelMessages, parseMessages } from './messages.ts';
import { askModel, DEFAULT_MODEL } from './model.ts';
import { createPremiumCheck } from './premium.ts';
import { revenueCatLookupFromEnv } from './revenuecat.ts';

const MODEL = Deno.env.get('AI_MODEL')?.trim() || DEFAULT_MODEL;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const envInt = (name: string, fallback: number): number => {
  const n = Number.parseInt(Deno.env.get(name) ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const LIMITS = {
  freeChat: envInt('AI_FREE_CHAT_LIMIT', 1),
  premiumDaily: envInt('AI_PREMIUM_DAILY_LIMIT', 300),
  premiumMonthly: envInt('AI_PREMIUM_MONTHLY_LIMIT', 0),
  premiumSlowedDaily: envInt('AI_PREMIUM_SLOWED_LIMIT', 20),
  suggestionsDaily: envInt('AI_SUGGESTIONS_DAILY_LIMIT', 60),
  rcChecksDaily: envInt('AI_RC_CHECKS_DAILY_LIMIT', 10),
  refundsDaily: envInt('AI_REFUNDS_DAILY_LIMIT', 20),
};

// Hard caps on a single answer, whatever the client asks for.
const MAX_TOKENS = { chat: 3500, suggestions: 500 } as const;

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: cors });
const today = () => utcDay(new Date());
const isKind = (v: unknown): v is Kind => v === 'chat' || v === 'suggestions';

const AUTH_REQUIRED: Denial = { status: 401, code: 'auth_required', error: 'Please sign in to ask a question.' };

/** The Supabase user behind the request's JWT, or null (publishable key only, expired, or invalid). */
async function callerFrom(req: Request): Promise<Caller | null> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  // The publishable key isn't a JWT. Only a session token (three dot-separated parts) can be a user.
  if (token.split('.').length !== 3) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data.user) return null;
  return callerFromUser(data.user);
}

/** Take one unit from a usage bucket; false when the bucket is full. */
async function consume(subject: string, bucket: string, limit: number): Promise<boolean> {
  const { data, error } = await admin.rpc('ai_consume', { p_subject: subject, p_bucket: bucket, p_limit: limit });
  if (error) throw new Error(`usage check failed: ${error.message}`);
  return data === true;
}

/** Give back one unit taken from a usage bucket. Errors are ignored (they cost the user one unit). */
async function refund(subject: string, bucket: string): Promise<void> {
  await admin.rpc('ai_refund', { p_subject: subject, p_bucket: bucket });
}

/** Decide whether this caller may call the model, and record it against the right bucket. */
const usage = { consume, refund, limits: LIMITS, today };
const authorize = createAuthorizer({ ...usage, premium: createPremiumCheck(admin, revenueCatLookupFromEnv()) });

/** The request body, or null when it is too big to be a chat. */
async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  if (Number(req.headers.get('Content-Length')) > MAX_BODY_BYTES) return null;
  const raw = await req.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) return null;
  try {
    const body = JSON.parse(new TextDecoder().decode(raw));
    return body && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);

  // Set once a usage unit has been taken, so any later failure can give it back.
  let grant: Grant | null = null;
  try {
    const body = await readBody(req);
    if (!body) return json({ error: 'The request is too long' }, 413);
    const kind = body.kind;
    if (!isKind(kind)) return json({ error: "kind must be 'chat' or 'suggestions'" }, 400);
    const sent = parseMessages(body.messages);
    const messages = sent && modelMessages(kind, sent);
    if (!messages) return json({ error: 'messages[] is missing, malformed, or has no question' }, 400);

    const caller = await callerFrom(req);
    if (!caller) return json({ error: AUTH_REQUIRED.error, code: AUTH_REQUIRED.code }, AUTH_REQUIRED.status);
    const decision = await authorize(caller, kind);
    if ('code' in decision) return json({ error: decision.error, code: decision.code }, decision.status);
    grant = decision;

    const key = Deno.env.get('OPENAI_API_KEY');
    if (!key) throw new Error('OPENAI_API_KEY is not set');

    const requestedTokens = Number(body.maxTokens) > 0 ? Math.floor(Number(body.maxTokens)) : 600;
    const rawTemp = Number(body.temperature);
    const temperature = Number.isFinite(rawTemp) ? Math.min(Math.max(rawTemp, 0), 1.5) : 0.7;

    const content = await askModel(key, MODEL, {
      messages,
      temperature,
      maxTokens: Math.min(requestedTokens, MAX_TOKENS[kind]),
    });
    return json({ content });
  } catch (e) {
    // Don't charge the user for an answer they never got.
    if (grant) await refundGrant(usage, grant);
    // The details can name our OpenAI account, so they go to the log, not to the caller.
    console.error(`[ai] ${e instanceof Error ? e.message : String(e)}`);
    return json({ error: 'The answer could not be generated. Please try again.' }, 500);
  }
});
