import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { create } from 'zustand';

import { useNoWindowOpen } from '@/hooks/use-no-window-open';
import { fetchLicensedVersions } from '@/lib/bible/licensed';
import { useAskStore } from '@/store/ask-store';
import { WHATS_NEW } from './content';

const SEEN_KEY = 'bf:whatsNew';
/** Lets the splash animation, or the window that just closed, finish first (components/animated-icon.tsx). */
const WAIT_MS = 1000;

/** `tapped`: an announcement about this news was tapped, and the sheet hasn't opened yet. */
export const useWhatsNewStore = create<{ tapped: boolean }>(() => ({ tapped: false }));

export const markWhatsNewSeen = () => AsyncStorage.setItem(SEEN_KEY, WHATS_NEW.version).catch(() => {});

/**
 * Opens the "What's new" sheet from the reader: once by itself, and whenever an announcement about it is tapped.
 * By itself, never in the same launch as the AI-permission sheet (useAiIntro), so a new reader sees one sheet
 * at a time; and only when the server really has the version.
 */
export function useWhatsNew() {
  const router = useRouter();
  const [unseen, setUnseen] = useState(false);
  const tapped = useWhatsNewStore((s) => s.tapped);
  const introDone = useAskStore((s) => s.consentLoaded && (s.aiConsent || s.introSeen));
  const introThisLaunch = useAskStore((s) => s.introThisLaunch);
  const noWindowOpen = useNoWindowOpen();
  const due = (tapped || (unseen && !introThisLaunch)) && introDone && noWindowOpen;

  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    let cancelled = false;
    AsyncStorage.getItem(SEEN_KEY)
      .then(async (seen) => {
        if (seen === WHATS_NEW.version) return;
        const offered = await fetchLicensedVersions();
        if (!cancelled) setUnseen(offered.some((v) => v.code === WHATS_NEW.version));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // On focus, so it waits while another screen (search, sign-in, Premium) is open.
  useFocusEffect(
    useCallback(() => {
      if (!due) return;
      const timer = setTimeout(() => {
        setUnseen(false);
        useWhatsNewStore.setState({ tapped: false });
        router.navigate('/whats-new');
      }, WAIT_MS);
      return () => clearTimeout(timer);
    }, [due, router]),
  );
}
