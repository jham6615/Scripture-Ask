// Turns an API.Bible chapter (content-type=json) into the app's verses. Pure, so it can be tested without
// a key (see supabase/tests/bible.test.ts).
//
// The text must reach the reader unchanged (API.Bible's terms forbid altering it), so this only splits it
// into verses and tidies spacing: poetry and paragraph breaks become line breaks, section headings and
// psalm titles are kept apart as `heading`, and footnotes are skipped (we don't ask for them either). A
// heading printed in the middle of a verse stays there, on its own line.

export type ChapterVerse = {
  verse: number;
  /** Last verse of a merged range: the NLT prints Numbers 1:20-21 as one block. */
  verseEnd?: number;
  text: string;
  /** Section heading or psalm title printed above this verse. */
  heading?: string;
};

type Node = { type?: string; name?: string; text?: string; attrs?: Record<string, string>; items?: Node[] };

// USFM paragraph styles that are titles, headings or reference lines, not verse text. `d` is a psalm title;
// `qa` an acrostic letter, which API.Bible tags with the neighbouring verse's id.
const HEADING = /^(s\d?|ms\d?|mr|r|sr|sp|sd\d?|d|qa|cl|cp|cd|mt\w*|is\d?|imt\w*)$/;

const tidy = (s: string) =>
  s
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();

const plainText = (nodes: Node[] = []): string =>
  nodes.map((n) => (n.name === 'note' ? '' : n.type === 'text' ? (n.text ?? '') : plainText(n.items))).join('');

export function parseChapter(content: unknown): ChapterVerse[] {
  if (!Array.isArray(content)) throw new Error('unexpected chapter format');
  const verses: ChapterVerse[] = [];
  let current: ChapterVerse | null = null;
  let heading = '';

  const walk = (nodes: Node[] = []) => {
    for (const n of nodes) {
      if (n.name === 'note' || n.name === 'chapter') continue;
      if (n.name === 'verse') {
        const m = /^(\d+)[a-z]?(?:\s*[-–,]\s*(\d+)[a-z]?)?$/.exec(n.attrs?.number ?? '');
        if (!m) throw new Error(`unreadable verse number "${n.attrs?.number}"`);
        const verse = Number(m[1]);
        // A verse printed in two parts (4a, 4b) carries on as one.
        if (current?.verse === verse) continue;
        current = { verse, text: '' };
        if (m[2] && Number(m[2]) > verse) current.verseEnd = Number(m[2]);
        if (heading) current.heading = tidy(heading);
        heading = '';
        verses.push(current);
      } else if (n.type === 'text') {
        // A heading followed by more of the same verse belongs right here, not above the next verse.
        if (current && heading && (n.text ?? '').trim()) {
          current.text += `${heading}\n`;
          heading = '';
        }
        if (current) current.text += n.text ?? '';
        else if ((n.text ?? '').trim()) heading += `\n${n.text}`; // text before verse 1: never drop it
      } else {
        // Table cells and rows have no spacing of their own.
        if (current && (n.name === 'cell' || n.name === 'row')) current.text += n.name === 'row' ? '\n' : ' ';
        walk(n.items);
      }
    }
  };

  for (const block of content as Node[]) {
    if (HEADING.test(block.attrs?.style ?? '')) {
      heading += `\n${plainText(block.items)}`;
      continue;
    }
    if (current) (current as ChapterVerse).text += '\n';
    walk([block]);
  }
  // A title-like line after the last verse: keep it.
  if (heading && current) (current as ChapterVerse).text += heading;
  for (const v of verses) v.text = tidy(v.text);
  const complete = verses.filter((v) => v.text);
  if (complete.length === 0) throw new Error('chapter has no verses');
  return complete;
}
