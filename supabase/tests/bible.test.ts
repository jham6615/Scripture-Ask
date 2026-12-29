// Tests for supabase/functions/bible: splitting API.Bible chapters into verses, and who gets them.
// The sample chapters copy the shape of API.Bible's JSON with made-up words (no licensed text).
// Run: deno test --no-lock --no-prompt supabase/tests

import { assertEquals, assertThrows } from 'jsr:@std/assert@1';

import { parseChapter } from '../functions/bible/chapter.ts';
import { type BibleDeps, createBibleHandler, NLT } from '../functions/bible/handler.ts';

const text = (t: string) => ({ type: 'text', text: t });
const tag = (name: string, attrs: Record<string, string>, ...items: unknown[]) => ({ type: 'tag', name, attrs, items });
const para = (style: string, ...items: unknown[]) => tag('para', { style }, ...items);
const v = (number: string) => tag('verse', { number, style: 'v' }, text(number));

Deno.test('a psalm: title and section heading kept apart, poetry lines broken, small caps kept', () => {
  assertEquals(
    parseChapter([
      para('s1', text('A heading')),
      para('d', text('A title by someone.')),
      para('q1', v('1'), tag('char', { style: 'nd' }, text('LORD')), text(', first  line')),
      para('q2', text('second line;')),
      para('b'),
      para('q1', v('2'), text('Next verse.')),
    ]),
    [
      { verse: 1, text: 'LORD, first line\nsecond line;', heading: 'A heading\nA title by someone.' },
      { verse: 2, text: 'Next verse.', newLine: true },
    ],
  );
});

Deno.test('God’s name is written in capitals in verses and titles; an ordinary Lord is left alone', () => {
  const nd = (t: string) => tag('char', { style: 'nd' }, text(t));
  const sc = (t: string) => tag('char', { style: 'sc' }, text(t));
  assertEquals(
    parseChapter([
      para('d', text('A servant of the '), nd('Lord'), text('.')),
      para('q1', v('1'), text('The '), nd('Lord’s'), text(' word to my Lord: '), tag('char', { style: 'wj' }, nd('God')), text('.')),
      para('q1', v('2'), text('The '), sc('Lord'), text(', '), sc('Other words'), text(', '), v('3'), text('still the same.')),
    ]),
    [
      { verse: 1, text: 'The LORD’s word to my Lord: GOD.', heading: 'A servant of the LORD.' },
      { verse: 2, text: 'The LORD, Other words,', newLine: true },
      { verse: 3, text: 'still the same.' },
    ],
  );
});

Deno.test('a verse that carries on after a paragraph break, and a heading before the next verse', () => {
  assertEquals(
    parseChapter([
      para('p', v('7'), text('One.')),
      para('m', text('Two.')),
      para('s1', text('New section')),
      para('p', v('8'), text('Three.')),
    ]),
    [
      { verse: 7, text: 'One.\nTwo.' },
      { verse: 8, text: 'Three.', newLine: true, heading: 'New section' },
    ],
  );
});

Deno.test('a heading or speaker label inside a verse stays where it was printed', () => {
  assertEquals(
    parseChapter([
      para('sp', text('Speaker A')),
      para('q1', v('4'), text('first')),
      para('sp', text('Speaker B')),
      para('q1', text('second')),
      para('s1', text('Before five')),
      para('b', text(' ')),
      para('q1', text(' '), v('5'), text('five')),
      para('d', text('A closing note.')),
    ]),
    [
      { verse: 4, text: 'first\nSpeaker B\nsecond', heading: 'Speaker A' },
      { verse: 5, text: 'five\nA closing note.', newLine: true, heading: 'Before five' },
    ],
  );
});

Deno.test('merged verses keep their range; missing verses stay missing; split verses join', () => {
  assertEquals(
    parseChapter([
      para('p', v('19'), text('a'), v('20-21'), text('b'), v('23'), text('c'), v('24a'), text('d'), v('24b'), text(' e')),
    ]),
    [
      { verse: 19, text: 'a' },
      { verse: 20, text: 'b', verseEnd: 21 },
      { verse: 23, text: 'c' },
      { verse: 24, text: 'd e' },
    ],
  );
});

Deno.test('footnotes and acrostic letters never end up in a verse; unknown tags and tables keep their text', () => {
  const note = tag('note', { style: 'f' }, text('a footnote'));
  const got = parseChapter([
    para('q1', v('8'), text('Eight'), note, text('.')),
    para('qa', text('BETH')),
    para('q1', v('9'), tag('mystery', {}, text('Nine')), text('.')),
    tag('table', {}, tag('row', {}, tag('cell', {}, text('Tribe')), tag('cell', {}, text('100')))),
  ]);
  assertEquals(got, [
    { verse: 8, text: 'Eight.' },
    { verse: 9, text: 'Nine.\nTribe 100', newLine: true, heading: 'BETH' },
  ]);
});

