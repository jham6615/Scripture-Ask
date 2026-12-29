import { useRouter } from 'expo-router';
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { Fonts, HighlightPalette, MaxContentWidth, Spacing } from '@/constants/theme';
import { useAuth } from '@/features/auth/auth-context';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useTheme } from '@/hooks/use-theme';
import type { Note } from '@/lib/annotations';
import type { Chapter, Verse } from '@/lib/bible';
import { licensedInfo, licensedNotice, LicensedTextError, notOffered, useLicensedStore } from '@/lib/bible/licensed';
import { loadChapterVerses } from '@/lib/bible/versions';
import { refreshPremium } from '@/lib/revenuecat';
import { chapterKey, useAnnotationsStore } from '@/store/annotations-store';
import { useNoteEditorStore } from '@/store/note-editor-store';
import { useReaderStore } from '@/store/reader-store';
import { useSelectionStore } from '@/store/selection-store';
import { READER_FONT_SIZES, useSettingsStore } from '@/store/settings-store';
import { useSubscriptionStore } from '@/store/subscription-store';
import { useVersionStore } from '@/store/versions-store';

/** Why the World English Bible is showing instead of the version the reader picked. */
type Fallback = 'premium' | 'activating' | 'signin' | 'limit' | 'gone' | 'missing' | 'failed';

async function fallbackFor(err: unknown): Promise<Fallback> {
  if (!(err instanceof LicensedTextError)) return 'failed';
  switch (err.code) {
    case 'paywall':
      // The server refused someone the app has down as Premium: check again before selling it to them.
      if (!useSubscriptionStore.getState().isPremium) return 'premium';
      return (await refreshPremium()) ? 'activating' : 'premium';
    case 'auth_required':
      return 'signin';
    case 'rate_limited':
      return 'limit';
    default:
      return 'failed';
  }
}

/** What the note above the chapter says, and the link at its end (none when there is nothing to do). */
const FALLBACKS: Record<Fallback, { text: (version: string) => string; link?: string }> = {
  premium: { text: (v) => `The ${v} is part of Premium.`, link: 'See Premium' },
  activating: { text: () => 'Your Premium is still being activated.', link: 'Try again' },
  signin: { text: (v) => `Sign in to read the ${v}.`, link: 'Sign in' },
  limit: { text: (v) => `You’ve reached today’s limit for the ${v}.` },
  gone: { text: (v) => `The ${v} is no longer available.` },
  missing: { text: (v) => `${v} doesn’t include this chapter.` },
  failed: { text: (v) => `This chapter didn’t load in your version (${v}).`, link: 'Try again' },
};

const verseLabel = (v: Verse) => `${v.verseEnd ? `${v.verse}–${v.verseEnd}` : v.verse}\u00a0`;
/** What goes above a verse: its heading, or just a line break where the version starts a new line. */
const leadText = (v: Verse, first: boolean) => {
  if (v.heading) return `${first ? '' : '\n\n'}${v.heading}\n`;
  return v.newLine && !first ? '\n' : '';
};

type TextLine = { text: string; y: number };

/**
 * How far down the chapter's text the verse at `index` starts (iOS and Android). A verse is a run of text,
 * not a view, so it can't be measured: count characters up to it and find the line they end on. Note marks
 * (✎) aren't counted, which can only be off by a line in a chapter with many notes.
 */
function verseTop(verses: Verse[], index: number, lines: TextLine[]): number | null {
  let start = leadText(verses[index], index === 0).length;
  for (let i = 0; i < index; i++) {
    const v = verses[i];
    start += leadText(v, i === 0).length + verseLabel(v).length + v.text.length + 2;
  }
  let end = 0;
  for (const line of lines) {
    end += line.text.length;
    if (start < end) return line.y;
  }
  return null;
}

/** How long a verse opened from search stays shaded. */
const FLASH_MS = 2500;

type Props = {
  chapter: Chapter;
  width: number;
  /** Explicit height of the page — required so the inner ScrollView has a bounded container to
   *  scroll within. On web, a ScrollView without an explicit parent height expands to its full
   *  content height, making vertical scrolling impossible. */
  pageHeight: number;
  bottomInset: number;
  bookId: string;
  bookName: string;
  /** 'sheet' = mobile bottom-sheet layout (lift selected verses + reposition on keyboard).
   *  'column' = desktop split-pane (no sheet to lift above, no on-screen keyboard chasing). */
  mode: 'sheet' | 'column';
};

