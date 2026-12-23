import { isAuthApiError, isAuthSessionMissingError } from '@supabase/supabase-js';

import { supabase } from './supabase';

/**
 * Reads the signed-in user's premium entitlement from Supabase.
 *
 * The `entitlements` table is the cross-platform source of truth: web Stripe purchases land here via
 * the stripe-webhook Edge Function, and iOS Apple subscriptions via the revenuecat-webhook. There is
 * one row per source ('apple' / 'stripe'); the account is premium if ANY row is active. Returns false
 * when signed out or when no row is active, and null when the server couldn't be asked (offline), so that
 * losing the connection never looks like losing Premium.
 */
export async function fetchServerEntitlement(): Promise<boolean | null> {
  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();
  // Signed out only when that's definite: no session, or one the server rejected. Anything else is a hiccup.
  const definite =
    !userError ||
    isAuthSessionMissingError(userError) ||
    (isAuthApiError(userError) && userError.status < 500 && userError.status !== 429);
  if (!definite) return null;
  if (!user) return false;

  const { data, error } = await supabase
    .from('entitlements')
    .select('is_active')
    .eq('user_id', user.id);

  if (error) return null;
  return (data ?? []).some((row) => row.is_active === true);
}
