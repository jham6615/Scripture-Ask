// Supabase Edge Function — RevenueCat webhook → Supabase `entitlements`.
//
// Fires on Apple (and future Android) subscription lifecycle events from RevenueCat, and mirrors the
// resulting premium status into public.entitlements (source = 'apple'). The `ai` function reads that
// table to decide who is premium, so without this an App Store subscriber is treated as free.
//
// Why this works: the app calls Purchases.logIn(<supabase user id>) (see src/lib/revenuecat.ts), so
// RevenueCat's app_user_id (or one of its aliases) IS the Supabase user id. We read it off the event
// and upsert by user. TRANSFER events move the row from one account to another. The logic lives in
// handler.ts (tested in supabase/tests/revenuecat-webhook.test.ts).
//
// Deployed with verify_jwt = false (RevenueCat sends no Supabase JWT). We authenticate instead by
// comparing the Authorization header to a shared secret configured on both sides.
//
// Secrets:
//   REVENUECAT_WEBHOOK_AUTH   a random string; the SAME value is the "Authorization header value" of the
//                             "Supabase entitlements" webhook in RevenueCat → Integrations → Webhooks.
// Auto-injected by Supabase: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import { createClient } from 'jsr:@supabase/supabase-js@2';

import { createHandler } from './handler.ts';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

Deno.serve(createHandler(admin, Deno.env.get('REVENUECAT_WEBHOOK_AUTH') ?? ''));
