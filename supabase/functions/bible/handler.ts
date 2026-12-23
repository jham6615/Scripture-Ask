// Licensed Bible versions (the NLT), served to Premium readers of the app. Kept apart from index.ts so it
// can be tested without a live project (see supabase/tests/bible.test.ts).
//
// The text belongs to its publisher and comes from API.Bible. Their terms shape this file:
//   - the API key stays on the server, and only this app's own Premium readers get text (no open mirror);
//   - every chapter travels with its copyright notice;
//   - the text is never sent to an AI model (the app sends the AI the World English Bible instead);
//   - text is kept for a day at most, in memory only.
//
// POST { action: 'versions' }                         → { versions } (empty when switched off)
// POST { action: 'chapter', version, bookId, chapter } → { verses, copyright }
// Refusals: { code, error } with code auth_required, paywall, rate_limited or unavailable.

import { type ChapterVerse, parseChapter } from './chapter.ts';

export type LicensedVersion = {
  code: string;
  name: string;
  language: string;
  languageName: string;
  direction: 'ltr';
  /** API.Bible's id for this version. Not sent to the app. */
  bibleId: string;
  /** For the app's copyright page, and under a chapter if API.Bible sends one without its notice. */
  copyright: string;
};

export const NLT: LicensedVersion = {
  code: 'nlt',
  name: 'New Living Translation',
  language: 'en',
  languageName: 'English',
  direction: 'ltr',
  bibleId: 'd6e14a625393b4da-01',
  copyright:
    'Holy Bible, New Living Translation, copyright © 1996, 2004, 2015 by Tyndale House Foundation. Used by permission of Tyndale House Publishers. All rights reserved.',
};

const CHAPTERS: Record<string, number> = {
  GEN: 50, EXO: 40, LEV: 27, NUM: 36, DEU: 34, JOS: 24, JDG: 21, RUT: 4, '1SA': 31, '2SA': 24, '1KI': 22,
  '2KI': 25, '1CH': 29, '2CH': 36, EZR: 10, NEH: 13, EST: 10, JOB: 42, PSA: 150, PRO: 31, ECC: 12, SNG: 8,
  ISA: 66, JER: 52, LAM: 5, EZK: 48, DAN: 12, HOS: 14, JOL: 3, AMO: 9, OBA: 1, JON: 4, MIC: 7, NAM: 3,
  HAB: 3, ZEP: 3, HAG: 2, ZEC: 14, MAL: 4, MAT: 28, MRK: 16, LUK: 24, JHN: 21, ACT: 28, ROM: 16, '1CO': 16,
  '2CO': 13, GAL: 6, EPH: 6, PHP: 4, COL: 4, '1TH': 5, '2TH': 3, '1TI': 6, '2TI': 4, TIT: 3, PHM: 1, HEB: 13,
  JAS: 5, '1PE': 5, '2PE': 3, '1JN': 5, '2JN': 1, '3JN': 1, JUD: 1, REV: 22,
};

export type BibleDeps = {
  /** API.Bible key, or undefined when licensed versions are switched off. */
  apiKey: string | undefined;
  versions: LicensedVersion[];
  /** The signed-in account behind the request, or null (signed out, anonymous or invalid). */
  accountId(req: Request): Promise<string | null>;
  isPremium(userId: string): Promise<boolean>;
  /** Take one unit of today's chapter allowance; false when it's used up. */
  consume(userId: string): Promise<boolean>;
  refund(userId: string): Promise<void>;
  fetch: typeof fetch;
  now(): number;
  log(message: string): void;
};

type Chapter = { verses: ChapterVerse[]; copyright: string };

const API = 'https://rest.api.bible/v1';
const CACHE_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX = 300;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { ...cors, 'Cache-Control': 'no-store' } });
const refuse = (status: number, code: string, error: string) => json({ code, error }, status);

const unavailable = () => refuse(503, 'unavailable', 'This version isn’t available right now.');

/** The notice as plain text (API.Bible's can contain HTML). */
const plainNotice = (value: unknown): string =>
  typeof value === 'string' ? value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : '';

export function createBibleHandler(deps: BibleDeps) {
  const cache = new Map<string, { chapter: Chapter; at: number }>();

  async function load(version: LicensedVersion, chapterId: string): Promise<Chapter> {
    const cacheKey = `${version.code}:${chapterId}`;
    const hit = cache.get(cacheKey);
    if (hit && deps.now() - hit.at < CACHE_MS) return hit.chapter;
    const params = new URLSearchParams({
      'content-type': 'json',
      'include-titles': 'true',
      'include-notes': 'false',
      'include-chapter-numbers': 'false',
      'include-verse-numbers': 'true',
      'include-verse-spans': 'false',
    });
    const res = await deps.fetch(`${API}/bibles/${version.bibleId}/chapters/${chapterId}?${params}`, {
      headers: { 'api-key': deps.apiKey! },
      redirect: 'error', // never carry the key to another host
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`API.Bible ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const { data } = (await res.json()) as { data?: { content?: unknown; copyright?: unknown; verseCount?: number } };
    const verses = parseChapter(data?.content);
    const counted = verses.reduce((n, v) => n + (v.verseEnd ? v.verseEnd - v.verse + 1 : 1), 0);
    if (data?.verseCount && data.verseCount !== verses.length && data.verseCount !== counted) {
      deps.log(`${cacheKey}: read ${verses.length} verses, API.Bible says ${data.verseCount}`);
    }
    const chapter = { verses, copyright: plainNotice(data?.copyright) || version.copyright };
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
    cache.delete(cacheKey);
    cache.set(cacheKey, { chapter, at: deps.now() });
    return chapter;
  }

  return async function handle(req: Request): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
    if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
    const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const offered = deps.apiKey ? deps.versions : [];

    if (body.action === 'versions') {
      return json({
        versions: offered.map(({ code, name, language, languageName, direction, copyright }) => ({
          code, name, language, languageName, direction, copyright,
        })),
      });
    }
    if (body.action !== 'chapter') return json({ error: "action must be 'versions' or 'chapter'" }, 400);

    const { bookId, chapter } = body;
    const last = typeof bookId === 'string' && Object.hasOwn(CHAPTERS, bookId) ? CHAPTERS[bookId] : 0;
    if (!Number.isInteger(chapter) || (chapter as number) < 1 || (chapter as number) > last) {
      return json({ error: 'unknown book or chapter' }, 400);
    }
    const version = offered.find((v) => v.code === body.version);
    if (!version) return unavailable();

    let charged: string | null = null;
    try {
      const userId = await deps.accountId(req);
      if (!userId) return refuse(401, 'auth_required', 'Please sign in to read this version.');
      if (!(await deps.isPremium(userId))) return refuse(402, 'paywall', 'This version is part of Premium.');
      if (!(await deps.consume(userId))) {
        return refuse(429, 'rate_limited', 'You have reached today’s limit for this version. Please try again tomorrow.');
      }
      charged = userId;
      return json(await load(version, `${bookId}.${chapter}`));
    } catch (e) {
      if (charged) await deps.refund(charged).catch(() => {});
      // Details (which can name the plan or key problem) go to the log, not to the app.
      deps.log(`${version.code} ${bookId}.${chapter}: ${e instanceof Error ? e.message : e}`);
      return unavailable();
    }
  };
}
