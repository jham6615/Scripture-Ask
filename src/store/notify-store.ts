// Notifications about new Bible versions and features (iPhone only). Off until the reader allows them: the
// "What's new" sheet (its switch starts on) and the ⋯ menu say what they're for before iOS asks, and the menu
// turns them off again (App Review 4.5.4). Our server keeps only this phone's push token, without the account; turning
// notifications off deletes it. Announcements are sent with scripts/announce.ts in the server repo.

import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { create } from 'zustand';

import { supabase } from '@/lib/supabase';

const STORAGE_KEY = 'bf:notify';
const RESEND_MS = 7 * 24 * 60 * 60 * 1000;
const TOKEN_TIMEOUT_MS = 15_000;

export const notificationsSupported = Platform.OS === 'ios';

type Saved = {
  /** The reader's choice. Kept when iOS blocks notifications, so allowing them in Settings brings them back. */
  wanted: boolean;
  /** The token our server may have. Saved before it is sent, so turning off always has something to delete. */
  token?: string;
  /** When our server last confirmed the token; missing = not confirmed yet. */
  sentAt?: number;
  /** The token before this one, until our server has confirmed the change. */
  previous?: string;
};

type NotifyState = {
  /** Turned on here, and allowed by iOS. */
  on: boolean;
  /**
   * Asks iOS if needed. 'declined' = the reader just said no to iOS. 'blocked' = they said no before, so iOS
   * won't ask again and only the Settings app can allow them.
   */
  turnOn: () => Promise<'on' | 'declined' | 'blocked'>;
  /** True until the reader has made a choice here, as long as iOS can still ask them. */
  undecided: () => Promise<boolean>;
  /** Remembers the choice while the reader goes to Settings to allow notifications; sync() does the rest. */
  wantOnReturn: () => Promise<void>;
  turnOff: () => Promise<void>;
  /** On launch and on return to the app: catch up with iOS Settings, and tell our server about a new token. */
  sync: () => void;
};

async function read(): Promise<Saved> {
  try {
    const saved = JSON.parse((await AsyncStorage.getItem(STORAGE_KEY)) ?? '{}') as Partial<Saved>;
    return { wanted: saved.wanted === true, token: saved.token, sentAt: saved.sentAt, previous: saved.previous };
  } catch {
    return { wanted: false };
  }
}
const write = (saved: Saved) => AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(saved)).catch(() => {});

const allowed = (p: Notifications.NotificationPermissionsStatus) =>
  p.granted || p.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;

async function tell(body: Record<string, unknown>): Promise<void> {
  const { error } = await supabase.functions.invoke('push', { body });
  if (error) throw error;
}

/** This phone's token. Offline, iOS may never answer, so don't wait forever. */
async function phoneToken(): Promise<string> {
  const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { data } = await Promise.race([
      Notifications.getExpoPushTokenAsync({ projectId }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('no push token yet')), TOKEN_TIMEOUT_MS);
      }),
    ]);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** Makes our server match the reader's choice. Whatever fails (offline) is tried again at the next sync. */
async function matchServer(): Promise<void> {
  const saved = await read();
  const on = saved.wanted && allowed(await Notifications.getPermissionsAsync());
  if (!on) {
    if (!saved.token) return;
    await tell({ action: 'unregister', token: saved.token });
    if (saved.previous) await tell({ action: 'unregister', token: saved.previous });
    const now = await read();
    await write({ wanted: now.wanted });
    return;
  }
  const token = await phoneToken();
  if (token === saved.token && Date.now() - (saved.sentAt ?? 0) < RESEND_MS) return;
  const previous = token === saved.token ? saved.previous : (saved.token ?? saved.previous);
  await write({ wanted: (await read()).wanted, token, previous });
  await tell({ action: 'register', token, previous, appVersion: Constants.expoConfig?.version });
  const now = await read();
  await write({ wanted: now.wanted, token, sentAt: Date.now() });
}

// One at a time and in order, so a quick on-off-on can't finish in the wrong order.
let queue: Promise<void> = Promise.resolve();
const enqueue = () => {
  queue = queue.then(matchServer).catch(() => {});
  return queue;
};

export const useNotifyStore = create<NotifyState>((set) => ({
  on: false,

  turnOn: async () => {
    const before = await Notifications.getPermissionsAsync();
    if (!allowed(before)) {
      if (!before.canAskAgain) return 'blocked';
      if (!allowed(await Notifications.requestPermissionsAsync())) return 'declined';
    }
    await write({ ...(await read()), wanted: true });
    set({ on: true });
    void enqueue();
    return 'on';
  },

  undecided: async () => {
    if (!notificationsSupported) return false;
    if ((await AsyncStorage.getItem(STORAGE_KEY)) !== null) return false;
    const permission = await Notifications.getPermissionsAsync();
    return allowed(permission) || permission.canAskAgain;
  },

  wantOnReturn: async () => write({ ...(await read()), wanted: true }),

  turnOff: async () => {
    set({ on: false });
    await write({ ...(await read()), wanted: false });
    // Works offline too: iOS stops them right away, whatever our server still has.
    // The second line keeps expo-notifications from signing the phone up again at the next launch.
    await Notifications.unregisterForNotificationsAsync().catch(() => {});
    await Notifications.setAutoServerRegistrationEnabledAsync(false).catch(() => {});
    void enqueue(); // like turnOn: the screen never waits for our server
  },

  sync: () => {
    if (!notificationsSupported) return;
    void (async () => {
      const saved = await read();
      set({ on: saved.wanted && allowed(await Notifications.getPermissionsAsync()) });
      if (saved.wanted || saved.token) await enqueue();
    })().catch(() => {});
  },
}));
