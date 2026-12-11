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
 *              It is sent on its own once the gate clears: after a purchase, or after "Agree & ask".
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
  hydrateConsent: () => {
    AsyncStorage.removeItem(LEGACY_CONSENT_KEY).catch(() => {});
    AsyncStorage.getItem(CONSENT_KEY)
      // An answer given before the read finished wins over the stored one.
      .then((raw) => set((s) => (s.consentLoaded ? s : { aiConsent: raw === 'agreed', consentLoaded: true })))
      .catch(() => set((s) => (s.consentLoaded ? s : { consentLoaded: true })));
  },
  setAiConsent: (value) => {
    set({ aiConsent: value, consentLoaded: true });
    if (value) AsyncStorage.setItem(CONSENT_KEY, 'agreed').catch(() => {});
    else AsyncStorage.removeItem(CONSENT_KEY).catch(() => {});
  },
}));
