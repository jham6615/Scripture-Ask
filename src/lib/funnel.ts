// Funnel measurement. Records a few first-run milestones as RevenueCat customer attributes, so each
// customer row in RevenueCat shows the Apple Ads campaign/keyword that brought them (set by the Apple
// Search Ads integration) next to whether they asked a question, saw the Premium screen, and bought.
// No extra SDK and no server: RevenueCat is already the purchase provider. iOS only (no web SDK).
//
// Attribute names (all string values; RevenueCat's customer list CSV export includes them):
//   fn_v          funnel build marker, bumped when the first-run flow changes, to split cohorts
//   fn_first_q    ISO time the first question was sent
//   fn_q          questions sent from this install
//   fn_pw_first   ISO time the Premium screen was first shown
//   fn_pw         Premium screen views from this install
//   fn_pw_src     what opened the Premium screen most recently (ask, hint, upgrade_card, account, server)
//   fn_consent    "agreed" or "declined" (AI data-sharing permission), with fn_consent_at
//   fn_signin_pw  ISO time sign-in was started from the Premium screen
//
// Counts live in AsyncStorage so they survive relaunches; RevenueCat batches attribute syncs itself.

import AsyncStorage from '@react-native-async-storage/async-storage';
import Purchases from 'react-native-purchases';

import { purchasesReady } from '@/lib/revenuecat';

/** Bump when the first-run flow changes so before/after cohorts can be told apart. */
export const FUNNEL_VERSION = 'f1';

const STORAGE_KEY = 'bf:funnel';

type Counters = { q: number; pw: number; firstQ?: string; pwFirst?: string };

let counters: Counters = { q: 0, pw: 0 };
let loaded: Promise<void> | null = null;

function load(): Promise<void> {
  if (!loaded) {
    loaded = AsyncStorage.getItem(STORAGE_KEY)
      .then((raw) => {
        if (!raw) return;
        const s = JSON.parse(raw) as Partial<Counters>;
        counters = {
          q: typeof s.q === 'number' ? s.q : 0,
          pw: typeof s.pw === 'number' ? s.pw : 0,
          firstQ: s.firstQ,
          pwFirst: s.pwFirst,
        };
      })
      .catch(() => {});
  }
  return loaded;
}

const save = () => AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(counters)).catch(() => {});

function setAttributes(attrs: Record<string, string>): void {
  if (!purchasesReady()) return;
  try {
    void Promise.resolve(Purchases.setAttributes(attrs)).catch(() => {});
  } catch {
    // Measurement must never break the app.
  }
}

const now = () => new Date().toISOString();

export type PaywallSource = 'ask' | 'hint' | 'upgrade_card' | 'account' | 'server' | 'other';

/** Once per launch, after RevenueCat is configured: stamp the funnel build marker. */
export function trackLaunch(): void {
  setAttributes({ fn_v: FUNNEL_VERSION });
}

/** A question was handed to the AI (free or paid). */
export function trackQuestionSent(): void {
  void load().then(() => {
    counters.q += 1;
    const attrs: Record<string, string> = { fn_q: String(counters.q) };
    if (!counters.firstQ) {
      counters.firstQ = now();
      attrs.fn_first_q = counters.firstQ;
    }
    save();
    setAttributes(attrs);
  });
}

/** The Premium screen was shown. */
export function trackPaywallView(source: PaywallSource): void {
  void load().then(() => {
    counters.pw += 1;
    const attrs: Record<string, string> = { fn_pw: String(counters.pw), fn_pw_src: source };
    if (!counters.pwFirst) {
      counters.pwFirst = now();
      attrs.fn_pw_first = counters.pwFirst;
    }
    save();
    setAttributes(attrs);
  });
}

/** The AI data-sharing permission was answered. */
export function trackConsent(answer: 'agreed' | 'declined'): void {
  setAttributes({ fn_consent: answer, fn_consent_at: now() });
}

/** Sign-in was started from the Premium screen. */
export function trackSignInFromPaywall(): void {
  setAttributes({ fn_signin_pw: now() });
}

const FUNNEL_KEYS = ['fn_v', 'fn_first_q', 'fn_q', 'fn_pw_first', 'fn_pw', 'fn_pw_src', 'fn_consent', 'fn_consent_at', 'fn_signin_pw'];

/**
 * Account deletion: remove these milestones from the RevenueCat customer and from the device. Waits for
 * RevenueCat to receive the change (best effort, a few seconds at most), since the account is about to go.
 */
export async function clearFunnelData(): Promise<void> {
  counters = { q: 0, pw: 0 };
  loaded = Promise.resolve();
  await AsyncStorage.removeItem(STORAGE_KEY).catch(() => {});
  if (!purchasesReady()) return;
  try {
    const cleared: Record<string, string | null> = {};
    for (const k of FUNNEL_KEYS) cleared[k] = null;
    await Purchases.setAttributes(cleared);
    await Promise.race([
      Purchases.syncAttributesAndOfferingsIfNeeded(),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
  } catch {
    // Never block account deletion on this.
  }
}
