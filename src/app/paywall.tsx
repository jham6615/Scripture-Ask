import { useLocalSearchParams, useRouter } from 'expo-router';
import { openBrowserAsync, WebBrowserPresentationStyle } from 'expo-web-browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import type { PurchasesOffering, PurchasesPackage } from 'react-native-purchases';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { EULA_URL, PRIVACY_POLICY_URL, SUBSCRIPTION_LENGTHS, SUBSCRIPTION_TITLE } from '@/constants/legal';
import { Fonts, Spacing } from '@/constants/theme';
import { useAuth } from '@/features/auth/auth-context';
import { useTheme } from '@/hooks/use-theme';
import { fetchLicensedVersions } from '@/lib/bible/licensed';
import { startWebCheckout } from '@/lib/billing';
import { type PaywallSource, trackPaywallOffer, trackPaywallView, trackSignInFromPaywall } from '@/lib/funnel';
import {
  getCurrentOffering,
  getOfferEligibility,
  identifyUser,
  type OfferEligibility,
  purchasePackage,
  purchasesReady,
  restorePurchases,
} from '@/lib/revenuecat';
import { cancelBy, type FreeTrial, freeTrialFrom, longDate, trialEnd } from '@/lib/trial';
import { useAskStore } from '@/store/ask-store';
import { useSubscriptionStore } from '@/store/subscription-store';

type PlanId = 'annual' | 'monthly';

/** One plan as the paywall shows it, whether it came from the App Store (RevenueCat) or Stripe (web). */
type PlanView = {
  id: PlanId;
  label: string;
  /** The amount billed each period, e.g. "$39.99". Always the most prominent price (Apple 3.1.2). */
  price: string;
  period: 'year' | 'month';
  /** Monthly equivalent of the annual price, shown as secondary text. */
  perMonth?: string;
  savePercent?: number;
  /** Set only when Apple says this buyer gets the free trial. */
  trial?: FreeTrial;
  /**
   * True when Apple says this buyer gets no introductory offer, so payment is taken at purchase. False
   * when that isn't known; the text then points to Apple's own sheet instead of promising either way.
   */
  paysNow: boolean;
  /** Native only: the RevenueCat package to buy. */
  pkg?: PurchasesPackage;
};

/**
 * Web (Stripe) prices shown on the paywall. Keep in sync with the Stripe Prices behind
 * STRIPE_PRICE_ID_ANNUAL / STRIPE_PRICE_ID in create-checkout. There is no free trial on the web: the
 * first payment is taken at checkout. (In the App Store, new subscribers may get one; see nativePlans.)
 * Native prices are never hard-coded: they come from the App Store through RevenueCat.
 */
const WEB_PLANS: PlanView[] = [
  { id: 'annual', label: 'Yearly', price: '$39.99', period: 'year', perMonth: '$3.33', savePercent: 67, paysNow: true },
  { id: 'monthly', label: 'Monthly', price: '$9.99', period: 'month', paysNow: true },
];

// Never promise "unlimited" or "no limits": the server has a fair-use limit (functions/ai), which FAIR_USE states.
// Reading is free for everyone, so the benefits are about the AI, plus the copyrighted versions when the
// server offers any (see lib/bible/licensed.ts).
const BENEFITS = [
  'Keep asking, about any passage',
  'Answers with sources and follow-up questions',
  'Ask in your own language',
  'Support the mission',
];

const FAIR_USE = 'For personal study. A fair-use limit applies.';

const PAYWALL_SOURCES: PaywallSource[] = ['ask', 'hint', 'upgrade_card', 'account', 'server', 'version'];

/** How long to let the sign-in sheet close before opening the App Store sheet. */
const AFTER_SIGN_IN_DELAY_MS = 400;

const openLegal = (href: string) =>
  void openBrowserAsync(href, { presentationStyle: WebBrowserPresentationStyle.AUTOMATIC });

/**
 * Build the plan list from the current RevenueCat offering: annual first, then monthly.
 *
 * A free trial is an introductory offer set up in App Store Connect. Apple gives it to every eligible
 * buyer by itself, so this screen only has to describe it truthfully: the trial is mentioned only when the
 * product has a free offer AND Apple says this buyer can have it.
 *
 * Off switch: `hide_trial: true` in the offering's metadata (RevenueCat dashboard) drops all trial wording.
 * Set it, give phones a day to pick it up, then delete the offer in App Store Connect.
 */
