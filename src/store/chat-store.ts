import { router } from 'expo-router';
import { create } from 'zustand';

import { licensedInfo } from '@/lib/bible/licensed';
import { AiAccessError, generate, responseToText, type StructuredResponse } from '@/lib/api';
import { trackQuestionAnswered } from '@/lib/funnel';
import { refreshPremium } from '@/lib/revenuecat';
import { createConversation, listConversations, loadConversation, updateConversation } from '@/lib/conversations';
import { formatReference } from '@/features/selection/actions';
import { useAskStore } from '@/store/ask-store';
import { useReaderStore } from '@/store/reader-store';
import { useSelectionStore } from '@/store/selection-store';
import { useSubscriptionStore } from '@/store/subscription-store';
import { useVersionStore } from '@/store/versions-store';

export type ChatRole = 'user' | 'assistant';

export type ChatMessage = {
  id: string;
  role: ChatRole;
  text?: string; // user: display label
  prompt?: string; // user: AI-facing text
  response?: StructuredResponse; // assistant: structured reply
  pending?: boolean; // assistant: awaiting reply
};

let nextId = 0;
// Timestamped so freshly-sent ids never collide with ids loaded from a saved conversation.
const makeId = () => `m${Date.now()}_${++nextId}`;

const currentReference = (): string | null => {
  const { bookName, chapter } = useReaderStore.getState();
  return bookName ? `${bookName} ${chapter}` : null;
};

/** Snapshot what the user is reading right now so the AI gets passage context without them spelling it out. */
const currentContext = () => {
  const reference = currentReference() ?? undefined;
  const sel = useSelectionStore.getState().selection;
  const selection = sel ? formatReference(sel) : undefined;
  const { code, name } = useVersionStore.getState();
  return { reference, selection, version: { name, mayQuote: !licensedInfo(code) } };
};

const deriveTitle = (messages: ChatMessage[]): string => {
  const firstUser = messages.find((m) => m.role === 'user');
  const t = (firstUser?.text ?? '').trim();
  return t ? t.slice(0, 80) : 'New conversation';
};

type ChatState = {
  messages: ChatMessage[];
  isGenerating: boolean;
  conversationId: string | null;
  /** The assistant message answering the free question (the upgrade card goes under it only). */
  freeAnswerId: string | null;
  /** Adds the user message, shows a pending reply, fills it from the AI seam, then saves (if signed in). */
  send: (display: string, prompt?: string) => void;
  /** Clear the chat without touching saved data (used on sign-out). */
  reset: () => void;
  /** Start a brand-new conversation. */
  newChat: () => void;
  /** Load a saved conversation into the chat. */
  openConversation: (id: string) => Promise<void>;
  /** On launch/sign-in, resume the most recent conversation — but never clobber an in-progress chat. */
  resumeLatest: () => Promise<void>;
  /** History drawer visibility. */
  historyOpen: boolean;
  setHistoryOpen: (open: boolean) => void;
};

/**
 * Turn a failed AI call into the assistant bubble. When the server refused the call (free question
 * used, sign-in needed, daily cap), also route to the screen that fixes it and keep the local
 * free-question count in step with the server's.
 */
function failureReply(err: unknown): StructuredResponse {
  const sub = useSubscriptionStore.getState();
  if (err instanceof AiAccessError) {
    if (err.code === 'paywall') {
      if (sub.isPremium) {
        // Paid (the store was just asked again), but the server hasn't recorded the purchase yet.
        return { summary: 'Your Premium is still activating. Please try again in a moment.', insights: [] };
      }
      sub.markFreeUsedUp();
      router.push({ pathname: '/paywall', params: { source: 'server' } });
      return { summary: 'You’ve used your free question. Start Premium to keep asking.', insights: [] };
    }
    if (err.code === 'auth_required') {
      sub.refundAsk();
      router.push('/auth');
      return { summary: 'Please sign in to ask your question.', insights: [] };
    }
    // The server's fair-use limit. Its day ends at midnight UTC, so not "tomorrow".
    return {
      summary:
        'You’ve asked a lot today, and we’re glad you’re digging in. You’ve reached our fair-use limit for now. You can ask again within 24 hours, and keep reading in the meantime.',
      insights: [],
    };
  }
  // The server gives the question back when the model call fails, so do the same locally.
  sub.refundAsk();
  return { summary: 'Sorry — something went wrong. Please try again.', insights: [] };
}

