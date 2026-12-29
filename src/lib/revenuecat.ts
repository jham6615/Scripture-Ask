// RevenueCat (in-app purchases) seam. Everything that talks to `react-native-purchases` lives here so
// the rest of the app deals in plain promises and a boolean entitlement. RevenueCat is the "store"
// premium source on native (iOS/Android); the subscription store OR's it with the Supabase
// `entitlements` source (web Stripe / cross-platform) and the dev override. See subscription-store.ts.
//
// The key below is the PUBLIC SDK key for the App Store app — it is meant to ship in the binary
// (like the Supabase publishable key). The secret API key is never in the app.

import { Platform } from 'react-native';
import Purchases, {
  LOG_LEVEL,
  type CustomerInfo,
  type PurchasesOffering,
  type PurchasesPackage,
} from 'react-native-purchases';

import { useSubscriptionStore } from '@/store/subscription-store';

const RC_IOS_API_KEY = 'appl_kkqIOFnMolIKqLQYUXzlZDpHZKU';
// const RC_ANDROID_API_KEY = 'goog_...'; // add the Google key here when we ship Android

/** Entitlement identifier configured in RevenueCat that unlocks premium. */
export const PREMIUM_ENTITLEMENT = 'premium';

/** Platform gate (no web SDK). Real native availability is confirmed at configure() time. */
export const purchasesSupported = Platform.OS === 'ios' || Platform.OS === 'android';

type PurchaseError = { userCancelled?: boolean | null; message?: string; code?: string };

let configured = false;
let nativeReady = false;

function apiKey(): string | null {
  if (Platform.OS === 'ios') return RC_IOS_API_KEY;
  // if (Platform.OS === 'android') return RC_ANDROID_API_KEY;
  return null;
}

/** Give up on a RevenueCat call that should be quick, so a screen never waits on it for long. */
function withTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([work.catch(() => fallback), new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);
}

const syncStore = (info: CustomerInfo | null | undefined) =>
  useSubscriptionStore.getState().setStorePremium(hasPremium(info));

/** True when the premium entitlement is active in this customer info. */
export function hasPremium(info: CustomerInfo | null | undefined): boolean {
  return !!info?.entitlements.active[PREMIUM_ENTITLEMENT];
}

/** True once the SDK is configured AND the native module is actually present in this binary. */
export function purchasesReady(): boolean {
  return nativeReady;
}

/**
 * Configure the SDK once at startup. Safe everywhere: no-op on web/unsupported, and if the native
 * module is missing (old dev client, Expo Go) it degrades to the free tier instead of crashing.
 */
export function configureRevenueCat(): void {
  if (configured || !purchasesSupported) return;
  const key = apiKey();
  if (!key) return;
  configured = true; // mark attempted so we don't retry on every render

  try {
    if (__DEV__) Purchases.setLogLevel(LOG_LEVEL.WARN);
    Purchases.configure({ apiKey: key });
    // Apple Ads attribution: hand RevenueCat the AdServices token so a subscription can be traced back
    // to the Apple Ads campaign and keyword that brought the install (shown in RevenueCat once the
    // Apple Search Ads integration is turned on there). Uses Apple's AdServices framework, so no
    // tracking (ATT) prompt is needed. iOS only.
    if (Platform.OS === 'ios') {
      Purchases.enableAdServicesAttributionTokenCollection().catch(() => {});
    }
    // Keep the local cache in lockstep with RevenueCat (renewals, expirations, restores, other devices).
    Purchases.addCustomerInfoUpdateListener(syncStore);
    // Pull once now in case no event fires (e.g. unchanged status on a cold start).
    Purchases.getCustomerInfo().then(syncStore).catch(() => {});
    nativeReady = true;
  } catch (e) {
    // RNPurchases native module unavailable. Degrade gracefully so the app still runs.
    nativeReady = false;
    if (__DEV__) console.warn('[revenuecat] native module unavailable — purchases disabled for this build.', e);
  }
}

/**
 * Tie purchases to the signed-in user so they follow the account across devices/reinstalls.
 * Resolves true when RevenueCat is now on that user (or signed out, for null). Callers that are about to
 * buy or restore must check it: a purchase made while RevenueCat is still anonymous can't be matched to
 * the account by the server.
 */
