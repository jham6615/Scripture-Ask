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
 * One-time permission before the first question goes to the AI provider. App Review Guideline
 * 5.1.2(i) (Nov 2025) requires saying what is shared with a third-party AI, naming it, and getting
 * explicit permission first. Shown by useSendQuestion; on "Agree & ask" the held question is sent
 * (useAskFlow), on "Not now" it is dropped and nothing is sent.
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
        <Text style={[styles.title, { color: theme.text, fontFamily: Fonts.serif }]}>Before you ask</Text>
        <Text style={[styles.body, { color: theme.text }]}>
          Easy Bible’s answers are written by OpenAI. When you ask, your question, the earlier messages in that
          chat, the passage you’re reading and your device’s language are sent to OpenAI to write the answer.
        </Text>
        <Text style={[styles.body, { color: theme.textSecondary }]}>
          To suggest questions, the app also sends OpenAI the chapter or verses you’re reading and your device’s
          language. Your name and email are never sent, and OpenAI doesn’t use this to train its models. You can
          turn this off anytime with “Turn off AI answers” in the More options (⋯) menu.
        </Text>
        <Pressable onPress={openPrivacy} hitSlop={8} accessibilityRole="link">
          <Text style={[styles.link, { color: theme.textSecondary }]}>Privacy policy</Text>
        </Pressable>
      </ScrollView>

      <Pressable
        onPress={agree}
        accessibilityRole="button"
        style={[styles.primary, { backgroundColor: theme.text }]}
      >
        <Text style={[styles.primaryText, { color: theme.background }]} maxFontSizeMultiplier={BUTTON_MAX_SCALE}>
          Agree & ask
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
  link: { fontSize: 14, textDecorationLine: 'underline' },
  primary: { minHeight: 50, borderRadius: 25, alignItems: 'center', justifyContent: 'center', marginTop: Spacing.two },
  primaryText: { fontSize: 17, fontWeight: '700' },
  secondary: { alignItems: 'center', paddingVertical: Spacing.two },
  secondaryText: { fontSize: 15, fontWeight: '600' },
});
