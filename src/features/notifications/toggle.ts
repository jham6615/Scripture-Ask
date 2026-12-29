import { Alert, Linking } from 'react-native';

import { useNotifyStore } from '@/store/notify-store';

/** What the reader agrees to, in the same words wherever notifications are offered (App Review 4.5.4). */
export const NOTIFY_TITLE = 'Tell me what’s new';
export const NOTIFY_DETAIL = 
  'A notification when we add a Bible version or feature, including Premium ones. Turn it off anytime in the ⋯ menu.';

/** iOS asks only once. After an earlier "Don't Allow", only the Settings app can turn notifications on. */
export async function turnOnNotifications(): Promise<void> {
  const { turnOn, wantOnReturn } = useNotifyStore.getState();
  if ((await turnOn()) !== 'blocked') return; // on, or they just told iOS no: respect that
  Alert.alert(
    'Notifications are off',
    'Your iPhone is blocking notifications from Easy Bible. You can allow them in Settings.',
    [
      { text: 'Not now', style: 'cancel' },
      { text: 'Open Settings', onPress: () => void wantOnReturn().then(() => Linking.openSettings()) },
    ],
  );
}

/** The ⋯ menu's row: says what they're for before iOS asks, and confirms before turning them off. */
export function toggleNotificationsFromMenu(): void {
  if (useNotifyStore.getState().on) {
    Alert.alert('Turn off notifications?', 'We won’t tell you about new Bible versions and features.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Turn off', onPress: () => void useNotifyStore.getState().turnOff() },
    ]);
    return;
  }
  Alert.alert(NOTIFY_TITLE, NOTIFY_DETAIL, [
    { text: 'Not now', style: 'cancel' },
    { text: 'Turn on', onPress: () => void turnOnNotifications() },
  ]);
}
