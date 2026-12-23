// Multi-version support. WEB is bundled (instant, offline), and so is the Berean Standard Bible (a book
// is loaded when it's opened). Copyrighted versions (the NLT) come from our own server, for Premium readers
// (licensed.ts). Every other version is fetched on demand from getbible.net (free, no key, ~117 public-domain
// translations across many languages) and cached in memory. Navigation uses the bundled canonical structure
// (66 books); a version only swaps the text, and any fetch failure falls back to the bundled WEB text so the
// reader never breaks.

import { BSB_BOOKS } from './data/bsb/_books';
import { getBook, getBooks } from './index';
import { fetchLicensedVersions, licensedInfo, loadLicensedChapter } from './licensed';
import type { Book, Verse } from './types';

const GETBIBLE = 'https://api.getbible.net/v2';

export type VersionMeta = {
  code: string;
  name: string;
  language: string; // BCP-47-ish code, e.g. "en"
  languageName: string; // display, e.g. "English"
  direction: 'ltr' | 'rtl';
  /** The publisher's notice. Licensed versions only. */
  copyright?: string;
};

// bookId -> getbible book number (1..66), derived lazily from the canonical bundled order.
let bookNumbers: Record<string, number> | null = null;
export function bookNumber(bookId: string): number | undefined {
  if (!bookNumbers) {
    bookNumbers = {};
    getBooks().forEach((b, i) => {
      bookNumbers![b.id] = i + 1;
    });
  }
  return bookNumbers[bookId];
}

/** Versions that ship with the app, so they work offline (WEB is also in getbible's catalog). */
export const BUNDLED_VERSIONS: VersionMeta[] = [
  { code: 'web', name: 'World English Bible', language: 'en', languageName: 'English', direction: 'ltr' },
  { code: 'bsb', name: 'Berean Standard Bible', language: 'en', languageName: 'English', direction: 'ltr' },
];

let catalog: VersionMeta[] | null = null;

const sortVersions = (list: VersionMeta[]) =>
  list.sort((a, b) => a.languageName.localeCompare(b.languageName) || a.name.localeCompare(b.name));

/** The list of available versions, sorted by language then name. */
export async function fetchVersions(): Promise<VersionMeta[]> {
  const [free, licensed] = await Promise.all([fetchFreeVersions(), fetchLicensedVersions()]);
  return licensed.length ? sortVersions([...free.filter((v) => !licensedInfo(v.code)), ...licensed]) : free;
}

/** getbible's catalog plus the bundled versions (cached after first load). */
async function fetchFreeVersions(): Promise<VersionMeta[]> {
  if (catalog) return catalog;
  const res = await fetch(`${GETBIBLE}/translations.json`);
  if (!res.ok) throw new Error(`Versions catalog ${res.status}`);
  const raw = (await res.json()) as Record<string, Record<string, string>>;
  const list = Object.values(raw)
    .filter((t) => t.abbreviation && t.translation)
    .map<VersionMeta>((t) => ({
      code: t.abbreviation,
      name: t.translation,
      language: t.lang || 'en',
      // `||` (not `??`) so an empty-string language name from the catalog falls back to "Other"
      // instead of creating a blank, unnamed language group.
      languageName: t.language || 'Other',
      direction: String(t.direction).toUpperCase() === 'RTL' ? 'rtl' : 'ltr',
    }));
  list.push(...BUNDLED_VERSIONS.filter((v) => !list.some((t) => t.code === v.code)));
  catalog = sortVersions(list);
  return list;
}

// Localized book names per version (e.g. valera 43 -> "Juan"), from /{code}/books.json.
const localizedNamesCache = new Map<string, Record<number, string>>();
// Resolved names per language, for versions whose own catalog data ships English names.
const languageNamesCache = new Map<string, Record<number, string> | null>();

/** True when the fetched names actually differ from the bundled English ones (some getbible
 *  datasets — e.g. koreankjv — carry English book names even for non-English translations). */
function looksLocalized(map: Record<number, string>): boolean {
  let differing = 0;
  let total = 0;
  getBooks().forEach((b, i) => {
    const name = map[i + 1];
    if (!name) return;
    total++;
    if (name.trim().toLowerCase() !== b.name.trim().toLowerCase()) differing++;
  });
  return total >= 33 && differing / total > 0.5;
}

/**
 * Book names in the version's own language, keyed by book number (1..66). Null for the bundled WEB
 * (English names ship with the app) or when the catalog has no data / the fetch fails — callers fall
 * back to the bundled English names.
 */