async function nativePlans(offering: PurchasesOffering | null): Promise<PlanView[]> {
  if (!offering) return [];
  const annual = offering.annual;
  const monthly = offering.monthly ?? (annual ? null : (offering.availablePackages[0] ?? null));
  const hidden = offering.metadata?.hide_trial === true;
  const packages = [annual, monthly].filter((p): p is PurchasesPackage => !!p);
  const eligibility = await getOfferEligibility(packages.map((p) => p.product.identifier));
  const terms = (p: PurchasesPackage): Pick<PlanView, 'trial' | 'paysNow'> => {
    const status: OfferEligibility = eligibility[p.product.identifier] ?? 'unknown';
    const trial = status === 'eligible' && !hidden ? freeTrialFrom(p.product.introPrice) : null;
    return { trial: trial ?? undefined, paysNow: status === 'ineligible' };
  };

  const plans: PlanView[] = [];
  if (annual) {
    const save =
      monthly && monthly.product.price > 0
        ? Math.round((1 - annual.product.price / (monthly.product.price * 12)) * 100)
        : 0;
    plans.push({
      id: 'annual',
      label: 'Yearly',
      price: annual.product.priceString,
      period: 'year',
      perMonth: annual.product.pricePerMonthString ?? undefined,
      savePercent: save > 0 ? save : undefined,
      ...terms(annual),
      pkg: annual,
    });
  }
  if (monthly) {
    plans.push({
      id: 'monthly',
      label: 'Monthly',
      price: monthly.product.priceString,
      period: 'month',
      ...terms(monthly),
      pkg: monthly,
    });
  }
  return plans;
}

const RENEWAL_TERMS =
  'The subscription renews automatically unless canceled at least 24 hours before the end of the current period. Manage or cancel anytime in your App Store account settings.';

/**
 * The terms that matter most, right above the button: what is charged, when, and the last day to cancel.
 * The billed price comes first (Apple 3.1.2: never less prominent than the free period). "About", because
 * Apple may charge up to 24 hours before the trial ends.
 */
function trialTerms(plan: PlanView, trial: FreeTrial): string {
  const end = trialEnd(trial, new Date());
  return `${plan.price}/${plan.period} starting about ${longDate(end)}. Free until then: cancel by ${longDate(cancelBy(end))} and you pay nothing.`;
}

/**
 * Required by App Store Review Guideline 3.1.2(c) for auto-renewable subscriptions: the paywall
 * must state the subscription's title, length, price, trial, auto-renewal terms, and cancel path. Wording
 * follows Apple's recommended template — do not soften without revisiting that guideline.
 */
function appleDisclosure(plan: PlanView): string {
  const length = SUBSCRIPTION_LENGTHS[plan.id];
  if (plan.trial) {
    return `${SUBSCRIPTION_TITLE} is a ${length} auto-renewing subscription. It is free for ${plan.trial.label}, then ${plan.price}/${plan.period} is charged to your Apple ID. It renews automatically unless canceled at least 24 hours before the free period or the current period ends. Manage or cancel anytime in your App Store account settings. One free trial per Apple ID.`;
  }
  const payment = plan.paysNow
    ? 'Payment is charged to your Apple ID at purchase confirmation.'
    : 'Apple’s next screen shows what you pay today and when you will be charged. Nothing is charged until you confirm.';
  return `${SUBSCRIPTION_TITLE} is a ${length} auto-renewing subscription at ${plan.price}/${plan.period}. ${payment} ${RENEWAL_TERMS}`;
}

function webDisclosure(plan: PlanView): string {
  return `${SUBSCRIPTION_TITLE} is a ${SUBSCRIPTION_LENGTHS[plan.id]} auto-renewing subscription at ${plan.price}/${plan.period}, billed by Stripe when you subscribe. Cancel anytime from the Stripe billing portal linked in your receipt.`;
}

