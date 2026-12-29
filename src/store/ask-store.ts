import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

/**
 * State around asking a question, shared by the chat input, the verse toolbar, the Premium screen and
 * the AI-permission sheet:
 *   - draft:   what's typed in the chat box. Lives here (not in the input's local state) so a question
 *              typed just before the Premium screen or the permission sheet is still there afterwards.
 *   - request: a question asked from outside the chat panel (the verse toolbar's "Ask"). The layout
 *              that owns the chat picks it up and sends it, so the sheet opens the same way as a card tap.
 *   - pending: a question that was stopped by a gate (no free question left, or no AI permission yet).
 *              It is sent on its own once the gate clears: after a purchase, or after "Agree & continue".
 *   - aiConsent: whether the reader agreed to send questions to the AI provider (App Review 5.1.2(i)).
 */

export type AskQuestion = { text: string; prompt?: string };
export type PendingQuestion = AskQuestion & {
  blocker: 'paywall' | 'consent';
  /** Consent only: asked before the saved answer was read; useAskFlow decides once it is. */
  awaitingLoad?: boolean;
};

/**
 * v2: in 1.2.0 (after its OTA) and 1.2.1 the permission sheet's explanation drew blank on iPhone, so an
 * "Agree & ask" saved under the old key was given without seeing what is shared. Everyone is asked once
 * more with the readable sheet; the old key is ignored and cleared.
 */
const CONSENT_KEY = 'bf:aiConsent:v2';
const LEGACY_CONSENT_KEY = 'bf:aiConsent';
/** Set once the permission sheet has been shown, so it comes up by itself only on the first open. */
const INTRO_KEY = 'bf:aiIntro';

type AskState = {
  draft: string;
  setDraft: (text: string) => void;

  request: (AskQuestion & { id: number }) | null;
  /** Ask from anywhere; the chat layout sends it. */
  ask: (text: string, prompt?: string) => void;
  clearRequest: (id: number) => void;

  pending: PendingQuestion | null;
  setPending: (q: PendingQuestion | null) => void;

  /** The Premium screen is open (a question held for it is sent only after it closes). */
  paywallOpen: boolean;
  setPaywallOpen: (open: boolean) => void;

  aiConsent: boolean;
  /** True once the saved answer has been read, so a send never shows the sheet to someone who agreed. */
  consentLoaded: boolean;
  /** The permission sheet has been shown before (or that isn't known yet), so don't open it on launch. */
  introSeen: boolean;
  /** The permission sheet came up in this launch, so nothing else should come up by itself. */
  introThisLaunch: boolean;
  setIntroSeen: () => void;
  hydrateConsent: () => void;
  setAiConsent: (value: boolean) => void;
};

let nextId = 1;

export const useAskStore = create<AskState>((set, get) => ({
  draft: '',
  setDraft: (text) => set({ draft: text }),

  request: null,
  ask: (text, prompt) => set({ request: { id: nextId++, text, prompt } }),
  clearRequest: (id) => {
    if (get().request?.id === id) set({ request: null });
  },

  pending: null,
  setPending: (q) => set({ pending: q }),

  paywallOpen: false,
  setPaywallOpen: (open) => set({ paywallOpen: open }),

  aiConsent: false,
  consentLoaded: false,
  introSeen: true,
  introThisLaunch: false,
  setIntroSeen: () => {
    set({ introSeen: true, introThisLaunch: true });
    AsyncStorage.setItem(INTRO_KEY, 'seen').catch(() => {});
  },
  hydrateConsent: () => {
    AsyncStorage.removeItem(LEGACY_CONSENT_KEY).catch(() => {});
    Promise.all([AsyncStorage.getItem(CONSENT_KEY), AsyncStorage.getItem(INTRO_KEY)])
      // An answer given before the read finished wins over the stored one.
      .then(([consent, intro]) =>
        set((s) =>
          s.consentLoaded
            ? s
            : {
                aiConsent: consent === 'agreed',
                // Someone who agreed before this key existed (1.2.2) has seen it too: turning AI off later
                // must not bring the sheet up by itself.
                introSeen: intro !== null || consent === 'agreed',
                consentLoaded: true,
              },
        ),
      )
      .catch(() => set((s) => (s.consentLoaded ? s : { consentLoaded: true })));
  },
  setAiConsent: (value) => {
    // Either answer means the sheet has done its job, so it won't come up by itself again.
    set({ aiConsent: value, consentLoaded: true, introSeen: true });
    AsyncStorage.setItem(INTRO_KEY, 'seen').catch(() => {});
    if (value) AsyncStorage.setItem(CONSENT_KEY, 'agreed').catch(() => {});
    else AsyncStorage.removeItem(CONSENT_KEY).catch(() => {});
  },
}));
