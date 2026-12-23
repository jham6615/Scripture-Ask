// Turns the messages an app sends into the ones the model gets, kept apart from index.ts so it can be tested
// (see supabase/tests/messages.test.ts).
//
// Two jobs:
//   - Suggestion cards are open to everyone, so the instructions are ours, not the caller's. Otherwise the
//     endpoint could be used as a free general chatbot.
//   - Chats are cut to the latest turns. The app resends the whole conversation with every question, so
//     without this a long chat gets slower, dearer and finally too long to answer.
//
// Sizes are in bytes because a token is at least one byte: a character limit would let rare scripts cost
// several times more. Nothing the released apps (1.1.0 and later) send is refused; it is shortened instead.

import type { Kind } from './authorize.ts';

export type ChatMsg = { role: 'system' | 'user' | 'assistant'; content: string };

/** The largest request body read at all, in bytes. */
export const MAX_BODY_BYTES = 4_000_000;
/** The instructions the app sends with a chat (about 10,000 bytes today). */
const MAX_SYSTEM_BYTES = 20_000;
/** The app sends two; every message costs a few tokens, even an empty one. */
const MAX_SYSTEM_MESSAGES = 4;
/** The latest question, which can quote a long passage. */
const MAX_QUESTION_BYTES = 32_000;
/** The latest question plus the turns before it. */
const MAX_HISTORY_BYTES = 64_000;
/** The latest question plus ten earlier questions and their answers. */
const MAX_HISTORY_MESSAGES = 21;
/**
 * Added to a question that has earlier turns. After a few turns in another language the model otherwise keeps
 * to that language, even though the app's instructions say not to (seen in testing: English asked, Korean answered).
 */
export const LANGUAGE_REMINDER =
  '\n\n(Reply in the language this question is written in, even if earlier messages, the passage or its reference ' +
  'are in another language. If the question asks for a language, use that one.)';
/** The passage a set of suggestion cards is about. */
const MAX_SUGGESTION_BYTES = 24_000;

// The same text as SUGGESTIONS_SYSTEM_PROMPT in the app's src/lib/api.ts, unchanged from 1.1.0 to 1.2.3.
// This copy is the one that counts: whatever instructions the app sends are ignored.
export const SUGGESTIONS_SYSTEM_PROMPT = `You write tappable question cards for a Bible app. Generate short, sharp questions that make someone stop and think.

LANGUAGE — Write every question in the language specified at the end of the user message. Use natural, idiomatic phrasing for that language — never word-for-word translations of English. Bible book names in questions should use the locally conventional form (e.g., "Juan" in Spanish, "Yūḥannā" in Arabic). If no language is specified, default to English.

CRITICAL — TWO MODES based on the user message:

MODE A: The user has HIGHLIGHTED SPECIFIC VERSES (the verse text is quoted in the user message).
- Every question MUST reference concrete details from those exact verses — specific imagery, words, characters, actions, tensions actually in the excerpt.
- If the verses are about wine, your questions reference wine. If a fig tree, fig tree. If a conversation between two people, that conversation. If a healing, that healing. If a parable about a sower, the sower.
- Each question should clearly belong to THESE verses and would not equally fit other passages.
- Generic chapter-level themes are WRONG in this mode. Do not retreat to broad topics like "anxiety" or "meaning" unless those words actually appear in the excerpt.

MODE B: The user is reading a WHOLE CHAPTER (no specific verses highlighted).
- Questions cover chapter-level arcs, themes, main tensions.
- These can be broader — touching on universal themes the chapter speaks into (meaning, doubt, identity, love, suffering, money, identity, etc.) when relevant.

In both modes, each question:
- Comes from a genuinely thoughtful place but is said in plain everyday language a teenager would instantly get. Scroll-stopping title energy — never academic, churchy, or stiff.
- Is short, punchy, and open-ended — no yes/no, no easy answer.
- 6–14 words, one sentence each.

Avoid: big words, theology jargon, "ponder / grapple / wrestle," hype, cutesy clickbait, and (especially in Mode A) any question that could apply equally well to other passages.

Respond ONLY as JSON shaped like { "questions": string[] }.`;

const byteLength = (text: string) => new TextEncoder().encode(text).length;

/** Shorten a text to at most `max` bytes, leaving out the middle: the start and the end say what is asked. */
export function squeeze(text: string, max: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return text;
  const gap = '\n[…]\n';
  const room = Math.max(max - byteLength(gap), 0);
  const headBytes = Math.floor((room * 2) / 3);
  // A cut can land inside a character; its leftover bytes (10xxxxxx) are dropped on both sides.
  const continues = (i: number) => (bytes[i] & 0b1100_0000) === 0b1000_0000;
  let headEnd = headBytes;
  while (headEnd > 0 && continues(headEnd)) headEnd--;
  let tailStart = bytes.length - (room - headBytes);
  while (tailStart < bytes.length && continues(tailStart)) tailStart++;
  const decode = (part: Uint8Array) => new TextDecoder().decode(part);
  return decode(bytes.subarray(0, headEnd)) + gap + decode(bytes.subarray(tailStart));
}

/** The messages in a request body, or null when they aren't messages at all. */
export function parseMessages(value: unknown): ChatMsg[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: ChatMsg[] = [];
  for (const m of value) {
    if (!m || typeof m !== 'object') return null;
    const { role, content } = m as Record<string, unknown>;
    if ((role !== 'system' && role !== 'user' && role !== 'assistant') || typeof content !== 'string') return null;
    out.push({ role, content });
  }
  return out;
}

/** What the model is sent. Null when there is no question in it. */
export function modelMessages(kind: Kind, messages: ChatMsg[]): ChatMsg[] | null {
  return kind === 'suggestions' ? suggestionMessages(messages) : chatMessages(messages);
}

function suggestionMessages(messages: ChatMsg[]): ChatMsg[] | null {
  const request = messages.findLast((m) => m.role === 'user');
  if (!request?.content.trim()) return null;
  return [
    { role: 'system', content: SUGGESTIONS_SYSTEM_PROMPT },
    { role: 'user', content: squeeze(request.content, MAX_SUGGESTION_BYTES) },
  ];
}

function chatMessages(messages: ChatMsg[]): ChatMsg[] | null {
  // The instructions come first; the conversation starts at the first message that isn't one.
  const start = messages.findIndex((m) => m.role !== 'system');
  if (start < 0) return null;
  const turns = messages.slice(start).filter((m) => m.role !== 'system');

  const system: ChatMsg[] = [];
  let systemRoom = MAX_SYSTEM_BYTES;
  for (const m of messages.slice(0, Math.min(start, MAX_SYSTEM_MESSAGES))) {
    const size = byteLength(m.content);
    if (size > systemRoom) break;
    systemRoom -= size;
    system.push(m);
  }

  const last = turns[turns.length - 1];
  if (last.role !== 'user' || !last.content.trim()) return null;
  const question = { ...last, content: squeeze(last.content, MAX_QUESTION_BYTES) };
  const kept: ChatMsg[] = [question];
  let room = MAX_HISTORY_BYTES - byteLength(question.content + LANGUAGE_REMINDER);
  for (let i = turns.length - 2; i >= 0 && kept.length < MAX_HISTORY_MESSAGES; i--) {
    room -= byteLength(turns[i].content);
    if (room < 0) break;
    kept.unshift(turns[i]);
  }
  // Don't open on an answer whose question was cut off.
  while (kept[0].role === 'assistant') kept.shift();
  if (kept.length > 1) kept[kept.length - 1] = { ...question, content: question.content + LANGUAGE_REMINDER };
  return [...system, ...kept];
}
