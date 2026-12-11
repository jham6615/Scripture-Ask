import { create } from 'zustand';

import { generateSuggestions } from '@/lib/api';
import { getDeviceLanguageName } from '@/lib/locale';
import { useAskStore } from '@/store/ask-store';

type SuggestionsState = {
  items: string[];
  loading: boolean;
  reference: string;
  /** Selected verse text — empty string when the user has no verses selected (chapter-level cards). */
  passageText: string;
  /** Load suggestions. Pass `passageText` when the user has highlighted verses so cards tailor to that exact text. */
  load: (reference: string, passageText?: string) => void;
  /** Reload current reference + selected text (the "New" button). */
  refresh: () => void;
};

export const useSuggestionsStore = create<SuggestionsState>((set, get) => ({
  items: [],
  loading: false,
  reference: '',
  passageText: '',
  load: (reference, passageText = '') => {
    // AI-made cards send the passage to OpenAI, so they wait for the reader's AI consent (App Review
    // 5.1.2(i)). Until then the cards show the hand-picked starters, and tapping one opens the consent sheet.
    if (!useAskStore.getState().aiConsent) {
      set({ loading: false, reference, passageText, items: [] });
      return;
    }
    // Clear items immediately so the old cards (e.g. verse-specific ones after deselection)
    // don't linger while the new request is in flight. The user sees a clean spinner → new cards.
    set({ loading: true, reference, passageText, items: [] });
    generateSuggestions(reference, passageText || undefined, undefined, getDeviceLanguageName())
      .then((items) => {
        const s = get();
        if (s.reference !== reference || s.passageText !== passageText) return;
        // The reader turned AI off while this was in flight: keep the starters, drop the AI cards.
        set(useAskStore.getState().aiConsent ? { items, loading: false } : { items: [], loading: false });
      })
      .catch(() => {
        const s = get();
        if (s.reference === reference && s.passageText === passageText) set({ loading: false });
      });
  },
  refresh: () => get().load(get().reference, get().passageText),
}));