export default function PaywallScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();

  const { session } = useAuth();
  // Payment is only allowed when signed in, so every subscription is bound to a Supabase account from
  // the moment of purchase — that account is the source of truth and unlocks premium on every platform
  // (including the server-side AI check).
  const signedIn = !!session;
  /** Copyrighted versions Premium adds. The abbreviation comes first: more people know "NLT" than the full name. */
  const [licensed, setLicensed] = useState<{ abbr: string; label: string }[]>([]);
  useEffect(() => {
    fetchLicensedVersions().then((list) => {
      if (!mounted.current) return;
      setLicensed(list.map((v) => ({ abbr: v.code.toUpperCase(), label: `${v.code.toUpperCase()} (${v.name})` })));
    });
  }, []);
  const params = useLocalSearchParams<{ source?: string }>();
  // Someone who came for a Bible version (the version list, What's new) sees that version first.
  const forVersion = params.source === 'version' && licensed.length > 0;
  const versionBenefits = licensed.map((v) => `Read the ${v.label}`);
  const benefits = forVersion
    ? [...versionBenefits, ...BENEFITS]
    : [...BENEFITS.slice(0, -1), ...versionBenefits, ...BENEFITS.slice(-1)];

  // Funnel: count the view (once per open) with what opened it.
  useEffect(() => {
    const source = PAYWALL_SOURCES.find((s) => s === params.source) ?? 'other';
    trackPaywallView(source);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per open
  }, []);

  // While this screen is open, useAskFlow waits; once it closes after a purchase, the held question is
  // sent. Leaving without buying drops the held question (its text stays in the chat box).
  // `mounted` lets the async purchase / sign-in steps stop if the screen was closed meanwhile.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    useAskStore.getState().setPaywallOpen(true);
    return () => {
      mounted.current = false;
      const { pending, setPending, setPaywallOpen } = useAskStore.getState();
      if (pending?.blocker === 'paywall' && !useSubscriptionStore.getState().isPremium) setPending(null);
      setPaywallOpen(false);
    };
  }, []);

  const isWeb = Platform.OS === 'web';
  const ready = purchasesReady();
  const [loading, setLoading] = useState(!isWeb && ready);
  const [nativeList, setNativeList] = useState<PlanView[]>([]);
  const [selected, setSelected] = useState<PlanId>('annual');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  /** Why the plans couldn't be loaded; shown as a small code so support can tell what happened. */
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (isWeb || !ready) return;
    let active = true;
    setLoading(true);
    getCurrentOffering()
      .then(async ({ offering, problem: why }) => ({ list: await nativePlans(offering), why }))
      .then(({ list, why }) => {
        if (!active) return;
        setNativeList(list);
        setProblem(list.length > 0 ? null : (why ?? 'none'));
        if (list.length === 0) trackPaywallOffer(`failed:${why ?? 'none'}`);
        if (list.length > 0) {
          trackPaywallOffer(list.some((p) => p.trial) ? 'trial' : list.every((p) => p.paysNow) ? 'regular' : 'unclear');
        }
        // Annual is the default; fall back to whatever the offering has if annual isn't set up yet.
        if (list.length > 0 && !list.some((p) => p.id === 'annual')) setSelected(list[0].id);
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [isWeb, ready, loadAttempt]);

  const plans = isWeb ? WEB_PLANS : nativeList;
  const plan = plans.find((p) => p.id === selected) ?? plans[0];

  const trial = plan?.trial;
  const ctaLabel = trial
    ? signedIn
      ? `Start ${trial.label} free`
      : `Create account to start ${trial.label} free`
    : signedIn
      ? 'Subscribe'
      : 'Create account to subscribe';

  // Signed-out taps on Subscribe / Restore open sign-in first. Remember what they were doing so it
  // carries on by itself once they're signed in (no second tap on this screen).
  const afterSignIn = useRef<'subscribe' | 'restore' | null>(null);
  const goSignIn = (intent: 'subscribe' | 'restore') => {
    afterSignIn.current = intent;
    trackSignInFromPaywall();
    // Restoring means they already have an account (every purchase needs one): plain sign-in.
    if (intent === 'restore') router.push('/auth');
    else router.push({ pathname: '/auth', params: { reason: 'premium' } });
  };

  const NOT_IDENTIFIED = 'Couldn’t reach the App Store. Check your connection and try again.';

  // Web: hand off to Stripe Checkout (full-page redirect). On success Stripe returns the browser to
  // PUBLIC_SITE_URL/?checkout=success, where the app refreshes the entitlement and unlocks premium.
  const subscribeWeb = async () => {
    if (!signedIn) {
      goSignIn('subscribe'); // must be signed in to subscribe; carries on here after sign-in
      return;
    }
    if (!plan) return;
    setBusy(true);
    setMessage(null);
    const result = await startWebCheckout(plan.id);
    if (!result.ok) {
      setBusy(false);
      setMessage(result.message ?? 'Could not start checkout. Please try again.');
    }
    // On success the browser navigates away to Stripe, so we intentionally leave `busy` set.
  };

  const subscribe = async () => {
    if (!session) {
      goSignIn('subscribe'); // must be signed in to subscribe; carries on here after sign-in
      return;
    }
    if (!plan?.pkg) return;
    setBusy(true);
    setMessage(null);
    // Make sure RevenueCat knows the account before buying, so the purchase is tied to it (the server's
    // premium check finds subscriptions by account). A no-op when it already does. Never buy anonymously.
    const identified = await identifyUser(session.user.id);
    if (!mounted.current) return;
    if (!identified) {
      setBusy(false);
      setMessage(NOT_IDENTIFIED);
      return;
    }
    const result = await purchasePackage(plan.pkg);
    if (!mounted.current) return; // closed during the App Store sheet; RevenueCat still records the purchase
    setBusy(false);
    if (result.status === 'success') {
      router.back();
      const started = result.subscription;
      if (started?.trial && started.endsAt) {
        Alert.alert(
          'Your free trial has started',
          `You’ll be charged ${plan.price} about ${longDate(started.endsAt)} unless you cancel at least 24 hours before. You can cancel anytime from the ⋯ menu → Account → Manage subscription.`,
        );
      }
    } else if (result.status === 'error') {
      setMessage(result.message);
    }
    // 'cancelled' → silently stay on the paywall
  };

  const restore = async () => {
    // A restored subscription has to attach to an account too, or the server-side AI check can't see it.
    if (!session) {
      goSignIn('restore');
      return;
    }
    setBusy(true);
    setMessage(null);
    const identified = await identifyUser(session.user.id);
    if (!mounted.current) return;
    if (!identified) {
      setBusy(false);
      setMessage(NOT_IDENTIFIED);
      return;
    }
    const result = await restorePurchases();
    if (!mounted.current) return;
    setBusy(false);
    if (result.premium) router.back();
    else setMessage(result.message ?? 'No previous purchases found.');
  };

  // Back from sign-in: carry on with what they tapped. If the account already has Premium (signed in
  // on a second device, or paid on the web), just close.
  const subscribeRef = useRef(subscribe);
  subscribeRef.current = subscribe;
  const subscribeWebRef = useRef(subscribeWeb);
  subscribeWebRef.current = subscribeWeb;
  const restoreRef = useRef(restore);
  restoreRef.current = restore;
  const userId = session?.user.id;
  const continueAfterSignIn = useCallback(
    async (intent: 'subscribe' | 'restore', uid: string) => {
      // Busy (buttons off) from here until subscribe/restore take over, so nothing can be tapped twice.
      setBusy(true);
      setMessage(null);
      const [identified] = await Promise.all([
        identifyUser(uid),
        useSubscriptionStore.getState().refreshServerEntitlement(),
      ]);
      if (!mounted.current) return; // closed while signing in: don't open the App Store sheet
      if (useSubscriptionStore.getState().isPremium) {
        router.back();
        return;
      }
      if (!isWeb && !identified) {
        setBusy(false);
        setMessage(NOT_IDENTIFIED);
        return;
      }
      await new Promise((r) => setTimeout(r, AFTER_SIGN_IN_DELAY_MS));
      if (!mounted.current) return;
      if (intent === 'restore') await restoreRef.current();
      else if (isWeb) await subscribeWebRef.current();
      else await subscribeRef.current();
    },
    [isWeb, router],
  );
  useEffect(() => {
    const intent = afterSignIn.current;
    if (!userId || !intent) return;
    afterSignIn.current = null;
    void continueAfterSignIn(intent, userId);
  }, [userId, continueAfterSignIn]);

  // When not signed in, the button is still tappable — it routes to sign-in (no package needed yet).
  const canBuy = !busy && (isWeb || !signedIn || !!plan?.pkg);

  return (
    <View
      style={[
        styles.container,
        // iOS page sheets start below the status bar.
        { backgroundColor: theme.background, paddingTop: Platform.OS === 'ios' ? Spacing.five : insets.top + Spacing.five },
      ]}
    >
      {/* Everything scrolls together, so on a small phone or with large text nothing is cut off. */}
      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        <View style={styles.content}>
        <Text style={[styles.kicker, { color: theme.textSecondary }]}>EASY BIBLE PREMIUM</Text>
        <Text style={[styles.title, { color: theme.text, fontFamily: Fonts.serif }]}>
          {forVersion ? `Read the ${licensed[0].abbr}.` : 'Go deeper into every passage.'}
        </Text>
        <Text style={[styles.subtitle, { color: theme.textSecondary }]}>
          {licensed.length > 0
            ? `Many Bible versions are always free. Premium adds the ${licensed.map((v) => v.label).join(', the ')} and the AI study partner, so you can keep going after your free question.`
            : 'Scripture is always free. Premium unlocks the AI study partner, so you can keep going after your free question.'}
        </Text>

        <View style={styles.benefits}>
          {benefits.map((b) => (
            <View key={b} style={styles.benefitRow}>
              <Text style={[styles.check, { color: theme.text }]}>✓</Text>
              <Text style={[styles.benefitText, { color: theme.text }]}>{b}</Text>
            </View>
          ))}
        </View>
        <Text style={[styles.fairUse, { color: theme.textSecondary }]}>{FAIR_USE}</Text>
        </View>

      <View style={[styles.footer, { paddingBottom: insets.bottom + Spacing.three }]}>
        {!isWeb && !ready ? (
          <Text style={[styles.note, { color: theme.textSecondary }]}>
            Premium subscriptions are available in the Easy Bible app on your phone.
          </Text>
        ) : loading ? (
          <ActivityIndicator color={theme.text} style={{ paddingVertical: Spacing.three }} />
        ) : !plan ? (
          <>
            <Text style={[styles.note, { color: theme.textSecondary }]}>
              The App Store didn’t send the plans and prices. Please try again in a moment.{problem ? ` (${problem})` : ''}
            </Text>
            {!isWeb ? (
              <Pressable
                onPress={() => setLoadAttempt((n) => n + 1)}
                accessibilityRole="button"
                style={[styles.primary, { backgroundColor: theme.text }]}
              >
                <Text style={[styles.primaryText, { color: theme.background }]}>Try again</Text>
              </Pressable>
            ) : null}
          </>
        ) : (
          <>
            <View style={styles.plans} accessibilityRole="radiogroup">
              {plans.map((p) => (
                <PlanOption
                  key={p.id}
                  plan={p}
                  selected={p.id === plan.id}
                  onPress={() => setSelected(p.id)}
                  theme={theme}
                />
              ))}
            </View>

            {trial ? <Text style={[styles.terms, { color: theme.text }]}>{trialTerms(plan, trial)}</Text> : null}

            <Pressable
              onPress={isWeb ? subscribeWeb : subscribe}
              disabled={!canBuy}
              style={[styles.primary, { backgroundColor: theme.text, opacity: canBuy ? 1 : 0.4 }]}
            >
              {busy ? (
                <ActivityIndicator color={theme.background} />
              ) : (
                <Text style={[styles.primaryText, { color: theme.background }]}>{ctaLabel}</Text>
              )}
            </Pressable>

            {message ? <Text style={[styles.note, { color: theme.textSecondary }]}>{message}</Text> : null}

            {!signedIn ? (
              <Text style={[styles.note, { color: theme.textSecondary }]}>
                {isWeb
                  ? 'Sign in so your Premium works across iPhone, web, and desktop.'
                  : 'Premium belongs to your Easy Bible account and works on iPhone, web and desktop. Creating one is free and takes one tap with Apple.'}
              </Text>
            ) : null}

            <Text style={[styles.disclosure, { color: theme.textSecondary }]}>
              {isWeb ? webDisclosure(plan) : appleDisclosure(plan)}
            </Text>

            {!isWeb ? (
              <Pressable onPress={restore} disabled={busy} style={styles.linkBtn}>
                <Text style={[styles.link, { color: theme.textSecondary }]}>Restore purchases</Text>
              </Pressable>
            ) : null}
          </>
        )}

        <LegalLinks theme={theme} />

        <Pressable onPress={() => router.back()} disabled={busy} style={styles.linkBtn}>
          <Text style={[styles.link, { color: theme.textSecondary }]}>Not now</Text>
        </Pressable>
      </View>
      </ScrollView>
    </View>
  );
}

