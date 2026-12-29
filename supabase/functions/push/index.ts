// Supabase Edge Function: which phones want notifications (see handler.ts).
// config.toml sets verify_jwt = false: signed-out readers can ask for notifications too.
//
// Secrets: PUSH_DAILY_REGISTRATIONS 5000   registrations accepted per day in total, so nobody can flood the table

import { createClient } from 'jsr:@supabase/supabase-js@2';

import { utcDay } from '../ai/authorize.ts';
import { createPushHandler } from './handler.ts';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const limit = Number.parseInt(Deno.env.get('PUSH_DAILY_REGISTRATIONS') ?? '', 10) || 5000;

Deno.serve(
  createPushHandler({
    async save(token, appVersion) {
      const { error } = await admin
        .from('push_tokens')
        .upsert({ token, app_version: appVersion, updated_at: new Date().toISOString() });
      if (error) throw new Error(`save failed: ${error.message}`);
    },
    async remove(token) {
      const { error } = await admin.from('push_tokens').delete().eq('token', token);
      if (error) throw new Error(`remove failed: ${error.message}`);
    },
    async consume() {
      const { data, error } = await admin.rpc('ai_consume', {
        p_subject: 'push',
        p_bucket: `register:${utcDay(new Date())}`,
        p_limit: limit,
      });
      if (error) throw new Error(`usage check failed: ${error.message}`);
      return data === true;
    },
    log: (message) => console.error(`[push] ${message}`),
  }),
);
