import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Fonts, MaxContentWidth, Spacing } from '@/constants/theme';
import { NOTIFY_DETAIL, NOTIFY_TITLE, turnOnNotifications } from '@/features/notifications/toggle';
import { WHATS_NEW } from '@/features/whats-new/content';
import { markWhatsNewSeen, useWhatsNewStore } from '@/features/whats-new/use-whats-new';
import { useTheme } from '@/hooks/use-theme';
import { notificationsSupported, useNotifyStore } from '@/store/notify-store';
import { useSubscriptionStore } from '@/store/subscription-store';
import { useVersionStore } from '@/store/versions-store';

/**
 * "What's new": comes up once by itself after an update (useWhatsNew), and when an announcement about the
 * version is tapped. Also where notifications are offered. For someone who hasn't chosen yet the switch starts
 * on, and leaving the sheet asks iOS, so nothing is sent without Apple's own "Allow" (App Review 4.5.4).
 */
export default function WhatsNewScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const isPremium = useSubscriptionStore((s) => s.isPremium);
  const notifyOn = useNotifyStore((s) => s.on);
  const [asking, setAsking] = useState(false);
  /** The switch while nothing has been chosen yet; null once the choice is made (then the store has it). */
  const [firstChoice, setFirstChoice] = useState<boolean | null>(null);
  const pendingChoice = useRef<boolean | null>(null);
  useEffect(() => {
    pendingChoice.current = firstChoice;
  }, [firstChoice]);

  useEffect(() => {
    markWhatsNewSeen();
  }, []);
  // An announcement tapped while this is open has nothing more to show.
  const tapped = useWhatsNewStore((s) => s.tapped);
  useEffect(() => {
    if (tapped) useWhatsNewStore.setState({ tapped: false });
  }, [tapped]);

  useEffect(() => {
    let open = true;
    useNotifyStore
      .getState()
      .undecided()
      .then((undecided) => open && undecided && setFirstChoice(true))
      .catch(() => {});
    return () => {
      open = false;
    };
  }, []);

  /** Leaving the sheet makes the first choice: on = iOS asks now; off = remembered, and iOS never asks. */
  const settle = useCallback(async () => {
    const choice = pendingChoice.current;
    pendingChoice.current = null;
    if (choice === null) return;
    if (choice) await turnOnNotifications();
    else await useNotifyStore.getState().turnOff();
  }, []);
  // Swiped down instead of using a button.
  useEffect(() => () => void settle().catch(() => {}), [settle]);

  const leave = async (go: () => void) => {
    if (asking) return;
    setAsking(true);
    await settle().catch(() => {});
    go();
  };

  const close = () => (router.canGoBack() ? router.back() : router.replace('/'));

  const primary = () => {
    if (!isPremium) {
      router.replace({ pathname: '/paywall', params: { source: 'version' } });
      return;
    }
    useVersionStore.getState().setVersion(WHATS_NEW.version, WHATS_NEW.name);
    close();
  };

  const setNotify = async (value: boolean) => {
    if (firstChoice !== null) {
      setFirstChoice(value);
      return;
    }
    setAsking(true);
    try {
      if (value) await turnOnNotifications();
      else await useNotifyStore.getState().turnOff();
    } finally {
      setAsking(false);
    }
  };

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: theme.background,
          paddingBottom: insets.bottom + Spacing.three,
          // iOS page sheets start below the status bar.
          paddingTop: Platform.OS === 'ios' ? Spacing.five : insets.top + Spacing.five,
        },
      ]}
    >
      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollBody}>
        <View>
          <Text style={[styles.kicker, { color: theme.textSecondary }]}>{WHATS_NEW.kicker}</Text>
          <Text style={[styles.title, { color: theme.text, fontFamily: Fonts.serif }]}>{WHATS_NEW.title}</Text>
        </View>
        <Text style={[styles.body, { color: theme.text }]}>{isPremium ? WHATS_NEW.premiumBody : WHATS_NEW.body}</Text>
        <Text style={[styles.body, { color: theme.textSecondary }]}>{WHATS_NEW.also}</Text>
        {notificationsSupported ? (
          <View style={[styles.notify, { borderColor: theme.backgroundSelected }]}>
            <View style={styles.notifyText}>
              <Text style={[styles.notifyTitle, { color: theme.text }]}>{NOTIFY_TITLE}</Text>
              <Text style={[styles.notifyDetail, { color: theme.textSecondary }]}>{NOTIFY_DETAIL}</Text>
            </View>
            <Switch
              value={firstChoice ?? notifyOn}
              onValueChange={setNotify}
              disabled={asking}
              accessibilityLabel={NOTIFY_TITLE}
              accessibilityHint={NOTIFY_DETAIL}
            />
          </View>
        ) : null}
      </ScrollView>

      <Pressable onPress={() => leave(primary)} accessibilityRole="button" style={[styles.primary, { backgroundColor: theme.text }]}>
        <Text style={[styles.primaryText, { color: theme.background }]} maxFontSizeMultiplier={BUTTON_MAX_SCALE}>
          {isPremium ? 'Read the NLT' : 'See Premium'}
        </Text>
      </Pressable>
      <Pressable onPress={() => leave(close)} accessibilityRole="button" style={styles.secondary} hitSlop={8}>
        <Text style={[styles.secondaryText, { color: theme.textSecondary }]} maxFontSizeMultiplier={BUTTON_MAX_SCALE}>
          Close
        </Text>
      </Pressable>
    </View>
  );
}

// The buttons grow with Dynamic Type, but not so much that they push off the sheet.
const BUTTON_MAX_SCALE = 1.4;

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: Spacing.four, gap: Spacing.three },
  scroll: { flex: 1 },
  scrollBody: { gap: Spacing.three, width: '100%', maxWidth: MaxContentWidth, alignSelf: 'center' },
  kicker: { fontSize: 13, fontWeight: '700', letterSpacing: 1, marginBottom: Spacing.one },
  title: { fontSize: 24, fontWeight: '700' },
  body: { fontSize: 16, lineHeight: 23 },
  notify: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, borderWidth: 1, borderRadius: 14, padding: Spacing.three, marginTop: Spacing.two },
  notifyText: { flex: 1, gap: Spacing.one },
  notifyTitle: { fontSize: 16, fontWeight: '600' },
  notifyDetail: { fontSize: 13, lineHeight: 18 },
  primary: { minHeight: 50, borderRadius: 25, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.two },
  primaryText: { fontSize: 17, fontWeight: '700' },
  secondary: { alignItems: 'center', paddingVertical: Spacing.two },
  secondaryText: { fontSize: 15, fontWeight: '600' },
});
