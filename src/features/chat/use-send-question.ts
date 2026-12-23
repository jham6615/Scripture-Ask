import { useRouter } from 'expo-router';
import { useCallback } from 'react';

import { buildChapterPrompt, buildQuestionPrompt } from '@/features/selection/actions';
import { useAskStore } from '@/store/ask-store';
import { useChatStore } from '@/store/chat-store';
import { useReaderStore } from '@/store/reader-store';
import { useSelectionStore } from '@/store/selection-store';
import { useSubscriptionStore } from '@/store/subscription-store';

/**
 * Every chat send goes through here, so the wide and narrow layouts share the same gates:
 *   1. Free question used and not premium → the Premium screen. Checked first, so nothing leaves the
 *      device for someone who can't ask yet.
 *   2. No AI permission yet → the one-time permission sheet (App Review 5.1.2(i)).
 *   3. Otherwise count the question and send it.
 * A question stopped at 1 or 2 is kept as `pending` (with its passage prompt, captured now) and is
 * sent on its own once the gate clears; see useAskFlow.
 *
 * Returns `true` when the question was sent, `false` when a gate stopped it (or there was nothing to send).
 */
export function useSendQuestion(): (text: string, prompt?: string) => boolean {
  const router = useRouter();
  const send = useChatStore((s) => s.send);
  return useCallback(
    (text, prompt) => {
      const trimmed = text.trim();
      if (!trimmed || useChatStore.getState().isGenerating) return false;

      // Tie the question to the selected verses, or the open chapter, now, so a later resend asks about the same passage.
      const sel = useSelectionStore.getState().selection;
      const { bookName, chapter } = useReaderStore.getState();
      const fullPrompt =
        prompt ?? (sel ? buildQuestionPrompt(sel, trimmed) : buildChapterPrompt(bookName, chapter, trimmed));

      const sub = useSubscriptionStore.getState();
      const ask = useAskStore.getState();

      // A second tap (the question stays in the box) updates the held question but never stacks a
      // second Premium screen or permission sheet.
      if (!sub.canAsk()) {
        const showing = ask.paywallOpen || ask.pending?.blocker === 'paywall';
        ask.setPending({ text: trimmed, prompt: fullPrompt, blocker: 'paywall' });
        if (!showing) router.push({ pathname: '/paywall', params: { source: 'ask' } });
        return false;
      }

      if (!ask.aiConsent) {
        if (ask.consentLoaded) {
          const showing = ask.pending?.blocker === 'consent' && !ask.pending.awaitingLoad;
          ask.setPending({ text: trimmed, prompt: fullPrompt, blocker: 'consent' });
          if (!showing) router.push('/ai-consent');
        } else {
          // The saved answer isn't read yet (a tap in the first instants after launch): useAskFlow sends
          // the question, or opens the sheet, once it is.
          ask.setPending({ text: trimmed, prompt: fullPrompt, blocker: 'consent', awaitingLoad: true });
        }
        return false;
      }

      if (ask.pending) ask.setPending(null); // this send replaces any question still held
      sub.recordAsk();
      send(trimmed, fullPrompt);
      return true;
    },
    [router, send],
  );
}
