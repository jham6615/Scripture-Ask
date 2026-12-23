import { useRouter } from 'expo-router';
import { openBrowserAsync, WebBrowserPresentationStyle } from 'expo-web-browser';
import { useEffect, useRef } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { PRIVACY_POLICY_URL } from '@/constants/legal';
import { Fonts, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { trackConsent, trackConsentShown } from '@/lib/funnel';
import { useAskStore } from '@/store/ask-store';

/**
 * One-time permission before anything goes to the AI provider. App Review Guideline 5.1.2(i) (Nov 2025)
 * requires disclosing that data is shared with a third-party AI and getting explicit permission first. The
 * owner chose this short wording; privacy.html lists exactly what is shared, so keep that list complete.
 * Opens by itself on the first launch (useAiIntro), and again from useSendQuestion for someone who hasn't
 * agreed: "Agree & continue" then sends the held question (useAskFlow), "Not now" drops it.
 */
export default function AiConsentScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const setAiConsent = useAskStore((s) => s.setAiConsent);
  const answered = useRef(false);

  // Closed without answering (swipe down): drop the held question, as with "Not now".
  useEffect(() => {
    trackConsentShown();
    useAskStore.getState().setIntroSeen();
    return () => {
      if (answered.current) return;
      trackConsent('dismissed');
      const { pending, setPending } = useAskStore.getState();
      if (pending?.blocker === 'consent') setPending(null);
    };
  }, []);

  // On web a reload can leave this page with nothing behind it.
  const close = () => (router.canGoBack() ? router.back() : router.replace('/'));

  const agree = () => {
    answered.current = true;
    trackConsent('agreed');
    setAiConsent(true); // useAskFlow sends the held question
    close();
  };

  const decline = () => {
    answered.current = true;
    trackConsent('declined');
    useAskStore.getState().setPending(null);
    close();
  };

  // Large text sizes: the explanation scrolls and the buttons stay on screen. On iOS this is a page
  // sheet, so the scroll area takes the free height; on web it is a fit-to-contents sheet, so it is capped.
  const { height } = useWindowDimensions();
  const scrollStyle = Platform.OS === 'web' ? { maxHeight: height * 0.55, flexGrow: 0 } : { flex: 1 };

  const openPrivacy = () =>
    void openBrowserAsync(PRIVACY_POLICY_URL, { presentationStyle: WebBrowserPresentationStyle.AUTOMATIC });

  return (
    <View
      style={[
        styles.container,
        Platform.OS !== 'web' && styles.fill,
        {
          backgroundColor: theme.background,
          paddingBottom: insets.bottom + Spacing.three,
          // iOS page sheets start below the status bar; web and Android are full-height, so add the inset.
          paddingTop: Platform.OS === 'ios' ? Spacing.five : insets.top + Spacing.five,
        },
      ]}
    >
      <ScrollView style={scrollStyle} contentContainerStyle={styles.scrollBody}>
        <Text style={[styles.title, { color: theme.text, fontFamily: Fonts.serif }]}>AI in Easy Bible</Text>
        <Text style={[styles.body, { color: theme.text }]}>
          Easy Bible uses AI, provided by OpenAI, to power its functional operations. You can turn it off anytime
          in the ⋯ menu.
        </Text>
        <Text style={[styles.body, { color: theme.textSecondary }]}>
          By continuing, you agree to share what’s needed for this with OpenAI. See our{' '}
          <Text onPress={openPrivacy} accessibilityRole="link" style={styles.link}>
            Privacy policy
          </Text>{' '}
          for details.
        </Text>
      </ScrollView>

      <Pressable
        onPress={agree}
        accessibilityRole="button"
        style={[styles.primary, { backgroundColor: theme.text }]}
      >
        <Text style={[styles.primaryText, { color: theme.background }]} maxFontSizeMultiplier={BUTTON_MAX_SCALE}>
          Agree & continue
        </Text>
      </Pressable>
      <Pressable onPress={decline} accessibilityRole="button" style={styles.secondary} hitSlop={8}>
        <Text style={[styles.secondaryText, { color: theme.textSecondary }]} maxFontSizeMultiplier={BUTTON_MAX_SCALE}>
          Not now
        </Text>
      </Pressable>
    </View>
  );
}

// The buttons grow with Dynamic Type, but not so much that they push off the sheet.
const BUTTON_MAX_SCALE = 1.4;

const styles = StyleSheet.create({
  container: { paddingHorizontal: Spacing.four, gap: Spacing.three },
  fill: { flex: 1 },
  scrollBody: { gap: Spacing.three },
  title: { fontSize: 24, fontWeight: '700' },
  body: { fontSize: 16, lineHeight: 23 },
  link: { textDecorationLine: 'underline' },
  primary: { minHeight: 50, borderRadius: 25, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.two },
  primaryText: { fontSize: 17, fontWeight: '700' },
  secondary: { alignItems: 'center', paddingVertical: Spacing.two },
  secondaryText: { fontSize: 15, fontWeight: '600' },
});
