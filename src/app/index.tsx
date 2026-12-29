import { useLayoutMode } from '@/hooks/use-layout-mode';
import { useAiIntro } from '@/features/chat/use-ai-intro';
import { NarrowLayout } from '@/features/layout/narrow-layout';
import { WideLayout } from '@/features/layout/wide-layout';
import { useWhatsNew } from '@/features/whats-new/use-whats-new';
import { useReaderStore } from '@/store/reader-store';

/**
 * Picks the layout based on viewport width: wide (≥768) gets the desktop split-pane (reader + chat
 * side-by-side); narrow gets the mobile draggable bottom sheet. Each layout owns its own state.
 */
export default function ReaderRoute() {
  const mode = useLayoutMode();
  useAiIntro();
  useWhatsNew();
  // The splash is still up while the saved place is read (a few milliseconds).
  const placeLoaded = useReaderStore((s) => s.loaded);
  if (!placeLoaded) return null;
  return mode === 'wide' ? <WideLayout /> : <NarrowLayout />;
}