export async function fetchLocalizedBookNames(code: string): Promise<Record<number, string> | null> {
  if (code === 'web') return null;
  const cached = localizedNamesCache.get(code);
  if (cached) return cached;
  try {
    const res = await fetch(`${GETBIBLE}/${code}/books.json`);
    if (!res.ok) return null;
    const raw = (await res.json()) as Record<string, { nr?: number; name?: string }>;
    const map: Record<number, string> = {};
    for (const key of Object.keys(raw)) {
      const nr = Number(raw[key]?.nr ?? key);
      const name = raw[key]?.name;
      if (Number.isInteger(nr) && nr >= 1 && name) map[nr] = String(name);
    }
    if (Object.keys(map).length === 0) return null;
    localizedNamesCache.set(code, map);
    return map;
  } catch {
    return null;
  }
}

/**
 * Best-effort localized book names for a version. Uses the version's own books.json when it is
 * genuinely localized; otherwise borrows names from a sibling version of the same language
 * (koreankjv ships "Genesis"/"John" while korean ships "창세기"/"요한복음" — the reader should see
 * Korean either way). Null means: stick with the bundled English names.
 */
export async function resolveLocalizedBookNames(code: string): Promise<Record<number, string> | null> {
  if (code === 'web' || licensedInfo(code) || BUNDLED_VERSIONS.some((v) => v.code === code)) return null;
  const own = await fetchLocalizedBookNames(code);
  if (own && looksLocalized(own)) return own;

  try {
    const catalog = await fetchVersions();
    const lang = catalog.find((v) => v.code === code)?.language;
    // English versions are already covered by the bundled names.
    if (!lang || lang === 'en' || lang.startsWith('en-')) return null;
    if (languageNamesCache.has(lang)) return languageNamesCache.get(lang) ?? null;
    const siblings = catalog.filter((v) => v.language === lang && v.code !== code).slice(0, 4);
    for (const sibling of siblings) {
      const names = await fetchLocalizedBookNames(sibling.code);
      if (names && looksLocalized(names)) {
        languageNamesCache.set(lang, names);
        return names;
      }
    }
    languageNamesCache.set(lang, null);
    return null;
  } catch {
    return null;
  }
}

type CachedChapter = { chapter: number; verses: Verse[] };
const bookCache = new Map<string, CachedChapter[]>(); // `${code}:${bookId}` -> chapters

/**
 * Verses for one chapter in the given version. WEB and BSB come from the app itself; others are
 * fetched + cached.
 */
export async function loadChapterVerses(code: string, bookId: string, chapterNum: number): Promise<Verse[]> {
  if (code === 'web') {
    const ch = getBook('web', bookId)?.chapters.find((c) => c.chapter === chapterNum);
    return ch?.verses ?? [];
  }
  if (licensedInfo(code)) return (await loadLicensedChapter(code, bookId, chapterNum)).verses;

  const key = `${code}:${bookId}`;
  let chapters = bookCache.get(key);
  if (!chapters && code === 'bsb') {
    const load = BSB_BOOKS[bookId];
    if (!load) throw new Error(`Unknown book ${bookId}`);
    chapters = ((await load()).default as Book).chapters;
    bookCache.set(key, chapters);
  }
  if (!chapters) {
    const nr = bookNumber(bookId);
    if (!nr) throw new Error(`Unknown book ${bookId}`);
    const res = await fetch(`${GETBIBLE}/${code}/${nr}.json`);
    if (res.status === 404) return []; // this version doesn't have the book (some are New Testament only)
    if (!res.ok) throw new Error(`${code} ${bookId} ${res.status}`);
    const raw = await res.json();
    chapters = (raw.chapters ?? []).map((c: { chapter: number; verses?: { verse: number; text: string }[] }) => ({
      chapter: c.chapter,
      verses: (c.verses ?? []).map((v) => ({ verse: v.verse, text: String(v.text).trim() })),
    }));
    bookCache.set(key, chapters as CachedChapter[]);
  }
  return chapters!.find((c) => c.chapter === chapterNum)?.verses ?? [];
}

/**
 * The version whose text may go to the AI while the reader has `code` open. Only text that ships with the
 * app and is free to use this way (WEB, BSB) is ever sent; for any other version the AI gets the WEB text.
 * Publishers such as Tyndale (NLT) don't allow their text in AI prompts.
 */
export function aiTextVersion(code: string): 'web' | 'bsb' {
  return code === 'bsb' ? 'bsb' : 'web';
}

/**
 * Verses already in memory for a chapter (WEB always is; another version once the reader has opened that
 * book), or null. For callers that can't wait for a load.
 */
export function loadedChapterVerses(code: string, bookId: string, chapterNum: number): Verse[] | null {
  const chapters = code === 'web' ? getBook('web', bookId)?.chapters : bookCache.get(`${code}:${bookId}`);
  return chapters?.find((c) => c.chapter === chapterNum)?.verses ?? null;
}
