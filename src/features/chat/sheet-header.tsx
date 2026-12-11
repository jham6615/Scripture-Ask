import { Pressable, StyleSheet, Text, View } from 'react-native';

import { Spacing } from '@/constants/theme';
import { formatReference } from '@/features/selection/actions';
import { useTheme } from '@/hooks/use-theme';
import { useAskStore } from '@/store/ask-store';
import { useSelectionStore } from '@/store/selection-store';
import { useSuggestionsStore } from '@/store/suggestions-store';

/**
 * Sheet handle header: the selected reference on the left (or, with nothing selected, a title that says
 * what the sheet is for), refresh on the right.
 */
export function SheetHeader() {
  const theme = useTheme();
  const selection = useSelectionStore((s) => s.selection);
  const refresh = useSuggestionsStore((s) => s.refresh);
  const loading = useSuggestionsStore((s) => s.loading);
  // Refreshing asks OpenAI for new cards, which waits for AI consent.
  const aiConsent = useAskStore((s) => s.aiConsent);

  return (
    <View style={styles.row}>
      {selection ? (
        <Text style={[styles.ref, { color: theme.text }]} numberOfLines={1}>
          {formatReference(selection)}
        </Text>
      ) : (
        <Text style={[styles.title, { color: theme.text }]} numberOfLines={1}>
          ✦ Ask Easy Bible
        </Text>
      )}
      {aiConsent && (
        <Pressable onPress={refresh} hitSlop={8} disabled={loading}>
          <Text style={[styles.new, { color: theme.textSecondary, opacity: loading ? 0.4 : 1 }]}>↻ New</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.four,
    gap: Spacing.three,
  },
  title: { fontSize: 15, fontWeight: '700', flex: 1 },
  ref: { fontSize: 15, fontWeight: '700', flexShrink: 1 },
  new: { fontSize: 13, fontWeight: '600' },
});
