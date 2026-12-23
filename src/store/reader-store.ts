import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import { DEFAULT_TRANSLATION, getBook } from '@/lib/bible';

export type ReaderPosition = {
  bookId: string;
  bookName: string;
  chapter: number;
};

type ReaderState = ReaderPosition & {
  /** True once the saved place has been read. The reader waits for it, so it never opens at John 1 first. */
  loaded: boolean;
  /** A verse to bring into view in the open chapter (from search). The chapter page clears it when done. */
  targetVerse: number | null;
  hydrate: () => void;
  setPosition: (position: ReaderPosition) => void;
  openVerse: (position: ReaderPosition, verse: number) => void;
  clearTargetVerse: () => void;
};

const STORAGE_KEY = 'bf:position';

/** The saved place, or null when there is none or it isn't a chapter we have. */
function parsePosition(raw: string | null): ReaderPosition | null {
  if (!raw) return null;
  try {
    const { bookId, chapter } = JSON.parse(raw) as { bookId: string; chapter: number };
    const book = getBook(DEFAULT_TRANSLATION, bookId);
    if (!book?.chapters.some((c) => c.chapter === chapter)) return null;
    return { bookId: book.id, bookName: book.name, chapter };
  } catch {
    return null;
  }
}

const save = ({ bookId, chapter }: ReaderPosition) =>
  AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ bookId, chapter })).catch(() => {});

export const useReaderStore = create<ReaderState>((set, get) => ({
  bookId: 'JHN',
  bookName: 'John',
  chapter: 1,
  loaded: false,
  targetVerse: null,

  hydrate: () => {
    // A place chosen before the read finished wins over the saved one.
    const finish = (saved: ReaderPosition | null) => set((s) => (s.loaded ? s : { ...saved, loaded: true }));
    AsyncStorage.getItem(STORAGE_KEY)
      .then((raw) => finish(parsePosition(raw)))
      .catch(() => finish(null));
    setTimeout(() => finish(null), 1500); // never keep the reader waiting on storage
  },

  setPosition: (position) => {
    const { bookId, chapter } = get();
    const moved = position.bookId !== bookId || position.chapter !== chapter;
    set({ ...position, loaded: true, ...(moved && { targetVerse: null }) });
    if (moved) void save(position);
  },
  openVerse: (position, verse) => {
    get().setPosition(position);
    set({ targetVerse: verse });
  },
  clearTargetVerse: () => set({ targetVerse: null }),
}));
