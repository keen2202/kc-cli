import { useCallback, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { getState, updateState } from '../../bootstrap/state.js';
import type { PermissionMode } from '../../permissions/protocol.js';
import type { QueryEngine } from '../../query/QueryEngine.js';
import { UserProfileService, type UserLevel } from '../../services/userProfile.js';
import { toolRegistry } from '../../tools.js';
import { openExternalEditor } from '../components/Editor.js';
import { toggleSteerMode } from '../components/InputBox.js';
import { normalizeSlashCommand } from '../components/slash-commands.js';
import { ESCAPE_HELP_LINE } from '../focus-stack.js';
import type { KeybindingManager } from '../keybinding-manager.js';
import type { CommandItem } from '../view-protocol.js';
import type { useComposerState } from './useComposerState.js';
import type { useExecutionMode } from './useExecutionMode.js';
import type { useSessionController } from './useSessionController.js';

const SLASH_COMMAND_HELP =
  'Commands:\n' +
  '  /help          - Show help\n' +
  '  /key <api-key> - Set API key\n' +
  '  /clear         - Clear conversation\n' +
  '  /model [name]  - Show or switch the active model\n' +
  '  /session [id]  - List sessions, load one, or /session new\n' +
  '  /mode <mode>   - Set permission mode (default|acceptEdits|plan|bypassPermissions)\n' +
  '  /auto          - Autonomous mode (run tools without confirmation)\n' +
  '  /goal <text>   - Goal mode (iterate autonomously toward a goal)\n' +
  '  /interactive   - Interactive mode (confirm each operation)\n' +
  '  /tools         - List tools\n' +
  '  /level [level] - Show/set user level (beginner|intermediate|advanced)\n' +
  '  /status        - Show status\n' +
  '  /exit          - Exit\n' +
  '\nKeys:\n';

interface CommandRouterOptions {
  queryEngine: QueryEngine;
  keybindingManager: KeybindingManager;
  messageCount: number;
  composer: ReturnType<typeof useComposerState>;
  session: ReturnType<typeof useSessionController>;
  execution: ReturnType<typeof useExecutionMode>;
}

export function useCommandRouter({
  queryEngine, keybindingManager, messageCount, composer, session, execution,
}: CommandRouterOptions) {
  const {
    resetInput, openFilePicker, recordSubmission, resetHistoryIndex,
  } = composer;
  const { resetTranscript, isTurnInProgress, runEngineTurn } = session;
  const { executionModeRef, goalState, runGoal } = execution;
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [toolOutputExpanded, setToolOutputExpanded] = useState(false);
  const [showExitConfirm, setShowExitConfirm] = useState(false);
  const [showPalette, setShowPalette] = useState(false);

  const startNewSession = useCallback(() => {
    resetTranscript();
    resetInput();
    resetHistoryIndex();
  }, [resetTranscript, resetInput, resetHistoryIndex]);

  const requestExit = useCallback(() => {
    if (messageCount > 0) setShowExitConfirm(true);
    else process.exit(0);
  }, [messageCount]);

  const handleSlashCommand = useSlashCommandHandler({
    queryEngine, keybindingManager, session, execution, resetHistoryIndex,
  });

  const submitInput = useCallback((text: string) => {
    if (isTurnInProgress()) return false;
    if (text.startsWith('/')) {
      void handleSlashCommand(text);
    } else if (executionModeRef.current === 'goal' && !goalState?.active) {
      void runGoal(text);
    } else {
      recordSubmission(text);
      void runEngineTurn(text);
    }
    return true;
  }, [isTurnInProgress, handleSlashCommand, executionModeRef, goalState, runGoal, recordSubmission, runEngineTurn]);

  // Command palette entries: slash commands + UI actions.
  const paletteCommands = useMemo<CommandItem[]>(() => [
    { id: 'help', label: '/help — Show help', keywords: '帮助', run: () => handleSlashCommand('/help') },
    { id: 'clear', label: '/clear — Clear conversation', keywords: '清空 清除', run: () => handleSlashCommand('/clear') },
    { id: 'mode', label: '/mode — Show permission mode', keywords: '模式 permission', run: () => handleSlashCommand('/mode') },
    { id: 'auto-mode', label: 'Auto Mode — autonomous execution', keywords: 'auto 自动', run: () => handleSlashCommand('/auto') },
    { id: 'goal-mode', label: 'Goal Mode — set a goal', keywords: 'goal 目标', run: () => handleSlashCommand('/goal') },
    { id: 'interactive-mode', label: 'Interactive Mode — confirm operations', keywords: 'interactive 交互', run: () => handleSlashCommand('/interactive') },
    { id: 'tools', label: '/tools — List tools', keywords: '工具', run: () => handleSlashCommand('/tools') },
    { id: 'status', label: '/status — Show status', keywords: '状态', run: () => handleSlashCommand('/status') },
    { id: 'level', label: '/level — User level', keywords: '级别', run: () => handleSlashCommand('/level') },
    { id: 'model', label: '/model — Show/switch model', keywords: 'model 模型', run: () => handleSlashCommand('/model') },
    { id: 'session', label: '/session — List/switch sessions', keywords: 'session 会话', run: () => handleSlashCommand('/session') },
    { id: 'exit', label: '/exit — Exit', keywords: '退出 quit', run: () => handleSlashCommand('/exit') },
    { id: 'toggle-sidebar', label: 'Toggle Sidebar', keywords: 'sidebar panel', run: () => setSidebarHidden((h) => !h) },
    { id: 'file-picker', label: 'File Picker', keywords: 'attach file', run: () => { void openFilePicker(); } },
    { id: 'new-session', label: 'New Session', keywords: 'reset', run: startNewSession },
  ], [handleSlashCommand, openFilePicker, startNewSession]);

  const dispatchCommand = useKeybindingActions({
    queryEngine, keybindingManager, composer, session, execution,
    startNewSession, requestExit, setSidebarHidden, setToolOutputExpanded, setShowPalette,
  });

  return {
    sidebarHidden, toolOutputExpanded, showExitConfirm, showPalette, paletteCommands,
    submitInput, dispatchCommand,
    closePalette: () => setShowPalette(false),
    closeExitConfirm: () => setShowExitConfirm(false),
    confirmExit: () => { setShowExitConfirm(false); process.exit(0); },
  };
}

function useSlashCommandHandler({
  queryEngine, keybindingManager, session, execution, resetHistoryIndex,
}: Pick<CommandRouterOptions, 'queryEngine' | 'keybindingManager' | 'session' | 'execution'> & {
  resetHistoryIndex(): void;
}) {
  const { addSystemMsg, model, setModel, clearTranscript, handleSessionCommand } = session;
  const { applyUiMode, runGoal } = execution;
  return useCallback(async (command: string) => {
    const parts = command.split(' ');
    const cmd = normalizeSlashCommand(parts[0]!.toLowerCase());

    switch (cmd) {
      case '/help':
        addSystemMsg(SLASH_COMMAND_HELP + keybindingManager.getHelpText());
        break;

      case '/key': {
        const key = parts[1];
        if (key) {
          const validationError = queryEngine.setApiKey(key);
          if (validationError) {
            addSystemMsg(`Invalid API key: ${validationError}`);
          } else {
            addSystemMsg('API key updated.');
          }
        } else {
          addSystemMsg('Usage: /key <api-key>');
        }
        break;
      }

      case '/clear':
        queryEngine.clear();
        clearTranscript('Conversation cleared.');
        break;

      case '/mode': {
        const modeArg = parts[1];
        if (modeArg) {
          updateState({ permissionMode: modeArg as PermissionMode });
          addSystemMsg(`Permission mode set to: ${modeArg}`);
        } else {
          // @global-state /mode displays the current mode, including operator changes.
          addSystemMsg(`Current mode: ${getState().permissionMode}`);
        }
        break;
      }

      case '/tools':
        addSystemMsg(listTools());
        break;
      case '/status':
        addSystemMsg(await getStatusNotice());
        break;
      case '/level':
        addSystemMsg(await updateUserLevel(parts[1]));
        break;

      case '/auto':
        applyUiMode('auto');
        addSystemMsg('Execution mode: auto — tools run without confirmation.');
        break;

      case '/interactive':
        applyUiMode('build');
        addSystemMsg('Execution mode: interactive — you confirm each operation.');
        break;

      case '/goal': {
        const goal = parts.slice(1).join(' ').trim();
        applyUiMode('goal');
        if (goal) {
          void runGoal(goal);
        } else {
          addSystemMsg('Usage: /goal <objective> — describe what to accomplish, then it runs autonomously.');
        }
        break;
      }

      case '/model': {
        const name = parts.slice(1).join(' ').trim();
        if (name) {
          const applied = queryEngine.setModel(name);
          setModel(applied);
          addSystemMsg(`Model switched to: ${applied}`);
        } else {
          addSystemMsg(`Current model: ${model}\nUsage: /model <name>`);
        }
        break;
      }

      case '/session':
        await handleSessionCommand((parts[1] || 'list').trim(), resetHistoryIndex);
        break;

      case '/exit':
        process.exit(0);
        break;

      default:
        addSystemMsg(`Unknown command: ${cmd}. Type /help to see the list of available commands.`);
    }
  }, [
    queryEngine, addSystemMsg, clearTranscript, keybindingManager, applyUiMode,
    runGoal, model, setModel, handleSessionCommand, resetHistoryIndex,
  ]);
}

interface KeybindingActionsOptions extends Omit<CommandRouterOptions, 'messageCount'> {
  startNewSession(): void;
  requestExit(): void;
  setSidebarHidden: Dispatch<SetStateAction<boolean>>;
  setToolOutputExpanded: Dispatch<SetStateAction<boolean>>;
  setShowPalette: Dispatch<SetStateAction<boolean>>;
}

function useKeybindingActions({
  queryEngine, keybindingManager, composer, session, execution,
  startNewSession, requestExit, setSidebarHidden, setToolOutputExpanded, setShowPalette,
}: KeybindingActionsOptions) {
  const { inputState, setInputState, openFilePicker, setAttachmentState, historyPrev, historyNext } = composer;
  const { setMode, addSystemMsg, clearTranscript } = session;
  const { uiModeRef, goalState, applyUiMode, cancelGoal } = execution;
  // Dispatch a resolved keybinding command. Returns true when consumed.
  return useCallback((command: string): boolean => {
    switch (command) {
      case 'palette': setShowPalette(true); return true;
      case 'newSession': startNewSession(); return true;
      case 'clear': clearTranscript(); return true;
      case 'externalEditor':
        openExternalEditor(inputState.text).then((result) => {
          if (result !== null) {
            setInputState((prev) => ({ ...prev, text: result, cursorPos: result.length }));
          }
        });
        return true;
      case 'filePicker': void openFilePicker(); return true;
      case 'deleteAttachment':
        setAttachmentState((prev) => ({ ...prev, deleteMode: !prev.deleteMode }));
        return true;
      case 'steer':
        setInputState((prev) => toggleSteerMode(prev));
        setMode((m) => (m === 'steer' ? 'idle' : 'steer'));
        return true;
      case 'cancel':
        if (goalState?.active) cancelGoal();
        // The session controller returns to idle when the aborted job finishes.
        try {
          queryEngine.abort?.('User cancelled (Ctrl+X)');
        } catch { /* The active job still owns the session until it finishes. */ }
        return true;
      case 'quit':
      case 'exit': requestExit(); return true;
      case 'toggleSidebar': setSidebarHidden((h) => !h); return true;
      case 'toggleAgentMode': applyUiMode(uiModeRef.current === 'plan' ? 'build' : 'plan'); return true;
      case 'toggleToolDetail': setToolOutputExpanded((v) => !v); return true;
      case 'cycleExecutionMode': {
        const order = ['build', 'plan', 'auto', 'goal'] as const;
        const idx = order.indexOf(uiModeRef.current);
        const next = order[(idx + 1) % order.length]!;
        applyUiMode(next);
        addSystemMsg(
          next === 'goal'
            ? 'Mode: goal — type your goal and press Enter.'
            : next === 'auto'
              ? 'Mode: auto — tools run without confirmation.'
              : next === 'plan'
                ? 'Mode: plan — read-only planning; edits are blocked.'
                : 'Mode: build — you confirm each operation.',
        );
        return true;
      }
      case 'help': addSystemMsg('Keys:\n' + keybindingManager.getHelpText() + '\n' + ESCAPE_HELP_LINE); return true;
      case 'historyPrev': historyPrev(); return true;
      case 'historyNext': historyNext(); return true;
      // closeOverlay/cancelMode/autocomplete cases removed with their schema
      // bindings: ESC lives in the focus stack, and tab is swallowed by the
      // editor base layer without needing a fake command.
      default:
        return false;
    }
  }, [
    startNewSession, clearTranscript, inputState.text, openFilePicker, requestExit,
    addSystemMsg, keybindingManager, historyPrev, historyNext, applyUiMode,
    goalState, queryEngine, cancelGoal, setInputState, setAttachmentState, setMode, uiModeRef, setSidebarHidden, setToolOutputExpanded, setShowPalette,
  ]);
}

function listTools(): string {
  const lines = toolRegistry.getAllTools().map((tool) => {
    let readOnly = false;
    try {
      readOnly = tool.isReadOnly?.({}) === true;
    } catch {
      // Some read-only predicates require populated input.
    }
    return `  - ${tool.name}${readOnly ? ' [read-only]' : ''}`;
  });
  return `Tools:\n${lines.join('\n')}`;
}

async function getStatusNotice(): Promise<string> {
  // @global-state /status displays the live workspace, mode and session ID.
  const state = getState();
  const profile = new UserProfileService();
  await profile.load();
  return `CWD: ${state.cwd}\nMode: ${state.permissionMode}\nLevel: ${profile.getLevel()}\nSession: ${state.sessionId}`;
}

async function updateUserLevel(level: string | undefined): Promise<string> {
  const profile = new UserProfileService();
  await profile.load();
  if (level && ['beginner', 'intermediate', 'advanced'].includes(level)) {
    profile.updateLevel(level as UserLevel);
    await profile.persist();
    return `Level set to: ${level}`;
  }
  return `Current level: ${profile.getLevel()}\nUsage: /level beginner|intermediate|advanced`;
}
