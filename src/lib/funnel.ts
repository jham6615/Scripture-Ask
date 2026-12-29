// Funnel measurement. Records a few first-run milestones as RevenueCat customer attributes, so each
// customer row in RevenueCat shows the Apple Ads campaign/keyword that brought them (set by the Apple
// Search Ads integration) next to whether they asked a question, saw the Premium screen, and bought.
// No extra SDK and no server: RevenueCat is already the purchase provider. iOS only (no web SDK).
//
// Attribute names (all string values; RevenueCat's customer list CSV export includes them):
//   fn_v          funnel build marker, bumped when the first-run flow changes, to split cohorts
//   fn_since      ISO time this measurement first ran on this install. About equal to RevenueCat's
//                 "first seen" = a new install; clearly later = an existing user who got it by update
//   fn_first_q    ISO time the first answer arrived
//   fn_q          answered questions from this install
//   fn_pw_first   ISO time the Premium screen was first shown
//   fn_pw         Premium screen views from this install
//   fn_pw_src     what opened the Premium screen most recently (ask, hint, upgrade_card, account, server,
//                 version, other)
//   fn_pw_offer   what the Premium screen offered most recently: trial, regular, unclear, or
//                 failed:<code> when the plans couldn't be loaded (see paywall.tsx)
//   fn_consent_shown  ISO time the AI-permission sheet was first shown
//   fn_consent    "agreed", "declined" or "dismissed" (closed without answering), with fn_consent_at
//   fn_signin_pw  ISO time sign-in was started from the Premium screen
//
// Counts live in AsyncStorage so they survive relaunches; RevenueCat batches attribute syncs itself.
// They are per install: after sign-in, resyncFunnel() re-sends them to the account's customer (RevenueCat
// doesn't merge an anonymous customer into an account that already has one), so the last install wins.

import AsyncStorage from '@react-native-async-storage/async-storage';
import Purchases from 'react-native-purchases';

import { purchasesReady } from '@/lib/revenuecat';

/** Bump when the first-run flow changes so before/after cohorts can be told apart. */
export const FUNNEL_VERSION = 'f2';

const STORAGE_KEY = 'bf:funnel';

type Counters = {
  q: number;
  pw: number;
  firstQ?: string;
  pwFirst?: string;
  pwOffer?: string;
  since?: string;
  consentShown?: string;
  consent?: string;
  consentAt?: string;
};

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
          pwOffer: s.pwOffer,
          since: s.since,
          consentShown: s.consentShown,
          consent: s.consent,
          consentAt: s.consentAt,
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

export type PaywallSource = 'ask' | 'hint' | 'upgrade_card' | 'account' | 'server' | 'version' | 'other';

/** Once per launch, after RevenueCat is configured: stamp the funnel build marker (and, once, fn_since). */
export function trackLaunch(): void {
  void load().then(() => {
    const attrs: Record<string, string> = { fn_v: FUNNEL_VERSION };
    if (!counters.since) {
      counters.since = now();
      save();
    }
    attrs.fn_since = counters.since;
    setAttributes(attrs);
  });
}

/** An answer to a question arrived (free or paid). Failed or refused tries don't count. */
export function trackQuestionAnswered(): void {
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

/** Which offer the Premium screen showed, once its plans have loaded. */
export function trackPaywallOffer(offer: 'trial' | 'regular' | 'unclear' | `failed:${string}`): void {
  void load().then(() => {
    counters.pwOffer = offer;
    save();
    setAttributes({ fn_pw_offer: offer });
  });
}

/** The AI-permission sheet was shown (first time is kept). */
export function trackConsentShown(): void {
  void load().then(() => {
    if (counters.consentShown) return;
    counters.consentShown = now();
    save();
    setAttributes({ fn_consent_shown: counters.consentShown });
  });
}

/** The AI-permission sheet was answered, or closed without an answer ('dismissed'). */
export function trackConsent(answer: 'agreed' | 'declined' | 'dismissed'): void {
  const at = now();
  setAttributes({ fn_consent: answer, fn_consent_at: at });
  void load().then(() => {
    counters.consent = answer;
    counters.consentAt = at;
    save();
  });
}

/** After sign-in: send this install's milestones to the account's RevenueCat customer. */
export function resyncFunnel(): void {
  void load().then(() => {
    const c = counters;
    const attrs: Record<string, string> = { fn_v: FUNNEL_VERSION, fn_q: String(c.q), fn_pw: String(c.pw) };
    if (c.since) attrs.fn_since = c.since;
    if (c.firstQ) attrs.fn_first_q = c.firstQ;
    if (c.pwFirst) attrs.fn_pw_first = c.pwFirst;
    if (c.pwOffer) attrs.fn_pw_offer = c.pwOffer;
    if (c.consentShown) attrs.fn_consent_shown = c.consentShown;
    if (c.consent) attrs.fn_consent = c.consent;
    if (c.consentAt) attrs.fn_consent_at = c.consentAt;
    setAttributes(attrs);
  });
}

/** Sign-in was started from the Premium screen. */
export function trackSignInFromPaywall(): void {
  setAttributes({ fn_signin_pw: now() });
}

const FUNNEL_KEYS = [
  'fn_v',
  'fn_since',
  'fn_first_q',
  'fn_q',
  'fn_pw_first',
  'fn_pw',
  'fn_pw_src',
  'fn_pw_offer',
  'fn_consent_shown',
  'fn_consent',
  'fn_consent_at',
  'fn_signin_pw',
];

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
    // An empty string deletes an attribute (the iOS bridge drops null values, so null would delete nothing).
    const cleared: Record<string, string> = {};
    for (const k of FUNNEL_KEYS) cleared[k] = '';
    await Purchases.setAttributes(cleared);
    await Promise.race([
      Purchases.syncAttributesAndOfferingsIfNeeded(),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
  } catch {
    // Never block account deletion on this.
  }
}
