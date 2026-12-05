import { useCallback, useState, type RefObject } from 'react';
import { useInput, usePaste, type Key } from 'ink';
import {
  insertChar, deleteBefore, insertNewline, insertText, isCursorOnFirstVisualRow,
  isCursorOnLastVisualRow, moveCursorLeft, moveCursorRight, moveCursorUp, moveCursorDown,
  moveToLineStart, deleteWordBefore, deleteToLineStart,
} from '../components/InputBox.js';
import type { FocusLayer, FocusStack } from '../focus-stack.js';
import type { KeybindingManager } from '../keybinding-manager.js';
import { isPrintableUnicode, type KeypressEvent } from '../keypress.js';
import type { ChatScrollHandle, InputState } from '../view-protocol.js';
import type { useComposerState } from './useComposerState.js';

/** Normalize an Ink (input, key) pair into a KeypressEvent for the focus stack. */
/**
 * Named-key resolution table (T25/L2): ink key flags mapped to focus-stack key
 * names in strict priority order — FIRST match wins, identical precedence to
 * the if/else chain this replaced.
 */
const KEY_FLAG_NAMES: ReadonlyArray<readonly [flag: keyof Key, name: string]> = [
  ['upArrow', 'up'],
  ['downArrow', 'down'],
  ['leftArrow', 'left'],
  ['rightArrow', 'right'],
  ['pageUp', 'pageup'],
  ['pageDown', 'pagedown'],
  ['escape', 'escape'],
  ['return', 'return'],
  ['tab', 'tab'],
  ['backspace', 'backspace'],
  ['delete', 'delete'],
];

function toKeypressEvent(input: string, key: Key): KeypressEvent {
  // Some Windows terminals deliver Shift+Tab as a raw ESC[Z sequence without
  // ink marking key.tab/key.shift — normalize it explicitly so the mode cycle
  // always fires.
  if (input === '\u001B[Z' || input === '[Z') {
    return { name: 'tab', ctrl: false, meta: false, shift: true, isPrintable: false };
  }
  // Ctrl+J arrives as a bare linefeed (legacy terminals) or ctrl+'j' (kitty
  // protocol). Normalize both to one canonical key so the editor can offer a
  // multi-line newline chord that works regardless of terminal support for
  // Shift+Enter. ink reports neither as printable today, so this only
  // replaces a silent no-op — no existing binding conflicts.
  if (input === '\n' || (key.ctrl && input === 'j')) {
    return { name: 'linefeed', ctrl: false, meta: false, shift: false, isPrintable: false };
  }
  let name: string | undefined;
  for (const [flag, mapped] of KEY_FLAG_NAMES) {
    if (key[flag]) {
      name = mapped;
      break;
    }
  }
  let printable = false;
  if (name === undefined) {
    // Printable text (single char or IME-composed string) — named keys above
    // never qualify, so consumers can trust this flag for text insertion.
    name = input;
    printable = !key.ctrl && !key.meta && isPrintableUnicode(input);
  }
  return { name, ctrl: !!key.ctrl, meta: !!key.meta, shift: !!key.shift, isPrintable: printable };
}

interface AppInputOptions {
  keybindingManager: KeybindingManager;
  focusStack: FocusStack;
  chatScrollRef: RefObject<ChatScrollHandle | null>;
  composer: ReturnType<typeof useComposerState>;
  isStreaming: boolean;
  errors: string[];
  dispatchCommand(command: string): boolean;
  submitInput(text: string): boolean;
  cancelGoal(): void;
  addSystemMsg(content: string): void;
}

export function useAppInput({
  keybindingManager, focusStack, chatScrollRef, composer, isStreaming, errors,
  dispatchCommand, submitInput, cancelGoal, addSystemMsg,
}: AppInputOptions) {
  const { setInputState, attachmentState, setAttachmentState } = composer;
  // Error dismissal
  const [dismissedErrors, setDismissedErrors] = useState<Set<number>>(new Set());
  const dismissError = useCallback((index: number) => {
    setDismissedErrors((prev) => new Set(prev).add(index));
  }, []);

  // Active errors (not dismissed)
  const activeErrors = errors.filter((_, i) => !dismissedErrors.has(i));

  const handleEditorKey = createEditorKeyHandler({
    keybindingManager, chatScrollRef, composer, isStreaming, dispatchCommand, submitInput,
  });

  // ── Focus layers ──
  // Plain objects rebuilt each render; FocusLayerMount proxies them through a
  // ref, so stack order stays stable while handlers never go stale.

  // Always-mounted base layer. ESC only leaves delete-attachment mode; the
  // base itself never closes on ESC.
  const editorLayer: FocusLayer = {
    id: 'editor',
    onKey: handleEditorKey,
    onEscape: () => {
      if (attachmentState.deleteMode) {
        setAttachmentState((prev) => ({ ...prev, deleteMode: false }));
        return true;
      }
      return false;
    },
  };

  // Error layer: ESC dismisses the newest active error; typing still reaches
  // the editor. Mounted only when no higher-priority mode is active so the
  // historical ESC priority (permission > goal > error) is preserved.
  const errorLayer: FocusLayer = {
    id: 'error',
    onKey: handleEditorKey,
    onEscape: () => {
      const lastActive = errors
        .map((_, i) => i)
        .filter((i) => !dismissedErrors.has(i))
        .pop();
      if (lastActive !== undefined) dismissError(lastActive);
      return true;
    },
  };

  // Goal layer: ESC requests cancellation after the current step; typing
  // still reaches the editor while the goal loop runs.
  const goalLayer: FocusLayer = {
    id: 'goal',
    onKey: handleEditorKey,
    onEscape: () => {
      cancelGoal();
      addSystemMsg('[Goal mode] Stopping after the current step...');
      return true;
    },
  };

  // The single top-level useInput: normalize the key and let the focus stack
  // route it to the one layer that currently owns the keyboard.
  useInput((input: string, key: Key) => {
    focusStack.handleKey(toKeypressEvent(input, key));
  });

  // Bracketed paste is a separate ink channel: multi-line clipboard content
  // lands in the buffer as one insertion instead of tripping useInput's
  // Enter-submit / control-char drops. Gated to the editor layer so pasting
  // while an overlay owns the keyboard doesn't silently edit the buffer.
  usePaste((text: string) => {
    if (focusStack.top() !== 'editor') return;
    setInputState((prev) => insertText(prev, text));
  });

  return { activeErrors, editorLayer, errorLayer, goalLayer };
}

