// Reads what's typed in the search box as a Bible reference. Pure, so it is easy to test
// (scripts/test-reference.mjs).

export type ParsedReference = {
  /** The book part, lowercase: "romans", "1 john". The whole text when there is no number. */
  name: string;
  chapter: number | null;
  verse: number | null;
};

// "john 3", "john 3:16", "dan. 2.4", "1 john 4 8", "romans 8:28-30" (the first verse counts). The book part
// ends in something that isn't a digit, so "1" and "1 john" stay book names. "：" is the full-width colon
// of Chinese and Japanese keyboards. An unfinished "john 3:" or "john 3:16-" is read as far as it goes.
const REFERENCE = /^(.*?[^\d\s.:：])[\s.]*(\d{1,3})(?:\s*[:：.]\s*|\s+|$)(?:(\d{1,3})\s*(?:[-–—]\s*\d{0,3})?)?$/;

export function parseReference(text: string): ParsedReference {
  const q = text.trim().toLowerCase();
  const m = q.match(REFERENCE);
  if (!m) return { name: q, chapter: null, verse: null };
  return { name: m[1].trim(), chapter: Number(m[2]), verse: m[3] ? Number(m[3]) : null };
}
