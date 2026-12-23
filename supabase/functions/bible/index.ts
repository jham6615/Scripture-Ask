// Supabase Edge Function: licensed Bible versions for Premium readers (see handler.ts).
//
// Secrets:
//   API_BIBLE_KEY             the API.Bible key. Unset = off: the app stops listing these versions.
//   BIBLE_DAILY_LIMIT  300    chapters per reader per day (the app loads neighbouring chapters too)
//   REVENUECAT_API_KEY        shared with the ai function, for when a purchase webhook was missed
// config.toml sets verify_jwt = false; this function checks the user's JWT itself.

import { createClient } from 'jsr:@supabase/supabase-js@2';

import { callerFromUser, utcDay } from '../ai/authorize.ts';
import { createPremiumCheck } from '../ai/premium.ts';
import { revenueCatLookupFromEnv } from '../ai/revenuecat.ts';
import { createBibleHandler, NLT } from './handler.ts';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const premium = createPremiumCheck(admin, revenueCatLookupFromEnv());

const envInt = (name: string, fallback: number): number => {
  const n = Number.parseInt(Deno.env.get(name) ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const DAILY_LIMIT = envInt('BIBLE_DAILY_LIMIT', 300);
const RC_CHECKS_DAILY_LIMIT = envInt('AI_RC_CHECKS_DAILY_LIMIT', 10);

const today = () => utcDay(new Date());
const subject = (userId: string) => `user:${userId}`;

async function take(userId: string, bucket: string, limit: number): Promise<boolean> {
  const { data, error } = await admin.rpc('ai_consume', { p_subject: subject(userId), p_bucket: bucket, p_limit: limit });
  if (error) throw new Error(`usage check failed: ${error.message}`);
  return data === true;
}
const giveBack = async (userId: string, bucket: string) => {
  await admin.rpc('ai_refund', { p_subject: subject(userId), p_bucket: bucket });
};

Deno.serve(
  createBibleHandler({
    apiKey: Deno.env.get('API_BIBLE_KEY') || undefined,
    versions: [NLT],
    async accountId(req) {
      const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
      if (token.split('.').length !== 3) return null; // the publishable key, not a user
      const { data, error } = await admin.auth.getUser(token);
      if (error || !data.user) return null;
      const caller = callerFromUser(data.user);
      return caller.isAnonymous ? null : caller.id;
    },
    async isPremium(userId) {
      if (await premium.fromTable(userId)) return true;
      if (!premium.canAskRevenueCat) return false;
      // Same daily allowance of RevenueCat checks as the ai function.
      const bucket = `rc_check:${today()}`;
      if (!(await take(userId, bucket, RC_CHECKS_DAILY_LIMIT))) return false;
      const answer = await premium.confirmWithRevenueCat(userId);
      if (answer === 'unavailable') await giveBack(userId, bucket).catch(() => {});
      return answer === 'premium';
    },
    consume: (userId) => take(userId, `bible:${today()}`, DAILY_LIMIT),
    refund: (userId) => giveBack(userId, `bible:${today()}`),
    fetch,
    now: Date.now,
    log: (message) => console.error(`[bible] ${message}`),
  }),
);
