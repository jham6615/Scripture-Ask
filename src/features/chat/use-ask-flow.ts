import { useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';

import { useAskStore } from '@/store/ask-store';
import { useChatStore } from '@/store/chat-store';
import { useSubscriptionStore } from '@/store/subscription-store';

/** After the Premium screen closes, give a fresh purchase a moment to reach the server before resending. */
const AFTER_PURCHASE_DELAY_MS = 600;

/**
 * Wires the shared ask state into a chat layout. `send` is the layout's send (the gated useSendQuestion
 * plus whatever the layout does on success, like opening the sheet). It:
 *   - sends questions asked from outside the chat panel (the verse toolbar's "Ask"); one asked while an
 *     answer is still coming is dropped, like a card tap would be;
 *   - resends a question a gate stopped, once that gate clears: "Agree & continue" on the permission sheet,
 *     or a purchase / restore on the Premium screen (only after that screen has closed). The resend goes
 *     through the gates again, so a new subscriber who hasn't given AI permission sees that sheet next.
 */
export function useAskFlow(send: (text: string, prompt?: string) => boolean) {
  const router = useRouter();
  const request = useAskStore((s) => s.request);
  const pending = useAskStore((s) => s.pending);
  const aiConsent = useAskStore((s) => s.aiConsent);
  const consentLoaded = useAskStore((s) => s.consentLoaded);
  const paywallOpen = useAskStore((s) => s.paywallOpen);
  const isPremium = useSubscriptionStore((s) => s.isPremium);
  const isGenerating = useChatStore((s) => s.isGenerating);

  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => {
    if (!request) return;
    useAskStore.getState().clearRequest(request.id);
    if (useChatStore.getState().isGenerating) return;
    sendRef.current(request.text, request.prompt);
  }, [request]);

  // A question asked before the saved AI-permission answer was read: now that it is, ask for permission
  // if there's none (with permission, the resend below sends it).
  useEffect(() => {
    if (!pending?.awaitingLoad || !consentLoaded || aiConsent) return;
    useAskStore.getState().setPending({ ...pending, awaitingLoad: false });
    router.push('/ai-consent');
  }, [pending, consentLoaded, aiConsent, router]);

  useEffect(() => {
    if (!pending || isGenerating) return;
    const cleared = pending.blocker === 'consent' ? aiConsent : isPremium && !paywallOpen;
    if (!cleared) return;

    const resend = () => {
      // Still the same held question? (It may have been dropped or replaced meanwhile.)
      if (useAskStore.getState().pending !== pending) return;
      useAskStore.getState().setPending(null);
      const sent = sendRef.current(pending.text, pending.prompt);
      const ask = useAskStore.getState();
      if (sent && ask.draft.trim() === pending.text) ask.setDraft('');
    };

    if (pending.blocker === 'consent') {
      resend();
      return;
    }
    const t = setTimeout(resend, AFTER_PURCHASE_DELAY_MS);
    return () => clearTimeout(t);
  }, [pending, aiConsent, isPremium, paywallOpen, isGenerating]);
}
