import { aiTextVersion, loadedChapterVerses } from '@/lib/bible/versions';
import type { Selection } from '@/store/selection-store';
import { useVersionStore } from '@/store/versions-store';

export function formatReference(selection: Selection): string {
  const sorted = [...selection.verses].sort((a, b) => a - b);
  const { bookName, chapter } = selection;
  if (sorted.length === 1) return `${bookName} ${chapter}:${sorted[0]}`;
  const contiguous = sorted.every((v, i) => i === 0 || v === sorted[i - 1] + 1);
  if (contiguous) return `${bookName} ${chapter}:${sorted[0]}–${sorted[sorted.length - 1]}`;
  return `${bookName} ${chapter} · ${sorted.length} verses`;
}

/** For question text: like formatReference, but verses that aren't next to each other are listed ("John 3:1, 3"). */
export function questionReference(selection: Selection): string {
  const sorted = [...selection.verses].sort((a, b) => a - b);
  const contiguous = sorted.every((v, i) => i === 0 || v === sorted[i - 1] + 1);
  return contiguous ? formatReference(selection) : `${selection.bookName} ${selection.chapter}:${sorted.join(', ')}`;
}

/** The selected verses as the AI gets them, and which version that text is from (see aiTextVersion). */
function aiPassage(selection: Selection): { text: string; version: string } {
  const pick = (version: string) =>
    (loadedChapterVerses(version, selection.bookId, selection.chapter) ?? [])
      .filter((v) => selection.verses.includes(v.verse))
      .map((v) => `${v.verse} ${v.text}`)
      .join(' ');
  const version = aiTextVersion(useVersionStore.getState().code);
  const text = pick(version);
  return text ? { text, version } : { text: pick('web'), version: 'web' };
}

export function selectedText(selection: Selection): string {
  return aiPassage(selection).text;
}

/** Ties a question to the selected passage (display stays the raw question). */
export function buildQuestionPrompt(selection: Selection, question: string): string {
  const ref = formatReference(selection);
  const { text, version } = aiPassage(selection);
  return `${question}\n\nIn reference to ${ref} (${version.toUpperCase()}):\n"${text}"`;
}

/**
 * Ties a question to the open chapter when no verses are selected. The chat may still hold an earlier
 * conversation about another passage (the last one comes back on launch), and without this "Who wrote this?"
 * on Psalm 119 was answered about that one.
 */
export function buildChapterPrompt(bookName: string, chapter: number, question: string): string {
  return `${question}\n\nIn reference to ${bookName} ${chapter}, the chapter I have open now.`;
}
