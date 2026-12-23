import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';

import { HighlightPalette, Spacing } from '@/constants/theme';
import { useAuth } from '@/features/auth/auth-context';
import { buildQuestionPrompt, formatReference, questionReference } from '@/features/selection/actions';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { useTheme } from '@/hooks/use-theme';
import { HIGHLIGHT_COLORS } from '@/lib/annotations';
import { getDeviceLanguageName } from '@/lib/locale';
import type { Verse } from '@/lib/bible';
import { licensedInfo } from '@/lib/bible/licensed';
import { loadChapterVerses } from '@/lib/bible/versions';
import { chapterKey, useAnnotationsStore } from '@/store/annotations-store';
import { useAskStore } from '@/store/ask-store';
import { useChatStore } from '@/store/chat-store';
import { useNoteEditorStore } from '@/store/note-editor-store';
import { useSelectionStore } from '@/store/selection-store';
import { useVersionStore } from '@/store/versions-store';

/**
 * Floating toolbar shown while verses are selected: Ask, highlight colors, note, copy, clear —
 * YouVersion-style. "Ask" sends a question about the selected verses to the chat (one tap to an
 * answer). Highlighting and notes need an account (tap routes to sign-in); copy and Ask work for
 * everyone. Anchored below the reader header so it never fights the chat sheet or keyboard.
 */