Deno.test('anything that is not a chapter is an error, not an empty page', () => {
  assertThrows(() => parseChapter('<p>html</p>'));
  assertThrows(() => parseChapter([]));
  assertThrows(() => parseChapter([para('p', v('x'), text('?'))]));
});

const CHAPTER = { data: { content: [para('p', v('1'), text('Word.'))], copyright: '<p>© Someone</p>', verseCount: 1 } };

function setup(over: Partial<BibleDeps> = {}) {
  const log: string[] = [];
  const asked: { url: string; init: RequestInit }[] = [];
  const state = { used: 0, now: 0, reply: () => Response.json(CHAPTER) };
  const handle = createBibleHandler({
    apiKey: 'test-key',
    versions: [NLT],
    accountId: () => Promise.resolve('u1'),
    isPremium: () => Promise.resolve(true),
    consume: () => Promise.resolve(++state.used <= 5),
    refund: () => Promise.resolve(void state.used--),
    fetch: ((url: string, init: RequestInit) => {
      asked.push({ url, init });
      return Promise.resolve(state.reply());
    }) as unknown as typeof fetch,
    now: () => state.now,
    log: (m) => void log.push(m),
    ...over,
  });
  const post = async (body: unknown) => {
    const res = await handle(new Request('http://x', { method: 'POST', body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  return { post, log, asked, state };
}
const JOHN3 = { action: 'chapter', version: 'nlt', bookId: 'JHN', chapter: 3 };

Deno.test('Premium reader: verses with the copyright notice, key only in the header, second read from memory', async () => {
  const t = setup();
  const want = { status: 200, body: { verses: [{ verse: 1, text: 'Word.' }], copyright: '© Someone' } };
  assertEquals(await t.post(JOHN3), want);
  assertEquals(await t.post(JOHN3), want);
  assertEquals(t.asked.length, 1);
  assertEquals(t.asked[0].url.startsWith(`https://rest.api.bible/v1/bibles/${NLT.bibleId}/chapters/JHN.3?`), true);
  assertEquals(t.asked[0].url.includes('test-key'), false);
  assertEquals((t.asked[0].init.headers as Record<string, string>)['api-key'], 'test-key');
  t.state.now += 25 * 60 * 60 * 1000;
  await t.post(JOHN3);
  assertEquals(t.asked.length, 2); // a day later the text is fetched again
});

Deno.test('the version list is public, has no internal ids, and is empty without a key', async () => {
  const on = await setup({ accountId: () => Promise.resolve(null) }).post({ action: 'versions' });
  assertEquals(on.body.versions.map((x: { code: string }) => x.code), ['nlt']);
  assertEquals(JSON.stringify(on.body).includes(NLT.bibleId), false);
  const off = setup({ apiKey: undefined });
  assertEquals((await off.post({ action: 'versions' })).body, { versions: [] });
  assertEquals((await off.post(JOHN3)).body.code, 'unavailable');
  assertEquals(off.asked.length, 0);
});

Deno.test('signed out, not Premium, or over the daily limit: refused without asking API.Bible', async () => {
  for (const [over, status, code] of [
    [{ accountId: () => Promise.resolve(null) }, 401, 'auth_required'],
    [{ isPremium: () => Promise.resolve(false) }, 402, 'paywall'],
    [{ consume: () => Promise.resolve(false) }, 429, 'rate_limited'],
  ] as const) {
    const t = setup(over);
    const got = await t.post(JOHN3);
    assertEquals([got.status, got.body.code, t.asked.length], [status, code, 0]);
  }
});

Deno.test('an API.Bible error is refunded, logged, and not shown to the app', async () => {
  const t = setup();
  t.state.reply = () => Response.json({ message: 'Invalid API key' }, { status: 403 });
  const got = await t.post(JOHN3);
  assertEquals([got.status, got.body.code, t.state.used], [503, 'unavailable', 0]);
  assertEquals(JSON.stringify(got.body).includes('key'), false);
  assertEquals(t.log[0].includes('Invalid API key'), true);
});

Deno.test('only real chapters of real books can be asked for', async () => {
  const t = setup();
  for (const bad of [
    { bookId: 'JHN', chapter: 22 }, { bookId: 'JHN', chapter: 0 }, { bookId: 'JHN', chapter: 1.5 }, { bookId: 'JHN', chapter: '3' },
    { bookId: 'toString', chapter: 1 }, { bookId: '../x', chapter: 1 }, { bookId: 5, chapter: 1 },
  ]) assertEquals((await t.post({ ...JOHN3, ...bad })).status, 400);
  assertEquals((await t.post({ ...JOHN3, version: 'niv' })).body.code, 'unavailable');
  assertEquals((await t.post('nonsense')).status, 400);
  assertEquals(t.asked.length, 0);
});
