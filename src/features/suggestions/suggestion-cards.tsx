import { useEffect } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import { Spacing } from '@/constants/theme';
import { buildQuestionPrompt, formatReference, questionReference, selectedText } from '@/features/selection/actions';
import { useTheme } from '@/hooks/use-theme';
import { getDeviceLanguageName } from '@/lib/locale';
import { useAskStore } from '@/store/ask-store';
import { useReaderStore } from '@/store/reader-store';
import { useSelectionStore } from '@/store/selection-store';
import { useSuggestionsStore } from '@/store/suggestions-store';
import { useVersionStore } from '@/store/versions-store';

type Props = {
  onSelect: (text: string, prompt: string) => boolean | void;
};

/**
 * Hand-picked starter questions shown at once, before the AI-made cards arrive (and instead of them if
 * that call fails), so a new reader always has something to tap. English only once AI cards are allowed:
 * other languages keep the spinner until their localized AI cards load. Before AI consent there are no AI
 * cards, so every language gets the starters.
 */
function starterQuestions(isVerse: boolean, reference: string): string[] {
  // In a sentence one psalm is "Psalm 23", though the book (and the reader's label) is "Psalms".
  const spoken = reference.replace(/^Psalms (?=\d)/, 'Psalm ');
  return isVerse
    ? ['What does this mean?', 'Explain it in simple words', 'How can I apply this today?', `What’s the context of ${spoken}?`]
    : [`What is ${spoken} about?`, 'Explain this chapter in simple words', 'How can I apply this today?', 'What was happening when this was written?'];
}

const STARTERS_ENABLED = getDeviceLanguageName() === 'English';

export function SuggestionCards({ onSelect }: Props) {
  const theme = useTheme();
  const { width } = useWindowDimensions();
  const cardMaxWidth = Math.min(280, width * 0.72);

  const bookName = useReaderStore((s) => s.bookName);
  const chapter = useReaderStore((s) => s.chapter);
  const selection = useSelectionStore((s) => s.selection);
  useVersionStore((s) => s.code); // selectedText reads the open version: re-render when it changes

  // Follow the selection when there is one, else the current chapter.
  // When verses are selected, also pass the actual selected text so the suggestions tailor to
  // the specific wording, not just what the model remembers about the reference.
  const reference = selection ? formatReference(selection) : `${bookName} ${chapter}`;
  const passageText = selection ? selectedText(selection) : '';

  const items = useSuggestionsStore((s) => s.items);
  const loading = useSuggestionsStore((s) => s.loading);
  const load = useSuggestionsStore((s) => s.load);
  const aiConsent = useAskStore((s) => s.aiConsent);
  const consentLoaded = useAskStore((s) => s.consentLoaded);
  // Not-yet-read counts as unknown, so a returning non-English reader doesn't see English starters flash by.
  const noConsent = consentLoaded && !aiConsent;

  // aiConsent is a dependency so AI cards load as soon as the reader agrees (or the stored answer is read).
  useEffect(() => {
    load(reference, passageText);
  }, [reference, passageText, load, aiConsent]);

  const makePrompt = (q: string) => {
    const prompt = selection ? buildQuestionPrompt(selection, q) : `${q}\n\nRegarding ${reference}.`;
    // The starters are English. A non-English reader who taps one (before AI consent, when they are the only
    // cards) should still get the answer in their own language, since the reply follows the question's language.
    const isStarter = !items.includes(q);
    return isStarter && !STARTERS_ENABLED ? `${prompt}\n\nPlease answer in ${getDeviceLanguageName()}.` : prompt;
  };

  const handlePress = (q: string) => {
    // Refresh (consume) only when the question actually went out, not when a gate held it.
    if (onSelect(q, makePrompt(q)) !== false && items.includes(q)) useSuggestionsStore.getState().refresh();
  };

  const shown = items.length > 0 ? items : STARTERS_ENABLED || noConsent ? starterQuestions(!!selection, selection ? questionReference(selection) : reference) : [];

  // Until the saved AI answer is read we don't know which cards to show, so keep the spinner up meanwhile.
  if (shown.length === 0 && (loading || !consentLoaded)) {
    return (
      <View style={styles.loading}>
        <ActivityIndicator color={theme.textSecondary} />
      </View>
    );
  }

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={styles.carousel}
      contentContainerStyle={styles.carouselContent}
    >
      {shown.map((q, i) => (
        <Pressable
          key={`${i}-${q}`}
          onPress={() => handlePress(q)}
          style={[styles.card, { maxWidth: cardMaxWidth, backgroundColor: theme.background }]}
        >
          <Text style={[styles.cardText, { color: theme.text }]}>{q}</Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  loading: { height: 64, alignItems: 'center', justifyContent: 'center', flexGrow: 0, flexShrink: 0 },
  // flexGrow/flexShrink 0: react-native-web gives every ScrollView a base flexGrow:1, which makes
  // this HORIZONTAL carousel balloon vertically to fill a flex-column parent (cards at top, dead
  // space below). Pinning it to 0 lets it hug its content height instead.
  carousel: { marginHorizontal: -Spacing.four, flexGrow: 0, flexShrink: 0 }, // bleed past panel padding
  carouselContent: {
    paddingHorizontal: Spacing.four,
    gap: Spacing.two,
    paddingVertical: Spacing.one,
    alignItems: 'flex-start', // each card hugs its own text height (no stretching to the tallest)
  },
  card: { borderRadius: 12, paddingHorizontal: 12, paddingVertical: 8 },
  cardText: { fontSize: 14, fontWeight: '600', lineHeight: 19 },
});