export function ChapterPage({ chapter, width, pageHeight, bottomInset, bookId, bookName, mode }: Props) {
  const theme = useTheme();
  const { height } = useWindowDimensions();
  const selection = useSelectionStore((s) => s.selection);
  const toggleVerse = useSelectionStore((s) => s.toggleVerse);
  const version = useVersionStore((s) => s.code);
  const versionName = useVersionStore((s) => s.name);
  const router = useRouter();
  const licensed = licensedInfo(version);
  // A licensed version loads (or locks) again when Premium or the account changes; others don't depend on it.
  const isPremium = useSubscriptionStore((s) => s.isPremium);
  const accountId = useAuth().session?.user.id ?? '';
  const access = licensed ? `${isPremium}:${accountId}` : '';
  const offered = useLicensedStore((s) => s.offered);
  const isSheet = mode === 'sheet';

  // Reader text size from the Aa display panel. Line height and verse-number size keep the
  // original 19pt proportions (32/19 and 12/19) at every step.
  const fontIndex = useSettingsStore((s) => s.fontIndex);
  const fontSize = READER_FONT_SIZES[fontIndex] ?? 19;
  const lineHeight = Math.round(fontSize * (32 / 19));
  const verseNumSize = Math.max(10, Math.round(fontSize * (12 / 19)));

  // The user's highlights + notes for this chapter (empty until signed in).
  const isDark = useColorScheme() === 'dark';
  const annotations = useAnnotationsStore((s) => s.chapters[chapterKey(bookId, chapter.chapter)]);
  const loadAnnotations = useAnnotationsStore((s) => s.loadChapter);
  const annotationsRefreshKey = useAnnotationsStore((s) => s.refreshKey);
  const openNoteEditor = useNoteEditorStore((s) => s.open);

  // refreshKey bumps on sign-in/out so the chapter refetches under the new account.
  useEffect(() => {
    loadAnnotations(bookId, chapter.chapter);
  }, [bookId, chapter.chapter, annotationsRefreshKey, loadAnnotations]);

  // ✎ marker on the first verse of each noted range.
  const noteByFirstVerse = useMemo(() => {
    const m = new Map<number, Note>();
    for (const n of annotations?.notes ?? []) {
      if (n.verses.length) m.set(Math.min(...n.verses), n);
    }
    return m;
  }, [annotations?.notes]);

  const [verses, setVerses] = useState<Verse[]>(version === 'web' ? chapter.verses : []);
  const [loading, setLoading] = useState(version !== 'web');
  const [reason, setFallback] = useState<Fallback | null>(null);
  const fallback =
    reason && reason !== 'limit' && notOffered(version, offered)
      ? 'gone'
      : reason === 'signin' && accountId
        ? 'failed' // signed in, so the server had a hiccup: asking them to sign in would lead nowhere
        : reason;
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  // Load the active version's text for this chapter (WEB is bundled; others fetch + cache, falling
  // back to the bundled WEB text, with a note saying so, if that fails).
  useEffect(() => {
    let cancelled = false;
    setFallback(null);
    setNotice(null);
    if (version === 'web') {
      setVerses(chapter.verses);
      setLoading(false);
      return;
    }
    setLoading(true);
    loadChapterVerses(version, bookId, chapter.chapter)
      .then((vs) => {
        if (cancelled) return;
        setVerses(vs.length ? vs : chapter.verses);
        if (vs.length) setNotice(licensedNotice(version, bookId, chapter.chapter));
        else setFallback('missing'); // e.g. a New Testament-only version opened in the Old Testament
        setLoading(false);
      })
      .catch(async (err: unknown) => {
        const why = await fallbackFor(err);
        if (cancelled) return;
        setVerses(chapter.verses);
        setFallback(why);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [version, bookId, chapter, access, attempt]);

  const selectedVerses =
    selection && selection.bookId === bookId && selection.chapter === chapter.chapter
      ? selection.verses
      : [];
  const ownsSelection = selectedVerses.length > 0;

  const scrollRef = useRef<ScrollView>(null);
  const scrollY = useRef(0);
  // Screen Y + scroll offset captured when a verse is tapped, so we can later lift it above the sheet.
  const anchor = useRef<{ pageY: number; scrollY: number } | null>(null);

  // When the keyboard rises (the reader starts typing), scroll the selected verse up so the floating sheet
  // doesn't cover it. Only the chapter that owns the selection subscribes — and only in sheet mode
  // (in column mode the chat input lives off to the side, so the reader must stay put).
  useEffect(() => {
    if (!isSheet || !ownsSelection) return;
    const evt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const sub = Keyboard.addListener(evt, () => {
      const a = anchor.current;
      if (!a) return;
      const currentVerseY = a.pageY - (scrollY.current - a.scrollY);
      if (currentVerseY <= height * 0.4) return; // already above where the sheet will sit
      // Park the tapped point in the upper third: visible above the sheet, but not jammed off the top.
      const targetY = height * 0.3;
      scrollRef.current?.scrollTo({ y: Math.max(0, a.pageY + a.scrollY - targetY), animated: true });
    });
    return () => sub.remove();
  }, [isSheet, ownsSelection, height]);

  // A verse opened from search: scroll it into the upper part of the page and shade it for a moment.
  const targetVerse = useReaderStore((s) =>
    s.bookId === bookId && s.chapter === chapter.chapter ? s.targetVerse : null,
  );
  const [flash, setFlash] = useState<number | null>(null);
  const targetRef = useRef<Text>(null);
  const textTop = useRef<number | null>(null);
  const textLines = useRef<{ verses: Verse[]; lines: TextLine[] } | null>(null);
  const targetIndex =
    targetVerse === null ? -1 : verses.findIndex((v) => v.verse <= targetVerse && targetVerse <= (v.verseEnd ?? v.verse));

  /** Runs when the target, the text or its measurements change; does nothing until all of them are there. */
  const showTarget = () => {
    if (targetVerse === null || loading || verses.length === 0) return;
    let top: number | null = null;
    if (targetIndex >= 0) {
      if (Platform.OS === 'web') {
        const verse = targetRef.current as unknown as HTMLElement | null;
        const page = scrollRef.current?.getScrollableNode() as unknown as HTMLElement | undefined;
        if (!verse || !page) return;
        top = verse.getBoundingClientRect().top - page.getBoundingClientRect().top + page.scrollTop;
      } else {
        if (textTop.current === null || textLines.current?.verses !== verses) return;
        const inText = verseTop(verses, targetIndex, textLines.current.lines);
        if (inText !== null) top = Spacing.three + textTop.current + inText;
      }
    }
    useReaderStore.getState().clearTargetVerse(); // also when this version doesn't have the verse
    if (top === null) return;
    scrollRef.current?.scrollTo({ y: Math.max(0, top - pageHeight * 0.15), animated: false });
    setFlash(verses[targetIndex].verse);
  };

  useEffect(showTarget);

  useEffect(() => {
    if (flash === null) return;
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);

  return (
    <View style={{ width, height: pageHeight }}>
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        onScroll={(e) => {
          scrollY.current = e.nativeEvent.contentOffset.y;
        }}
        scrollEventThrottle={16}
        contentContainerStyle={[
          styles.content,
          // Lift the bottom of the page so a tapped verse can scroll above the floating sheet —
          // but only in sheet mode. In column mode there's no sheet, so this padding is dead space.
          { paddingBottom: bottomInset + (isSheet && ownsSelection ? height * 0.5 : Spacing.six) },
        ]}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.page}>
          <Text style={[styles.chapterNumber, { color: theme.text, fontFamily: Fonts.serif }]}>
            {chapter.chapter}
          </Text>
          {fallback && !loading ? (
            <Pressable
              onPress={() => {
                if (fallback === 'premium') router.push({ pathname: '/paywall', params: { source: 'version' } });
                else if (fallback === 'signin') router.push('/auth');
                else setAttempt((n) => n + 1);
              }}
              disabled={!FALLBACKS[fallback].link}
              accessibilityRole={FALLBACKS[fallback].link ? 'button' : 'text'}
              style={[styles.fallback, { backgroundColor: theme.backgroundElement }]}
            >
              <Text style={[styles.fallbackText, { color: theme.textSecondary }]}>
                {`${FALLBACKS[fallback].text(versionName)} You’re reading the World English Bible. `}
                <Text style={[styles.fallbackLink, { color: theme.text }]}>{FALLBACKS[fallback].link}</Text>
              </Text>
            </Pressable>
          ) : null}
          {loading ? (
            <ActivityIndicator style={styles.loading} color={theme.textSecondary} />
          ) : (
            <Text
              onLayout={(e) => {
                textTop.current = e.nativeEvent.layout.y;
                showTarget();
              }}
              // Not on web: react-native-web doesn't have it.
              onTextLayout={
                Platform.OS === 'web'
                  ? undefined
                  : (e) => {
                      textLines.current = { verses, lines: e.nativeEvent.lines };
                      showTarget();
                    }
              }
              style={{ color: theme.text, fontFamily: Fonts.serif, fontSize, lineHeight }}
            >
              {verses.map((v, i) => {
                // Usually one verse; every verse of the range where the version prints them as one block.
                const nums = Array.from({ length: (v.verseEnd ?? v.verse) - v.verse + 1 }, (_, k) => v.verse + k);
                const isSelected = nums.some((n) => selectedVerses.includes(n));
                const highlighted = nums.find((n) => annotations?.highlights[n]);
                const highlight = highlighted === undefined ? undefined : annotations?.highlights[highlighted];
                const note = nums.map((n) => noteByFirstVerse.get(n)).find(Boolean);
                // Selection (temporary) paints over any saved highlight; a dotted underline keeps
                // the selected range readable when it sits on top of highlighted verses.
                const background = isSelected || flash === v.verse
                  ? theme.backgroundSelected
                  : highlight
                    ? HighlightPalette[highlight][isDark ? 'dark' : 'light']
                    : undefined;
                const onToggle = (e: { nativeEvent: { pageY: number } }) => {
                  anchor.current = { pageY: e.nativeEvent.pageY, scrollY: scrollY.current };
                  toggleVerse({ bookId, bookName, chapter: chapter.chapter, verses: nums });
                };
                return (
                  <Fragment key={v.verse}>
                  {v.heading ? <Text style={styles.heading}>{leadText(v, i === 0)}</Text> : leadText(v, i === 0)}
                  <Text
                    ref={i === targetIndex ? targetRef : undefined}
                    onPress={onToggle}
                    onLongPress={onToggle}
                    style={[
                      background ? { backgroundColor: background } : null,
                      isSelected ? styles.selectedVerse : null,
                    ]}
                  >
                    {/* No-break space: keeps the number on the same line as its verse's first word. */}
                    <Text style={[styles.verseNumber, { color: theme.textSecondary, fontSize: verseNumSize }]}>{verseLabel(v)}</Text>
                    {v.text}
                    {note ? (
                      <Text
                        accessibilityLabel="Open note"
                        onPress={(e) => {
                          e.stopPropagation();
                          openNoteEditor({ mode: 'edit', note });
                        }}
                        style={{ color: theme.textSecondary }}
                      >
                        {' ✎'}
                      </Text>
                    ) : null}
                    {'  '}
                  </Text>
                  </Fragment>
                );
              })}
            </Text>
          )}
          {licensed && notice && !loading ? (
            <Pressable onPress={() => router.push('/bible-copyright')} accessibilityRole="link" hitSlop={8}>
              <Text style={[styles.notice, { color: theme.textSecondary }]}>
                {notice} <Text style={styles.noticeLink}>Copyright information</Text>
              </Text>
            </Pressable>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { paddingHorizontal: Spacing.four, paddingTop: Spacing.three, alignItems: 'center' },
  page: { width: '100%', maxWidth: MaxContentWidth },
  chapterNumber: { fontSize: 44, fontWeight: '700', marginBottom: Spacing.three },
  verseNumber: { fontWeight: '700' },
  // Dotted on iOS/web; Android falls back to a solid underline.
  selectedVerse: { textDecorationLine: 'underline', textDecorationStyle: 'dotted' },
  loading: { marginTop: Spacing.five },
  heading: { fontWeight: '700' },
  fallback: { borderRadius: 12, padding: Spacing.three, marginBottom: Spacing.three },
  fallbackText: { fontSize: 13, lineHeight: 18 },
  fallbackLink: { fontWeight: '700' },
  notice: { fontSize: 12, lineHeight: 17, marginTop: Spacing.five },
  noticeLink: { textDecorationLine: 'underline' },
});