function createEditorKeyHandler({
  keybindingManager, chatScrollRef, composer, isStreaming, dispatchCommand, submitInput,
}: Pick<AppInputOptions, 'keybindingManager' | 'chatScrollRef' | 'composer' | 'isStreaming' | 'dispatchCommand' | 'submitInput'>) {
  const {
    inputState, editorColsRef, setInputState, resetInput, attachmentState, setAttachmentState, openFilePicker,
  } = composer;

  return (event: KeypressEvent): boolean => {
    const km = keybindingManager;
    // Update keybinding contexts at dispatch time. The focus stack has already
    // routed past overlays to a layer that delegates input to the editor.
    for (const context of ['idle', 'input', 'streaming'] as const) km.clearContext(context);
    if (isStreaming) km.setContext('streaming');
    else {
      km.setContext('idle');
      km.setContext('input');
    }

    // Navigate wrapped editor rows before recalling input history.
    if (!event.ctrl && !event.meta && (event.name === 'up' || event.name === 'down')) {
      const cols = editorColsRef.current;
      const moveUp = event.name === 'up';
      const atBoundary = moveUp ? isCursorOnFirstVisualRow(inputState, cols) : isCursorOnLastVisualRow(inputState, cols);
      if (atBoundary) {
        const command = km.resolve(event);
        if (command) dispatchCommand(command);
      } else {
        setInputState((prev) => moveUp ? moveCursorUp(prev, cols) : moveCursorDown(prev, cols));
      }
      return true;
    }

    if (event.name === 'pageup') {
      chatScrollRef.current?.scrollPageUp();
      return true;
    }
    if (event.name === 'pagedown') {
      chatScrollRef.current?.scrollPageDown();
      return true;
    }

    if (event.ctrl || event.meta || event.name === 'tab') {
      const command = km.resolve(event);
      if (command && dispatchCommand(command)) return true;
      if (event.name === 'tab') return true;
    }

    if (attachmentState.deleteMode) {
      if (event.name === 'r' || event.name === 'R') {
        setAttachmentState({ attachments: [], deleteMode: false });
        return true;
      }
      if (event.name.length === 1 && event.name >= '0' && event.name <= '9') {
        const index = parseInt(event.name, 10);
        setAttachmentState((prev) => ({
          attachments: prev.attachments.filter((_, i) => i !== index),
          deleteMode: prev.attachments.length > 1,
        }));
        return true;
      }
    }

    if (event.name === '@') {
      void openFilePicker();
      return true;
    }

    if (event.name === 'return' && !event.shift && !inputState.text.endsWith('\\')) {
      const text = inputState.text.trim();
      if (text && submitInput(text)) resetInput();
      return true;
    }

    if (!inputState.text) {
      if (event.name === 'left') {
        chatScrollRef.current?.scrollLineUp();
        return true;
      }
      if (event.name === 'right') {
        chatScrollRef.current?.scrollLineDown();
        return true;
      }
    }

    const edit = editorEdit(event);
    if (!edit) return false;
    setInputState(edit);
    return true;
  };
}

function editorEdit(event: KeypressEvent): ((state: InputState) => InputState) | undefined {
  switch (event.name) {
    // Plain Enter was handled above. Shift+Enter and line continuation belong here.
    case 'return':
    case 'linefeed':
      return insertNewline;
    case 'delete':
    case 'backspace':
      return deleteBefore;
    case 'left':
      return moveCursorLeft;
    case 'right':
      return moveCursorRight;
  }

  if (event.ctrl) {
    if (event.name === 'a') return moveToLineStart;
    if (event.name === 'w') return deleteWordBefore;
    if (event.name === 'u') return deleteToLineStart;
  }
  if (event.isPrintable) return (state) => insertChar(state, event.name);
}
