import { Alert, Platform } from 'react-native';

import { useAskStore } from '@/store/ask-store';
import { useSuggestionsStore } from '@/store/suggestions-store';

const TITLE = 'Turn off AI answers?';
const MESSAGE =
  "Easy Bible will stop sending your questions and the passage you're reading to OpenAI, and the AI-made " +
  'suggestion cards will stop. Reading, highlights and notes keep working. ' +
  "If you ask a question later, we'll ask for your permission again.";

function withdraw() {
  const ask = useAskStore.getState();
  ask.setPending(null);
  ask.setAiConsent(false);
  // Drop the AI-made cards now; the starters take their place. An answer still in flight is ignored by load().
  useSuggestionsStore.setState({ items: [], loading: false });
}

/**
 * Lets the reader take back the AI permission they gave on the consent sheet (App Review 5.1.1(ii): consent
 * must be easy to withdraw). Asks first, then turns AI off until the reader agrees again.
 */
export function confirmWithdrawAiConsent() {
  // Alert.alert is a no-op on react-native-web — use window.confirm there (same pattern as auth).
  if (Platform.OS === 'web') {
    if (window.confirm(`${TITLE}\n\n${MESSAGE}`)) withdraw();
    return;
  }
  Alert.alert(TITLE, MESSAGE, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Turn off', style: 'destructive', onPress: withdraw },
  ]);
}