export function SelectionActionBar({ top }: { top: number }) {
  const theme = useTheme();
  const scheme = useColorScheme();
  const isDark = scheme === 'dark';
  const router = useRouter();
  const { session } = useAuth();

  const selection = useSelectionStore((s) => s.selection);
  const clearSelection = useSelectionStore((s) => s.clear);
  const version = useVersionStore((s) => s.code);
  const applyHighlight = useAnnotationsStore((s) => s.applyHighlight);
  const removeHighlight = useAnnotationsStore((s) => s.removeHighlight);
  const highlights = useAnnotationsStore((s) =>
    selection ? s.chapters[chapterKey(selection.bookId, selection.chapter)]?.highlights : undefined,
  );
  const openNoteEditor = useNoteEditorStore((s) => s.open);
  // One question at a time, like the cards and the chat box.
  const isGenerating = useChatStore((s) => s.isGenerating);

  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A fresh selection is a fresh copy target.
  useEffect(() => {
    setCopied(false);
  }, [selection]);

  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current);
    },
    [],
  );

  if (!selection || selection.verses.length === 0) return null;

  const hasHighlight = selection.verses.some((v) => highlights?.[v]);

  /** Highlights and notes are account data; route signed-out users to sign-in instead. */
  const requireAuth = (fn: () => void) => () => {
    if (!session) {
      router.push({ pathname: '/auth', params: { reason: 'save' } });
      return;
    }
    fn();
  };

  const onAsk = () => {
    const question = `What does ${questionReference(selection)} mean?`;
    // The question text is English; ask for the answer in the reader's own language.
    const language = getDeviceLanguageName();
    const prompt = buildQuestionPrompt(selection, question);
    useAskStore.getState().ask(question, language === 'English' ? prompt : `${prompt}\n\nPlease answer in ${language}.`);
  };

  const onCopy = async () => {
    const sorted = [...selection.verses].sort((a, b) => a - b);
    const pick = (verses: Verse[]) =>
      verses
        // A merged block (Numbers 1:20–21 in the NLT) is copied when any of its verses is selected.
        .filter((v) => sorted.some((n) => n >= v.verse && n <= (v.verseEnd ?? v.verse)))
        .map((v) => v.text)
        .join(' ');

    // Copy from the version the user is reading; fall back to the bundled WEB text offline.
    let text = '';
    let label = version.toUpperCase();
    try {
      text = pick(await loadChapterVerses(version, selection.bookId, selection.chapter));
    } catch {
      text = '';
    }
    // The publisher's terms don't let the app hand out long stretches of a licensed version.
    const licensed = licensedInfo(version);
    if (text && licensed && sorted.length > licensed.maxCopyVerses) {
      Alert.alert(
        'Too many verses to copy',
        `The ${licensed.name} is copyrighted, so you can copy up to ${licensed.maxCopyVerses} verses at a time.`,
      );
      return;
    }
    if (!text) {
      text = pick(await loadChapterVerses('web', selection.bookId, selection.chapter).catch(() => []));
      label = 'WEB';
    }
    if (!text) return;

    const ok = await Clipboard.setStringAsync(`"${text}"\n— ${formatReference(selection)} (${label})`).catch(
      () => false,
    );
    if (ok === false) return;
    setCopied(true);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), 1600);
  };

  return (
    <View style={[styles.slot, { top }]} pointerEvents="box-none">
      <View
        style={[
          styles.bar,
          { backgroundColor: theme.background, borderColor: theme.backgroundSelected },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Ask about the selected verses"
          onPress={onAsk}
          disabled={isGenerating}
          hitSlop={6}
          style={[styles.askPill, { backgroundColor: theme.text, opacity: isGenerating ? 0.4 : 1 }]}
        >
          <Text style={[styles.askText, { color: theme.background }]} maxFontSizeMultiplier={LABEL_MAX_SCALE}>
            Ask
          </Text>
        </Pressable>

        {HIGHLIGHT_COLORS.map((color) => (
          <Pressable
            key={color}
            accessibilityLabel={`Highlight ${color}`}
            onPress={requireAuth(() =>
              applyHighlight(selection.bookId, selection.chapter, selection.verses, color),
            )}
            hitSlop={6}
            style={[styles.dot, { backgroundColor: HighlightPalette[color][isDark ? 'dark' : 'light'] }]}
          />
        ))}

        {hasHighlight && (
          <Pressable
            accessibilityLabel="Remove highlight"
            onPress={requireAuth(() => removeHighlight(selection.bookId, selection.chapter, selection.verses))}
            hitSlop={6}
            style={[styles.dot, styles.removeDot, { borderColor: theme.textSecondary }]}
          >
            <Text style={[styles.removeSlash, { color: theme.textSecondary }]}>/</Text>
          </Pressable>
        )}

        <View style={[styles.divider, { backgroundColor: theme.backgroundSelected }]} />

        <Pressable
          onPress={requireAuth(() =>
            openNoteEditor({
              mode: 'create',
              bookId: selection.bookId,
              bookName: selection.bookName,
              chapter: selection.chapter,
              verses: [...selection.verses].sort((a, b) => a - b),
            }),
          )}
          hitSlop={6}
          style={styles.action}
        >
          <Text style={[styles.actionText, { color: theme.text }]} maxFontSizeMultiplier={LABEL_MAX_SCALE}>
            Note
          </Text>
        </Pressable>

        <Pressable onPress={onCopy} hitSlop={6} style={styles.action}>
          <Text
            style={[styles.actionText, styles.copyText, { color: copied ? theme.textSecondary : theme.text }]}
            maxFontSizeMultiplier={LABEL_MAX_SCALE}
          >
            {copied ? '✓' : 'Copy'}
          </Text>
        </Pressable>

        <Pressable accessibilityLabel="Clear selection" onPress={clearSelection} hitSlop={6} style={styles.action}>
          <Text style={[styles.actionText, { color: theme.textSecondary }]} maxFontSizeMultiplier={LABEL_MAX_SCALE}>
            ✕
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

// Labels grow with Dynamic Type only a little, so the bar keeps fitting a 375pt-wide iPhone.
const LABEL_MAX_SCALE = 1.1;

const styles = StyleSheet.create({
  slot: { position: 'absolute', left: 0, right: 0, alignItems: 'center', zIndex: 20 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    // Tight spacing so Ask + 6 colors (+ remove) + Note + Copy + ✕ fit a 375pt-wide iPhone.
    gap: 5,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: Spacing.two,
    // Soft shadow so it reads as floating above the text (matches PickerDropdown).
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.12,
    shadowRadius: 8,
    elevation: 8,
  },
  dot: { width: 20, height: 20, borderRadius: 10 },
  removeDot: {
    backgroundColor: 'transparent',
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  removeSlash: { fontSize: 14, fontWeight: '700', transform: [{ rotate: '15deg' }] },
  divider: { width: StyleSheet.hairlineWidth, alignSelf: 'stretch' },
  action: { paddingHorizontal: Spacing.one, paddingVertical: Spacing.one },
  askPill: { borderRadius: 14, paddingHorizontal: 12, paddingVertical: 4 },
  askText: { fontSize: 14, fontWeight: '700' },
  actionText: { fontSize: 14, fontWeight: '600' },
  // Same width for "Copy" and its "✓" so the bar doesn't jump.
  copyText: { minWidth: 35, textAlign: 'center' },
});
