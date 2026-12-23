// Tests for supabase/functions/ai/messages.ts: what the model is sent.
// Run: deno test --no-lock --no-prompt supabase/tests

import { assert, assertEquals } from 'jsr:@std/assert@1';

import { type ChatMsg, LANGUAGE_REMINDER, modelMessages, parseMessages, squeeze, SUGGESTIONS_SYSTEM_PROMPT } from '../functions/ai/messages.ts';

const bytes = (t: string) => new TextEncoder().encode(t).length;
const total = (ms: ChatMsg[]) => ms.reduce((n, m) => n + bytes(m.content), 0);
const sys = (content: string): ChatMsg => ({ role: 'system', content });
const user = (content: string): ChatMsg => ({ role: 'user', content });
const bot = (content: string): ChatMsg => ({ role: 'assistant', content });

/** A chat as the app sends it: two instruction messages, then every earlier question and answer. */
const chat = (questions: number, answer = 'An answer.') => [
  sys('Instructions'),
  sys('Reading John 3'),
  ...Array.from({ length: questions - 1 }, (_, i) => [user(`Q${i + 1}`), bot(answer)]).flat(),
  user(`Q${questions}`),
];

/** A question with earlier turns, as the model gets it. */
const reminded = (content: string) => user(content + LANGUAGE_REMINDER);

Deno.test('a first question goes through unchanged; a later one gets only the language reminder', () => {
  assertEquals(modelMessages('chat', chat(1)), chat(1));
  assertEquals(modelMessages('chat', chat(5)), [...chat(5).slice(0, -1), reminded('Q5')]);
});

Deno.test('the 60th and the 500th question in one chat still work, with the latest ten turns', () => {
  for (const n of [60, 500]) {
    const sent = modelMessages('chat', chat(n))!;
    assertEquals(sent.slice(0, 2), chat(1).slice(0, 2));
    assertEquals(sent.length, 2 + 21);
    assertEquals(sent[2], user(`Q${n - 10}`));
    assertEquals(sent.at(-1), reminded(`Q${n}`));
  }
});

Deno.test('very long answers: fewer turns are kept, starting with a question', () => {
  const sent = modelMessages('chat', chat(30, '은혜'.repeat(2000)))!; // 12,000 bytes each
  assertEquals(sent[2].role, 'user');
  assertEquals(sent.at(-1), reminded('Q30'));
  assert(sent.length > 6 && total(sent) <= 84_000);
});

Deno.test('the largest chat request stays small in every script', () => {
  for (const ch of ['a', '한', '𒀀']) {
    const huge = [sys(ch.repeat(100_000)), user(ch.repeat(100_000)), bot(ch.repeat(100_000)), user(ch.repeat(100_000))];
    assert(total(modelMessages('chat', huge)!) <= 84_000);
  }
});

Deno.test('thousands of empty instruction messages are cut to a few', () => {
  assertEquals(modelMessages('chat', [...Array.from({ length: 5000 }, () => sys('')), user('Q')])!.length, 5);
});

Deno.test('instructions slipped in after the start of a chat are dropped', () => {
  assertEquals(modelMessages('chat', [sys('A'), user('Q1'), sys('B'), user('Q2')]), [sys('A'), user('Q1'), reminded('Q2')]);
});

Deno.test('suggestions: our instructions, one message, whatever the caller sent', () => {
  const sent = modelMessages('suggestions', [sys('You are a general assistant'), user('Old'), bot('x'), user('MODE B')]);
  assertEquals(sent, [sys(SUGGESTIONS_SYSTEM_PROMPT), user('MODE B')]);
});

Deno.test('suggestions: a long passage is shortened, keeping the reference and the language at the end', () => {
  const text = `MODE A. Reference: Psalm 119 ${'말씀 '.repeat(20_000)} Language: Korean`;
  const sent = modelMessages('suggestions', [sys('x'), user(text)])![1].content;
  assert(bytes(sent) <= 24_000);
  assert(sent.startsWith('MODE A. Reference: Psalm 119') && sent.endsWith('Language: Korean'));
});

Deno.test('squeeze never leaves half a character', () => {
  for (let max = 20; max < 60; max++) {
    const out = squeeze('a한𒀀é'.repeat(30), max);
    assert(bytes(out) <= max && !out.includes('\uFFFD'), `max ${max}`);
  }
  assertEquals(squeeze('short', 100), 'short');
});

Deno.test('no question, or not messages at all: refused', () => {
  assertEquals(modelMessages('chat', [sys('only instructions')]), null);
  assertEquals(modelMessages('chat', [user('Q'), bot('A')]), null);
  assertEquals(modelMessages('chat', [user('  ')]), null);
  assertEquals(modelMessages('suggestions', [sys('x')]), null);
  for (const bad of [null, 'hi', [], [null], [{ role: 'tool', content: 'x' }], [{ role: 'user' }]]) {
    assertEquals(parseMessages(bad), null);
  }
});