export async function identifyUser(userId: string | null): Promise<boolean> {
  configureRevenueCat(); // defensive: ensure configured regardless of effect ordering
  if (!nativeReady) return false;
  try {
    if (userId) {
      syncStore((await Purchases.logIn(userId)).customerInfo);
      return (await Purchases.getAppUserID()) === userId;
    }
    if (!(await Purchases.isAnonymous())) {
      // Only log out a previously-identified user — logging out an already-anonymous user logs a noisy error.
      syncStore(await Purchases.logOut());
    }
    return true;
  } catch {
    return false; // non-fatal for the app; the caller decides whether to go on
  }
}

/** Waits before the second and third try. The App Store often answers right after a first miss. */
const OFFERING_RETRY_MS = [1000, 3000];
const OFFERING_TIMEOUT_MS = 5000;

/**
 * The offering marked "current" in RevenueCat (our `default` offering). When it can't be loaded after a few
 * tries, `problem` says why: RevenueCat's error code ("23" = the App Store returned no products, "2" = App
 * Store trouble, "10" or "35" = no connection), "timeout", or "none" (no current offering).
 */
export async function getCurrentOffering(): Promise<{ offering: PurchasesOffering | null; problem?: string }> {
  if (!nativeReady) return { offering: null, problem: 'none' };
  const load = async (): Promise<{ offering: PurchasesOffering | null; problem?: string }> => {
    try {
      const { current } = await Purchases.getOfferings();
      return current?.availablePackages.length ? { offering: current } : { offering: null, problem: 'none' };
    } catch (e) {
      return { offering: null, problem: (e as PurchaseError)?.code ?? 'unknown' };
    }
  };
  let result = await withTimeout(load(), OFFERING_TIMEOUT_MS, { offering: null, problem: 'timeout' });
  for (const wait of OFFERING_RETRY_MS) {
    if (result.offering) break;
    await new Promise((r) => setTimeout(r, wait));
    result = await withTimeout(load(), OFFERING_TIMEOUT_MS, { offering: null, problem: 'timeout' });
  }
  return result;
}

/**
 * Whether the Apple account on this phone can still get a product's introductory offer. Apple allows one
 * per subscription group. 'unknown' covers everything that isn't a clear yes or no: the App Store didn't
 * answer, or the product had no offer when it was loaded (the SDK keeps products for the life of the app,
 * so an offer that started since then wouldn't show). Works signed out: it's about the Apple account.
 */
export type OfferEligibility = 'eligible' | 'ineligible' | 'unknown';

export async function getOfferEligibility(productIds: string[]): Promise<Record<string, OfferEligibility>> {
  const unknown = Object.fromEntries(productIds.map((id) => [id, 'unknown' as OfferEligibility]));
  if (!nativeReady || productIds.length === 0) return unknown;
  const { INTRO_ELIGIBILITY_STATUS_ELIGIBLE, INTRO_ELIGIBILITY_STATUS_INELIGIBLE } = Purchases.INTRO_ELIGIBILITY_STATUS;
  const check = async () => {
    const result = await Purchases.checkTrialOrIntroductoryPriceEligibility(productIds);
    return Object.fromEntries(
      productIds.map((id): [string, OfferEligibility] => {
        const status = result[id]?.status;
        if (status === INTRO_ELIGIBILITY_STATUS_ELIGIBLE) return [id, 'eligible'];
        return [id, status === INTRO_ELIGIBILITY_STATUS_INELIGIBLE ? 'ineligible' : 'unknown'];
      }),
    );
  };
  return withTimeout(check(), 3000, unknown);
}

/** The store subscription behind Premium, for the account screen and the message after enrolling. */
export type StoreSubscription = {
  trial: boolean;
  /** Canceled by the reader: access lasts until `endsAt` and Apple won't charge again. */
  canceled: boolean;
  /** Apple couldn't take the payment and may try again. */
  paymentProblem: boolean;
  endsAt: Date | null;
};