type ThemeShape = ReturnType<typeof useTheme>;

/** A selectable plan row. The billed price is the most prominent number; the monthly equivalent is secondary. */
function PlanOption({
  plan,
  selected,
  onPress,
  theme,
}: {
  plan: PlanView;
  selected: boolean;
  onPress: () => void;
  theme: ThemeShape;
}) {
  const billed = plan.period === 'year' ? 'billed yearly' : 'billed monthly';
  // Large text leaves no room beside the price: put it underneath.
  const stacked = useWindowDimensions().fontScale > 1.3;
  const detail = [
    plan.perMonth ? `${plan.perMonth}/mo` : null,
    plan.trial ? `${plan.trial.label} free, then ${billed}` : billed,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      accessibilityLabel={`${plan.label}, ${plan.price} per ${plan.period}${plan.trial ? `, ${plan.trial.label} free first` : ''}`}
      style={[
        styles.plan,
        stacked && styles.planStacked,
        {
          borderColor: selected ? theme.text : theme.backgroundSelected,
          backgroundColor: selected ? theme.backgroundElement : 'transparent',
        },
      ]}
    >
      <View style={stacked ? styles.planTextStacked : styles.planText}>
        <View style={styles.planTitleRow}>
          <Text style={[styles.planLabel, { color: theme.text }]}>{plan.label}</Text>
          {plan.savePercent ? (
            <View style={[styles.badge, { backgroundColor: theme.text }]}>
              <Text style={[styles.badgeText, { color: theme.background }]}>SAVE {plan.savePercent}%</Text>
            </View>
          ) : null}
        </View>
        <Text style={[styles.planDetail, { color: theme.textSecondary }]}>{detail}</Text>
      </View>
      <Text style={[styles.planPrice, { color: theme.text }]}>
        {plan.price}
        <Text style={[styles.per, { color: theme.textSecondary }]}> / {plan.period}</Text>
      </Text>
    </Pressable>
  );
}

