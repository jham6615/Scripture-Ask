// Tests for supabase/functions/push and the pure parts of scripts/announce.ts.
// Run: deno test --no-lock --no-prompt supabase/tests

import { assertEquals, assertThrows } from 'jsr:@std/assert@1';

import { batches, literal, parse, readTickets, strangers } from '../../scripts/announce.ts';
import { createPushHandler } from '../functions/push/handler.ts';

const A = 'ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]';
const B = 'ExponentPushToken[bbbbbbbbbbbbbbbbbbbbbb]';

function setup(limit = 100) {
  const phones = new Map<string, string | null>();
  let used = 0;
  let broken = false;
  const log: string[] = [];
  const handle = createPushHandler({
    save: (t, v) => (broken ? Promise.reject(new Error('db down: secret detail')) : Promise.resolve(void phones.set(t, v))),
    remove: (t) => Promise.resolve(void phones.delete(t)),
    consume: () => Promise.resolve(++used <= limit),
    log: (m) => void log.push(m),
  });
  const post = async (body: unknown) => {
    const res = await handle(new Request('http://x', { method: 'POST', body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  return { phones, post, log, breakDb: () => (broken = true) };
}

Deno.test('a phone signs up, changes its token, and signs off', async () => {
  const t = setup();
  assertEquals((await t.post({ action: 'register', token: A, appVersion: '1.2.3' })).status, 200);
  assertEquals([...t.phones], [[A, '1.2.3']]);
  await t.post({ action: 'register', token: B, previous: A, appVersion: '1.2.4' });
  assertEquals([...t.phones], [[B, '1.2.4']]);
  await t.post({ action: 'register', token: B, previous: B });
  assertEquals([...t.phones], [[B, null]]);
  assertEquals((await t.post({ action: 'unregister', token: B })).status, 200);
  assertEquals(t.phones.size, 0);
});

Deno.test('anything that is not a push token is refused', async () => {
  const t = setup();
  for (const token of [undefined, 7, '', 'ExponentPushToken[]', `${A} `, `x${A}`, 'ExponentPushToken[a b c d e f g h]']) {
    assertEquals((await t.post({ action: 'register', token })).status, 400);
  }
  assertEquals((await t.post({ action: 'send', token: A })).status, 400);
  await t.post({ action: 'register', token: A, appVersion: '<script>' });
  assertEquals([...t.phones], [[A, null]]);
});

Deno.test('the daily limit stops sign-ups but never signing off; database errors stay private', async () => {
  const t = setup(1);
  await t.post({ action: 'register', token: A });
  assertEquals((await t.post({ action: 'register', token: B })).status, 429);
  assertEquals((await t.post({ action: 'unregister', token: A })).status, 200);
  const u = setup();
  u.breakDb();
  assertEquals(await u.post({ action: 'register', token: A }), { status: 503, body: { error: 'unavailable' } });
  assertEquals(u.log, ['db down: secret detail']);
});

Deno.test('announcement: the command is read strictly', () => {
  const text = ['--title', 'Hi', '--body', 'There'];
  assertEquals(parse(text), { do: 'preview', title: 'Hi', body: 'There', open: null });
  assertEquals(parse([...text, '--open', 'NLT', '--send']), { do: 'send', title: 'Hi', body: 'There', open: 'nlt' });
  assertEquals(parse(['--check']), { do: 'check' });
  const wrong = [
    [],
    ['--title', 'Hi', '--body', '--send'],
    ['--title', 'Hi', '--body', ' ', '--send'],
    [...text, '--open', 'ntl', '--send'],
    [...text, '--test', '--send'],
    [...text, '--sned'],
    ['--title', 'x'.repeat(51), '--body', 'There'],
    ['--title', 'Hi', '--body', 'x'.repeat(171)],
  ];
  for (const args of wrong) assertEquals(typeof parse(args), 'string', args.join(' '));
});

Deno.test('announcement: one message per phone, groups of 100, quotes kept safe', () => {
  const message = { title: 'a', body: 'b', data: {} };
  assertEquals(batches([], message), []);
  const many = Array.from({ length: 201 }, (_, i) => `t${i}`);
  assertEquals(batches([...many, 't0'], message).map((b) => b.length), [100, 100, 1]);
  assertEquals(literal("God's 'word'"), "'God''s ''word'''");
});

Deno.test('announcement: only sign-ups that are surely from another app are removed', () => {
  const answer = (details: Record<string, string[]>) => ({ errors: [{ code: 'PUSH_TOO_MANY_EXPERIENCE_IDS', details }] });
  assertEquals(strangers(answer({ '@shuttlementor/bible-friend': ['a', 'b'], '@x/y': ['c'] })), ['c']);
  assertEquals(strangers(answer({ '@renamed/app': ['a', 'b'], '@x/y': ['c'] })), []);
  assertEquals(strangers({ errors: [{ code: 'OTHER' }] }), []);
  assertEquals(strangers(null), []);
});

Deno.test('announcement: answers are matched to phones, and phones without the app are dropped', () => {
  assertEquals(
    readTickets(['a', 'b', 'c'], [
      { status: 'ok', id: '1' },
      { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } },
      { status: 'error', message: 'No key', details: { error: 'InvalidCredentials' } },
    ]),
    { accepted: [{ id: '1', token: 'a' }], gone: ['b'], errors: ['No key'] },
  );
  assertThrows(() => readTickets(['a', 'b'], [{ status: 'ok', id: '1' }]));
});