function storeSubscription(info: CustomerInfo | null | undefined): StoreSubscription | null {
  const e = info?.entitlements.active[PREMIUM_ENTITLEMENT];
  // Only App Store subscriptions can be managed on the phone (not promotional grants).
  if (!e || (e.store !== 'APP_STORE' && e.store !== 'MAC_APP_STORE')) return null;
  return {
    trial: e.periodType === 'TRIAL',
    // Not `willRenew`: that is also false while a failed payment is being retried.
    canceled: e.unsubscribeDetectedAtMillis !== null && e.unsubscribeDetectedAtMillis !== undefined,
    paymentProblem: !!e.billingIssueDetectedAtMillis,
    endsAt: e.expirationDateMillis ? new Date(e.expirationDateMillis) : null,
  };
}

/**
 * The active App Store subscription, null when there is none, or undefined when that couldn't be read.
 * `fresh` asks RevenueCat's server instead of its cache.
 */
export async function getStoreSubscription(fresh = false): Promise<StoreSubscription | null | undefined> {
  if (!nativeReady) return null;
  const read = async () => {
    if (fresh) await Purchases.invalidateCustomerInfoCache();
    return storeSubscription(await Purchases.getCustomerInfo());
  };
  return withTimeout<StoreSubscription | null | undefined>(read(), 5000, undefined);
}

/** Called whenever RevenueCat has newer subscription details. Returns a function that stops it. */
export function onStoreSubscription(listener: (sub: StoreSubscription | null) => void): () => void {
  if (!nativeReady) return () => {};
  const handle = (info: CustomerInfo) => listener(storeSubscription(info));
  Purchases.addCustomerInfoUpdateListener(handle);
  return () => void Purchases.removeCustomerInfoUpdateListener(handle);
}

/**
 * Open Apple's sheet to change or cancel the subscription. Resolves false when it couldn't be shown, and
 * true as soon as it opens (the SDK doesn't say when it closes).
 */
export async function manageSubscription(): Promise<boolean> {
  if (!nativeReady) return false;
  try {
    await Purchases.showManageSubscriptions();
    return true;
  } catch {
    return false;
  }
}

let refreshing: Promise<boolean> | null = null;

/**
 * Ask the store (not its cache) and our server again whether Premium is active, and say what the app now
 * believes. Used when the server refuses something the app thought was paid for. Callers share one check.
 */
export function refreshPremium(): Promise<boolean> {
  refreshing ??= (async () => {
    const store = async () => {
      if (!nativeReady) return;
      await Purchases.invalidateCustomerInfoCache();
      syncStore(await Purchases.getCustomerInfo());
    };
    await Promise.all([
      withTimeout(store(), 5000, undefined),
      withTimeout(useSubscriptionStore.getState().refreshServerEntitlement(), 5000, undefined),
    ]);
    return useSubscriptionStore.getState().isPremium;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

export type PurchaseOutcome =
  | { status: 'success'; premium: boolean; subscription: StoreSubscription | null }
  | { status: 'cancelled' }
  | { status: 'error'; message: string };

/** Run the store purchase flow for a package and reflect the result in the store. */
export async function purchasePackage(pkg: PurchasesPackage): Promise<PurchaseOutcome> {
  if (!nativeReady) return { status: 'error', message: 'In-app purchases aren’t available in this build.' };
  try {
    const { customerInfo } = await Purchases.purchasePackage(pkg);
    syncStore(customerInfo);
    return { status: 'success', premium: hasPremium(customerInfo), subscription: storeSubscription(customerInfo) };
  } catch (e) {
    const err = e as PurchaseError;
    if (err?.userCancelled) return { status: 'cancelled' };
    return { status: 'error', message: err?.message ?? 'Purchase failed. Please try again.' };
  }
}

/** Restore prior purchases (App Store requirement) and reflect the result in the store. */
export async function restorePurchases(): Promise<{ premium: boolean; message?: string }> {
  if (!nativeReady) return { premium: false, message: 'In-app purchases aren’t available in this build.' };
  try {
    const info = await Purchases.restorePurchases();
    syncStore(info);
    return { premium: hasPremium(info) };
  } catch (e) {
    const err = e as PurchaseError;
    return { premium: false, message: err?.message ?? 'Restore failed. Please try again.' };
  }
}
