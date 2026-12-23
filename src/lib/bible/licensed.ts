// Copyrighted versions (the NLT), served by our `bible` Edge Function to Premium readers. The server holds
// the API key and lists the versions on offer: an empty list (no key yet, or switched off) hides them here.
// iPhone and iPad only: the publisher's service has extra reporting rules for websites.
//
// The text stays in memory, is never stored, and never goes to the AI (see aiTextVersion in versions.ts).

import { Platform } from 'react-native';
import { create } from 'zustand';

import { supabase } from '@/lib/supabase';
import { useSubscriptionStore } from '@/store/subscription-store';

import type { Verse } from './types';
import type { VersionMeta } from './versions';

type LicensedInfo = { name: string; publisher: string; url: string; maxCopyVerses: number };

/** Versions this app knows how to show as licensed. The server decides which of them are offered. */
const LICENSED: Record<string, LicensedInfo> = {
  nlt: {
    name: 'New Living Translation',
    publisher: 'Tyndale House Publishers',
    url: 'https://www.tyndale.com',
    maxCopyVerses: 20,
  },
};

export const licensedInfo = (code: string): LicensedInfo | null =>
  Object.prototype.hasOwnProperty.call(LICENSED, code) ? LICENSED[code] : null;

/** Why a licensed chapter couldn't be shown. */
export type LicensedRefusal = 'auth_required' | 'paywall' | 'rate_limited' | 'unavailable';

export class LicensedTextError extends Error {
  readonly code: LicensedRefusal;
  constructor(code: LicensedRefusal) {
    super(`licensed text: ${code}`);
    this.name = 'LicensedTextError';
    this.code = code;
  }
}

async function refusalFrom(error: unknown): Promise<LicensedRefusal> {
  try {
    const body = await (error as { context: Response }).context.clone().json();
    if (['auth_required', 'paywall', 'rate_limited'].includes(body?.code)) return body.code;
  } catch {
    // No readable answer: a network problem.
  }
  return 'unavailable';
}

/** What the server offers; null until it has answered. */
export const useLicensedStore = create<{ offered: VersionMeta[] | null }>(() => ({ offered: null }));

/** True only when the server has answered and this version isn't on its list (not when it can't be asked). */
export const notOffered = (code: string, offered: VersionMeta[] | null = useLicensedStore.getState().offered): boolean =>
  licensedInfo(code) !== null && offered !== null && !offered.some((v) => v.code === code);

/** The licensed versions on offer right now. Empty off iOS, when switched off, or when the server can't be asked. */
export async function fetchLicensedVersions(fresh = false): Promise<VersionMeta[]> {
  if (Platform.OS !== 'ios') return [];
  const known = useLicensedStore.getState().offered;
  if (known && !fresh) return known;
  const ask = supabase.functions.invoke('bible', { body: { action: 'versions' } }).then(({ data, error }) => {
    if (error || !Array.isArray(data?.versions)) return [];
    const offered = (data.versions as VersionMeta[]).filter((v) => licensedInfo(v?.code) && v.name);
    useLicensedStore.setState({ offered });
    return offered;
  });
  // The version list must not wait on this.
  return Promise.race([ask.catch(() => []), new Promise<VersionMeta[]>((r) => setTimeout(() => r([]), 4000))]);
}

type LicensedChapter = { verses: Verse[]; copyright: string };
const CACHE_MS = 24 * 60 * 60 * 1000;
const chapters = new Map<string, { chapter: LicensedChapter; at: number }>();
const loading = new Map<string, Promise<LicensedChapter>>();

/** One chapter with its copyright notice. Throws LicensedTextError when this reader can't have it. */
export async function loadLicensedChapter(code: string, bookId: string, chapter: number): Promise<LicensedChapter> {
  try {
    return await load(code, bookId, chapter);
  } catch (e) {
    // Premium, or another try, must never be offered for a version we no longer have: check the list.
    // The answer is asked for without waiting: the reader gets the bundled text at once, and the note above it
    // follows useLicensedStore.
    if (e instanceof LicensedTextError) void fetchLicensedVersions(e.code === 'unavailable');
    throw e;
  }
}

async function load(code: string, bookId: string, chapter: number): Promise<LicensedChapter> {
  // Checked on every read, so text already in memory stops showing when Premium ends.
  if (!useSubscriptionStore.getState().isPremium) throw new LicensedTextError('paywall');
  const key = `${code}:${bookId}:${chapter}`;
  const hit = chapters.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.chapter;
  let request = loading.get(key);
  if (!request) {
    request = (async () => {
      const { data, error } = await supabase.functions.invoke('bible', {
        body: { action: 'chapter', version: code, bookId, chapter },
      });
      if (error) throw new LicensedTextError(await refusalFrom(error));
      if (!Array.isArray(data?.verses) || data.verses.length === 0) throw new LicensedTextError('unavailable');
      const loaded = data as LicensedChapter;
      chapters.set(key, { chapter: loaded, at: Date.now() });
      return loaded;
    })().finally(() => loading.delete(key));
    loading.set(key, request);
  }
  return request;
}

/** The notice of a chapter that is already loaded (shown under its text). */
export const licensedNotice = (code: string, bookId: string, chapter: number): string | null =>
  chapters.get(`${code}:${bookId}:${chapter}`)?.chapter.copyright ?? null;
