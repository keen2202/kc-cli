import { useCallback, useRef, useState } from 'react';
import { getState } from '../../bootstrap/state.js';
import { createInputState } from '../components/InputBox.js';
import type { ComposerAttachment, FilePickerItem, InputState } from '../view-protocol.js';

const MAX_ATTACHMENTS = 5;

export function useComposerState(addSystemMsg: (content: string) => void) {
  // Input state
  const [inputState, setInputState] = useState<InputState>(createInputState);
  // Column budget the Editor measures for the input text (prompt prefix
  // excluded). Drives visual-row caret movement so ↑/↓ match the rendered
  // wrapping. 0 until the first measurement lands (logical fallback then).
  const editorColsRef = useRef(0);
  const handleEditorMeasure = useCallback((cols: number) => {
    editorColsRef.current = cols;
  }, []);
  const [attachmentState, setAttachmentState] = useState<{
    attachments: ComposerAttachment[];
    deleteMode: boolean;
  }>({ attachments: [], deleteMode: false });
  const [showFilePicker, setShowFilePicker] = useState(false);
  const [fileItems, setFileItems] = useState<FilePickerItem[]>([]);
  // Input history (↑/↓ recall of previously submitted messages)
  const [submittedHistory, setSubmittedHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);

  const openFilePicker = useCallback(async () => {
    try {
      const fsp = await import('node:fs/promises');
      const path = await import('node:path');
      // @global-state The file picker opens the workspace of the active UI session.
      const cwd = getState().cwd;
      const entries = await fsp.readdir(cwd, { withFileTypes: true });
      const items: FilePickerItem[] = entries
        .map((e) => ({
          name: e.name,
          path: path.join(cwd, e.name),
          isDirectory: e.isDirectory(),
        }))
        .sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1));
      setFileItems(items);
      setShowFilePicker(true);
    } catch {
      addSystemMsg('Could not read the current directory for the file picker.');
    }
  }, [addSystemMsg]);

  const onFileSelect = useCallback((filePath: string) => {
    setAttachmentState((prev) => {
      if (prev.attachments.length >= MAX_ATTACHMENTS) return prev;
      if (prev.attachments.some((a) => a.path === filePath)) return prev;
      const name = filePath.split(/[\\/]/).pop() || filePath;
      return { ...prev, attachments: [...prev.attachments, { path: filePath, name }] };
    });
    setShowFilePicker(false);
  }, []);

  // History recall reads the current history/index through the handler
  // closure (recreated each render; the focus-layer proxies stay fresh) —
  // the previous form nested setState calls inside updater functions, and
  // React 19 silently drops side effects scheduled from within updaters.
  const historyPrev = useCallback(() => {
    const hist = submittedHistory;
    if (hist.length === 0) return;
    const next = historyIndex === null ? hist.length - 1 : Math.max(0, historyIndex - 1);
    const text = hist[next] ?? '';
    setInputState((prev) => ({ ...prev, text, cursorPos: text.length }));
    setHistoryIndex(next);
  }, [submittedHistory, historyIndex]);

  const historyNext = useCallback(() => {
    const hist = submittedHistory;
    if (historyIndex === null) return;
    const next = historyIndex + 1;
    if (next >= hist.length) {
      setInputState((prev) => ({ ...prev, text: '', cursorPos: 0 }));
      setHistoryIndex(null);
      return;
    }
    const text = hist[next] ?? '';
    setInputState((prev) => ({ ...prev, text, cursorPos: text.length }));
    setHistoryIndex(next);
  }, [submittedHistory, historyIndex]);

  const resetHistoryIndex = useCallback(() => setHistoryIndex(null), []);
  const recordSubmission = useCallback((text: string) => {
    setSubmittedHistory((prev) => [...prev, text]);
    resetHistoryIndex();
  }, [resetHistoryIndex]);
  const resetInput = useCallback(() => setInputState(createInputState()), []);
  const closeFilePicker = useCallback(() => setShowFilePicker(false), []);

  return {
    inputState, setInputState, resetInput, editorColsRef, handleEditorMeasure,
    attachmentState, setAttachmentState, showFilePicker, fileItems, openFilePicker, onFileSelect, closeFilePicker,
    historyPrev, historyNext, recordSubmission, resetHistoryIndex,
  };
}
