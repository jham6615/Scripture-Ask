import { create } from 'zustand';

export type Selection = {
  bookId: string;
  bookName: string;
  chapter: number;
  verses: number[]; // sorted verse numbers within the chapter
};

/** `verses` is one verse, or the whole range where a version prints several as one block. */
type ToggleArgs = { bookId: string; bookName: string; chapter: number; verses: number[] };

type SelectionState = {
  selection: Selection | null;
  toggleVerse: (args: ToggleArgs) => void;
  clear: () => void;
};

export const useSelectionStore = create<SelectionState>((set) => ({
  selection: null,
  toggleVerse: ({ bookId, bookName, chapter, verses: tapped }) =>
    set((state) => {
      const cur = state.selection;
      // Selecting in a different book/chapter starts a fresh selection.
      if (!cur || cur.bookId !== bookId || cur.chapter !== chapter) {
        return { selection: { bookId, bookName, chapter, verses: tapped } };
      }
      const has = cur.verses.some((v) => tapped.includes(v));
      const others = cur.verses.filter((v) => !tapped.includes(v));
      const verses = has ? others : [...others, ...tapped].sort((a, b) => a - b);
      return { selection: verses.length ? { ...cur, verses } : null };
    }),
  clear: () => set({ selection: null }),
}));
