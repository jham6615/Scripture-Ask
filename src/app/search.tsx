import Ionicons from '@expo/vector-icons/Ionicons';
import { useRouter } from 'expo-router';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Fonts, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { DEFAULT_TRANSLATION, getBook, getBooks } from '@/lib/bible';
import { parseReference } from '@/lib/bible/reference';
import { useReaderStore } from '@/store/reader-store';
import { useVersionStore } from '@/store/versions-store';

const BOOKS = getBooks();

type BookResult = {
  id: string;
  /** Bundled English name — what the reader store and AI context expect. */
  name: string;
  /** Name in the active version's language (falls back to English). */
  displayName: string;
  chapters: number;
};

type Direct = { book: BookResult; chapter: number; verse: number | null };

/** Where a typed reference leads, or null when the book doesn't have that chapter. A verse the chapter doesn't have is left out. */
function directTarget(book: BookResult | undefined, chapter: number | null, verse: number | null): Direct | null {
  if (!book || chapter === null) return null;
  // Books with one chapter are usually cited by verse alone: "Jude 5".
  if (book.chapters === 1 && chapter > 1 && verse === null) return directTarget(book, 1, chapter);
  const verses = getBook(DEFAULT_TRANSLATION, book.id)?.chapters.find((c) => c.chapter === chapter)?.verses;
  if (!verses) return null;
  const hasVerse = verse !== null && verse >= 1 && verse <= verses[verses.length - 1].verse;
  return { book, chapter, verse: hasVerse ? verse : null };
}

const CHIP = 56;
const CHIP_STEP = CHIP + Spacing.two;

/** One book with its chapter chips. Draws only the chips near the screen: there are 1,189 in all. */
const BookRow = memo(function BookRow({ book, onPick }: { book: BookResult; onPick: (book: BookResult, chapter: number) => void }) {
  const theme = useTheme();
  const chapters = useMemo(() => Array.from({ length: book.chapters }, (_, i) => i + 1), [book.chapters]);
  return (
    <View style={styles.bookBlock}>
      <Text style={[styles.bookName, { color: theme.text, fontFamily: Fonts.serif }]}>{book.displayName}</Text>
      <FlatList
        horizontal
        data={chapters}
        keyExtractor={String}
        getItemLayout={(_, index) => ({ length: CHIP_STEP, offset: CHIP_STEP * index, index })}
        initialNumToRender={8}
        windowSize={5}
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item: chapter }) => (
          <Pressable
            onPress={() => onPick(book, chapter)}
            style={[styles.chip, { backgroundColor: theme.backgroundElement }]}
          >
            <Text style={[styles.chipText, { color: theme.text }]}>{chapter}</Text>
          </Pressable>
        )}
      />
    </View>
  );
});

/**
 * Bible navigation search (YouVersion-style): type a book name — in English or the active
 * version's language — and tap a chapter chip to jump. "John 3" and "John 3:16" get a direct
 * "Go to" row. This searches locations, not verse text.
 */