export const useChatStore = create<ChatState>((set, get) => {
  // Save the current conversation to Supabase. No-op when signed out (createConversation returns null).
  const persist = async () => {
    const { messages, conversationId } = get();
    const toSave = messages.filter((m) => !m.pending);
    if (toSave.length === 0) return;
    const title = deriveTitle(toSave);
    const reference = currentReference();
    if (conversationId) {
      await updateConversation(conversationId, toSave, title, reference);
    } else {
      const id = await createConversation(title, reference, toSave);
      if (id) set({ conversationId: id });
    }
  };

  return {
    messages: [],
    isGenerating: false,
    conversationId: null,
    freeAnswerId: null,

    send: (display, prompt) => {
      const text = display.trim();
      if (!text || get().isGenerating) return;

      const userMessage: ChatMessage = { id: makeId(), role: 'user', text, prompt: (prompt ?? text).trim() };
      const pendingId = makeId();
      // Sent on the free question: its answer is the one the upgrade card goes under.
      if (!useSubscriptionStore.getState().isPremium) set({ freeAnswerId: pendingId });

      set((s) => ({
        messages: [...s.messages, userMessage, { id: pendingId, role: 'assistant', pending: true }],
        isGenerating: true,
      }));

      const apiMessages = get()
        .messages.filter((m) => !m.pending)
        .map((m) =>
          m.role === 'user'
            ? { role: 'user' as const, content: m.prompt ?? m.text ?? '' }
            : { role: 'assistant' as const, content: m.response ? responseToText(m.response) : '' },
        );

      generate(apiMessages, currentContext())
        .then((response) => {
          // Not if the reader started a new chat or opened another while it loaded (it's never shown).
          if (get().messages.some((m) => m.id === pendingId)) trackQuestionAnswered();
          set((s) => ({
            messages: s.messages.map((m) => (m.id === pendingId ? { id: m.id, role: 'assistant', response } : m)),
            isGenerating: false,
          }));
          void persist();
        })
        .catch(async (err: unknown) => {
          // The server says no Premium but the app thinks there is: a trial or subscription that just ended,
          // or a purchase the server hasn't heard about. Ask both sources again before deciding which.
          if (err instanceof AiAccessError && err.code === 'paywall' && useSubscriptionStore.getState().isPremium) {
            await refreshPremium();
            // The reader moved on to another chat while we checked: leave the new one alone.
            if (!get().messages.some((m) => m.id === pendingId)) return;
          }
          // The server says the free question is used (this device didn't know: a reinstall, or the account
          // used it elsewhere). Take the question back out of the chat, put it back in the box and hold it
          // for the Premium screen, so it's sent on its own after a purchase instead of being lost.
          if (err instanceof AiAccessError && err.code === 'paywall' && !useSubscriptionStore.getState().isPremium) {
            useSubscriptionStore.getState().markFreeUsedUp();
            set((s) => ({
              messages: s.messages.filter((m) => m.id !== pendingId && m.id !== userMessage.id),
              isGenerating: false,
            }));
            const ask = useAskStore.getState();
            if (!ask.draft.trim()) ask.setDraft(text);
            ask.setPending({ text, prompt: userMessage.prompt, blocker: 'paywall' });
            if (!ask.paywallOpen) router.push({ pathname: '/paywall', params: { source: 'server' } });
            return;
          }
          const response = failureReply(err);
          set((s) => ({
            messages: s.messages.map((m) => (m.id === pendingId ? { id: m.id, role: 'assistant', response } : m)),
            isGenerating: false,
          }));
        });
    },

    reset: () => set({ messages: [], isGenerating: false, conversationId: null }),

    newChat: () => set({ messages: [], isGenerating: false, conversationId: null }),

    openConversation: async (id) => {
      const convo = await loadConversation(id);
      if (convo) set({ messages: convo.messages, conversationId: convo.id, isGenerating: false });
    },

    resumeLatest: async () => {
      if (get().messages.length > 0 || get().conversationId) return; // don't clobber an active chat
      const list = await listConversations();
      if (list.length > 0) await get().openConversation(list[0].id);
    },

    historyOpen: false,
    setHistoryOpen: (open) => set({ historyOpen: open }),
  };
});
