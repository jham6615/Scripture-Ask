import { Stack } from 'expo-router';
import { useEffect } from 'react';
import { Platform } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AnimatedSplashOverlay } from '@/components/animated-icon';
import { Colors } from '@/constants/theme';
import { AuthProvider } from '@/features/auth/auth-context';
import { useOAuthCallback } from '@/features/auth/use-oauth-callback';
import { useCheckoutReturn } from '@/features/billing/use-checkout-return';
import { useNotifications } from '@/features/notifications/use-notifications';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { trackLaunch } from '@/lib/funnel';
import { configureRevenueCat } from '@/lib/revenuecat';
import { useAskStore } from '@/store/ask-store';
import { useReaderStore } from '@/store/reader-store';
import { useSettingsStore } from '@/store/settings-store';
import { useSubscriptionStore } from '@/store/subscription-store';

export default function RootLayout() {
  const colorScheme = useColorScheme();
  const background = Colors[colorScheme === 'dark' ? 'dark' : 'light'].background;
  const hydrateSubscription = useSubscriptionStore((s) => s.hydrate);
  const hydrateSettings = useSettingsStore((s) => s.hydrate);

  // Restore display settings (theme override + reader font size) before anything else paints.
  useEffect(() => {
    hydrateSettings();
  }, [hydrateSettings]);

  // Reopen the chapter the reader was last on.
  useEffect(() => {
    useReaderStore.getState().hydrate();
  }, []);

  // Initialize in-app purchases once at startup (no-op on web / unsupported platforms).
  useEffect(() => {
    configureRevenueCat();
    trackLaunch();
  }, []);

  // Whether the reader already gave permission to send questions to the AI provider.
  useEffect(() => {
    useAskStore.getState().hydrateConsent();
  }, []);

  // Restore premium status + today's usage on launch (used by both layouts).
  useEffect(() => {
    hydrateSubscription();
  }, [hydrateSubscription]);

  // Web: finish Google / email-confirmation sign-in by exchanging the ?code= for a session.
  useOAuthCallback();

  // Web: handle the return from Stripe Checkout (refresh entitlement on ?checkout=success).
  useCheckoutReturn();

  // iPhone: announcements the reader asked for, and what a tapped one opens.
  useNotifications();

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <AuthProvider>
          <AnimatedSplashOverlay />
          <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: background } }}>
            <Stack.Screen name="index" />
            <Stack.Screen name="auth" options={{ presentation: 'modal' }} />
            <Stack.Screen name="paywall" options={{ presentation: 'modal' }} />
            <Stack.Screen name="bible-copyright" options={{ presentation: 'modal' }} />
            <Stack.Screen name="search" options={{ presentation: 'modal' }} />
            <Stack.Screen name="whats-new" options={{ presentation: 'modal' }} />
            <Stack.Screen
              name="ai-consent"
              // Not a fit-to-contents form sheet on iOS: react-native-screens 4.16 doesn't draw a ScrollView's
              // contents inside one, so the explanation came out blank (1.2.1). A page sheet scrolls normally.
              options={
                Platform.OS === 'web'
                  ? { presentation: 'formSheet', sheetAllowedDetents: 'fitToContents', sheetGrabberVisible: true }
                  : { presentation: 'modal' }
              }
            />
          </Stack>
        </AuthProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
