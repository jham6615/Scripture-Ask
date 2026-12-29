import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback } from 'react';

import { useNoWindowOpen } from '@/hooks/use-no-window-open';
import { useAskStore } from '@/store/ask-store';

/** Lets the splash animation finish first (components/animated-icon.tsx). */
const AFTER_SPLASH_MS = 1000;

/**
 * Opens the AI-permission sheet by itself the first time the reader is on screen, so it doesn't come up in the
 * middle of asking a question. Once only: after "Not now" it returns when they ask something (useSendQuestion).
 */
export function useAiIntro() {
  const router = useRouter();
  const noWindowOpen = useNoWindowOpen();
  const due = useAskStore((s) => s.consentLoaded && !s.aiConsent && !s.introSeen) && noWindowOpen;

  // On focus, so it waits while another screen (search, sign-in) is open.
  useFocusEffect(
    useCallback(() => {
      if (!due) return;
      const timer = setTimeout(() => router.push('/ai-consent'), AFTER_SPLASH_MS);
      return () => clearTimeout(timer);
    }, [due, router]),
  );
}