export default function SearchScreen() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const setPosition = useReaderStore((s) => s.setPosition);
  const openVerse = useReaderStore((s) => s.openVerse);
  const localizedNames = useVersionStore((s) => s.bookNames);

  // The box isn't given `value`: writing the text back while someone types fast lost letters on iPhone.
  const [query, setQuery] = useState('');
  const inputRef = useRef<TextInput>(null);
  const clear = () => {
    inputRef.current?.clear();
    setQuery('');
  };

  const close = useCallback(() => (router.canGoBack() ? router.back() : router.replace('/')), [router]);

  // Web: Esc closes, matching the pickers.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [close]);

  const { name: namePart, chapter: chapterPart, verse: versePart } = parseReference(query);

  // Kept apart from the filtering, so a book that still matches is the same object and its row isn't redrawn.
  const all = useMemo<BookResult[]>(
    () =>
      BOOKS.map((b, i) => ({
        id: b.id,
        name: b.name,
        displayName: localizedNames?.[i + 1] ?? b.name,
        chapters: b.chapters,
      })),
    [localizedNames],
  );
  const results = useMemo<BookResult[]>(() => {
    if (!namePart) return all;
    const matches = all.filter((b) => {
      const en = b.name.toLowerCase();
      const loc = b.displayName.toLowerCase();
      return en.includes(namePart) || loc.includes(namePart);
    });
    // Prefix matches first ("jo" ranks John above Elijah-containing books), canonical order within.
    const rank = (b: BookResult) =>
      b.name.toLowerCase().startsWith(namePart) || b.displayName.toLowerCase().startsWith(namePart) ? 0 : 1;
    return [...matches].sort((a, b) => rank(a) - rank(b));
  }, [namePart, all]);

  // "john 3" or "john 3:16" with a valid chapter for the top match → one-tap direct row.
  const direct = directTarget(results[0], chapterPart, versePart);

  const jump = useCallback(
    (book: BookResult, chapter: number, verse: number | null = null) => {
      const position = { bookId: book.id, bookName: book.name, chapter };
      if (verse === null) setPosition(position);
      else openVerse(position, verse);
      close();
    },
    [setPosition, openVerse, close],
  );

  return (
    <View style={[styles.container, { backgroundColor: theme.background, paddingTop: insets.top + Spacing.three }]}>
      <View style={styles.inner}>
        <View style={styles.searchRow}>
          <View style={[styles.searchBox, { backgroundColor: theme.backgroundElement }]}>
            <Ionicons name="search" size={16} color={theme.textSecondary} />
            <TextInput
              ref={inputRef}
              style={[styles.input, { color: theme.text }]}
              placeholder="Book or reference, e.g. John 3"
              placeholderTextColor={theme.textSecondary}
              onChangeText={setQuery}
              autoFocus
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
            />
            {query.length > 0 && (
              <Pressable onPress={clear} hitSlop={8} accessibilityLabel="Clear search">
                <Ionicons name="close-circle" size={18} color={theme.textSecondary} />
              </Pressable>
            )}
          </View>
          <Pressable onPress={close} hitSlop={8} accessibilityRole="button">
            <Text style={[styles.cancel, { color: theme.text }]}>Cancel</Text>
          </Pressable>
        </View>

        {direct && (
          <Pressable
            onPress={() => jump(direct.book, direct.chapter, direct.verse)}
            style={[styles.directRow, { backgroundColor: theme.backgroundElement }]}
          >
            <Text style={[styles.directText, { color: theme.text, fontFamily: Fonts.serif }]}>
              Go to {direct.book.displayName} {direct.chapter}
              {direct.verse === null ? '' : `:${direct.verse}`}
            </Text>
            <Text style={[styles.directChevron, { color: theme.textSecondary }]}>›</Text>
          </Pressable>
        )}

        <FlatList
          data={results}
          keyExtractor={(b) => b.id}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingBottom: insets.bottom + Spacing.six }}
          ListEmptyComponent={
            <Text style={[styles.empty, { color: theme.textSecondary }]}>No books match “{query}”.</Text>
          }
          renderItem={({ item }) => <BookRow book={item} onPick={jump} />}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, paddingHorizontal: Spacing.four },
  inner: { flex: 1, width: '100%', maxWidth: MaxContentWidth, alignSelf: 'center' },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.three, marginBottom: Spacing.three },
  searchBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    borderRadius: 22,
    paddingHorizontal: Spacing.three,
    height: 44,
  },
  input: { flex: 1, fontSize: 16, height: '100%' },
  cancel: { fontSize: 16, fontWeight: '600' },
  directRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 14,
    paddingHorizontal: Spacing.three,
    paddingVertical: Spacing.three,
    marginBottom: Spacing.two,
  },
  directText: { fontSize: 17, fontWeight: '700' },
  directChevron: { fontSize: 20 },
  bookBlock: { marginBottom: Spacing.four },
  bookName: { fontSize: 22, fontWeight: '700', marginBottom: Spacing.two },
  chip: { width: CHIP, height: CHIP, marginRight: Spacing.two, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  chipText: { fontSize: 18, fontWeight: '600' },
  empty: { fontSize: 15, textAlign: 'center', paddingTop: Spacing.five },
});
