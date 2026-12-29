import { useChatStore } from '@/store/chat-store';
import { useNoteEditorStore } from '@/store/note-editor-store';

/**
 * False while the note editor or the chat history is open. They are React Native <Modal>s, not routes, and iOS
 * closes one for good (with the note being typed) when a sheet route opens over it. So nothing opens by
 * itself until they are closed.
 */
export function useNoWindowOpen(): boolean {
  const noNote = useNoteEditorStore((s) => !s.draft);
  const noHistory = useChatStore((s) => !s.historyOpen);
  return noNote && noHistory;
}