/** Required by Apple 3.1.2(c): functional links to Privacy Policy and Terms of Use on the paywall. */
function LegalLinks({ theme }: { theme: ThemeShape }) {
  return (
    <View style={styles.legalRow}>
      <Pressable
        onPress={() => openLegal(PRIVACY_POLICY_URL)}
        hitSlop={8}
        accessibilityRole="link"
        accessibilityLabel="Privacy Policy"
      >
        <Text style={[styles.legalLink, { color: theme.textSecondary }]}>Privacy Policy</Text>
      </Pressable>
      <Text style={[styles.legalSep, { color: theme.textSecondary }]}>·</Text>
      <Pressable
        onPress={() => openLegal(EULA_URL)}
        hitSlop={8}
        accessibilityRole="link"
        accessibilityLabel="Terms of Use"
      >
        <Text style={[styles.legalLink, { color: theme.textSecondary }]}>Terms of Use</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: Spacing.four },
  scroll: { flexGrow: 1, justifyContent: 'space-between' },
  content: { paddingBottom: Spacing.four, gap: Spacing.three },
  kicker: { fontSize: 12, fontWeight: '700', letterSpacing: 1 },
  title: { fontSize: 32, fontWeight: '700' },
  subtitle: { fontSize: 16, lineHeight: 22 },
  benefits: { gap: Spacing.three, marginTop: Spacing.two },
  benefitRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three },
  check: { fontSize: 18, fontWeight: '800' },
  fairUse: { fontSize: 13, lineHeight: 18 },
  benefitText: { flex: 1, fontSize: 17 },
  footer: { gap: Spacing.two },
  plans: { gap: Spacing.two },
  plan: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    borderWidth: 2,
    borderRadius: 14,
    paddingVertical: Spacing.two,
    paddingHorizontal: Spacing.three,
  },
  planStacked: { flexDirection: 'column', alignItems: 'flex-start' },
  planText: { flex: 1, gap: 2 },
  planTextStacked: { gap: 2 },
  planTitleRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: Spacing.two },
  planLabel: { fontSize: 16, fontWeight: '700' },
  planDetail: { fontSize: 13 },
  // Apple 3.1.2: the billed amount is the most prominent price, larger than any free-trial text.
  planPrice: { fontSize: 22, fontWeight: '700' },
  badge: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 },
  badgeText: { fontSize: 10, fontWeight: '800', letterSpacing: 0.4 },
  per: { fontSize: 13, fontWeight: '500' },
  primary: {
    borderRadius: 14,
    paddingVertical: Spacing.three,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 52,
  },
  primaryText: { fontSize: 17, fontWeight: '700', textAlign: 'center' },
  terms: { fontSize: 14, lineHeight: 19, textAlign: 'center', paddingHorizontal: Spacing.two },
  note: { fontSize: 12, textAlign: 'center', lineHeight: 16 },
  // Apple 3.1.2(c) disclosure: smaller than body text but explicitly readable, multi-line.
  disclosure: { fontSize: 11, textAlign: 'center', lineHeight: 15, paddingHorizontal: Spacing.two },
  linkBtn: { alignItems: 'center', paddingVertical: Spacing.two },
  link: { fontSize: 14 },
  legalRow: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: Spacing.two, paddingTop: Spacing.one },
  legalLink: { fontSize: 13, textDecorationLine: 'underline' },
  legalSep: { fontSize: 13 },
});
