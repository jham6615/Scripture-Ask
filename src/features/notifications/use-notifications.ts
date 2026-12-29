import * as Notifications from 'expo-notifications';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { WHATS_NEW } from '@/features/whats-new/content';
import { useWhatsNewStore } from '@/features/whats-new/use-whats-new';
import { notificationsSupported, useNotifyStore } from '@/store/notify-store';

// Show an announcement that arrives while the app is open, too.
if (notificationsSupported) {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
  });
}

/** Keeps the sign-up current, and opens what a tapped announcement is about. Once, in the root layout. */
export function useNotifications() {
  useEffect(() => {
    if (!notificationsSupported) return;
    const { sync } = useNotifyStore.getState();
    sync();
    const appState = AppState.addEventListener('change', (s) => s === 'active' && sync());

    const open = (response: Notifications.NotificationResponse | null) => {
      if (response?.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
      Notifications.clearLastNotificationResponse(); // or it would open again at the next launch
      // The reader opens the sheet when nothing is in its way (useWhatsNew). For a version this build doesn't
      // know yet, opening the app is all we can do.
      if (response.notification.request.content.data?.version === WHATS_NEW.version) {
        useWhatsNewStore.setState({ tapped: true });
      }
    };
    open(Notifications.getLastNotificationResponse()); // the tap that started the app
    const taps = Notifications.addNotificationResponseReceivedListener(open);
    return () => {
      appState.remove();
      taps.remove();
    };
  }, []);
}
