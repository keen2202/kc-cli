import React, { useMemo, useRef } from 'react';
import type { ResumedSession } from '../../bootstrap/init-sequence.js';
import { getCapabilities } from '../../api/capabilities.js';
import type { QueryEngine } from '../../query/QueryEngine.js';
import { ExitConfirmDialog } from '../dialogs/ExitConfirmDialog.js';
import { FilePicker } from '../dialogs/FilePicker.js';
import { UIEventBus } from '../event-bus.js';
import { FocusStack } from '../focus-stack.js';
import { useAppInput } from '../hooks/useAppInput.js';
import { useCommandRouter } from '../hooks/useCommandRouter.js';
import { useComposerState } from '../hooks/useComposerState.js';
import { useExecutionMode } from '../hooks/useExecutionMode.js';
import { FocusStackProvider, FocusLayerMount } from '../hooks/useFocusLayer.js';
import { usePermissionQueue } from '../hooks/usePermissionQueue.js';
import { useSessionController } from '../hooks/useSessionController.js';
import { useStreamingEvents } from '../hooks/useStreamingEvents.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { ThemeProvider } from '../hooks/useTheme.js';
import { createDefaultKeybindings } from '../keybinding-manager.js';
import { getBreakpoint, computeOpenCodeLayout, getFrameHeight } from '../layout.js';
import { ComposerPanel } from '../panels/ComposerPanel.js';
import { TranscriptPanel } from '../panels/TranscriptPanel.js';
import { DEFAULT_THEME } from '../theme.js';
import type { ChatScrollHandle } from '../view-protocol.js';
import { AppStatusBar } from './AppStatusBar.js';
import { CommandPalette } from './CommandPalette.js';
import { ErrorBar } from './ErrorBar.js';
import { HeaderBar } from './HeaderBar.js';
import { Layout } from './Layout.js';
import { OperationSummary, synthesizeOperation, operationsFromTools } from './OperationSummary.js';
import { PermissionDialog } from './PermissionDialog.js';
import { SessionInfo } from './SessionInfo.js';
import { SidebarPanel } from './SidebarPanel.js';

interface AppOpenCodeProps {
  queryEngine: QueryEngine;
  provider: string;
  model: string;
  maxTurns: number;
  /** Session restored by kc --continue/--resume; seeded into the transcript once. */
  resumedSession?: ResumedSession;
  /**
   * JT-09: one-line summaries of interrupted jobs found at startup. Seeded as
   * system notices so a crash is visible in the UI, not only on stderr.
   */
  recoveryNotes?: string[];
}

function AppOpenCode({ queryEngine, provider, model: initialModel, maxTurns, resumedSession, recoveryNotes }: AppOpenCodeProps) {
  const eventBus = useMemo(() => new UIEventBus(), []);
  const keybindingManager = useMemo(() => createDefaultKeybindings(), []);
  const focusStack = useMemo(() => new FocusStack(), []);
  const chatScrollRef = useRef<ChatScrollHandle | null>(null);

  const transcript = useStreamingEvents(eventBus);
  const { messages, frozenChains, liveChain, sidebarData, activity, errors, totalTokensUsed } = transcript;
  const session = useSessionController({ queryEngine, provider, initialModel, eventBus, transcript, resumedSession, recoveryNotes });
  const { model, sessionId, turnCount, sessionStartTime, mode, addSystemMsg, runEngineTurn } = session;
  const composer = useComposerState(addSystemMsg);
  const { inputState, handleEditorMeasure, attachmentState, showFilePicker, fileItems, onFileSelect } = composer;
  const execution = useExecutionMode(runEngineTurn, composer.recordSubmission, addSystemMsg);
  const { uiMode, executionMode, executionModeRef, goalState, cancelGoal } = execution;
  const { permissionRequest, permissionLayer, showDiffDetail, closeDiffDetail } =
    usePermissionQueue(queryEngine, executionModeRef);
  const commands = useCommandRouter({ queryEngine, keybindingManager, messageCount: messages.length, composer, session, execution });
  const { showPalette, showExitConfirm, sidebarHidden, toolOutputExpanded, paletteCommands, dispatchCommand, submitInput } = commands;
  const { activeErrors, editorLayer, errorLayer, goalLayer } = useAppInput({
    focusStack, keybindingManager, chatScrollRef, composer, isStreaming: mode === 'streaming', errors,
    dispatchCommand, submitInput, cancelGoal, addSystemMsg,
  });

  // Status bar mode is derived live: any open overlay reports 'overlay' so the
  // bar tracks what actually owns the screen, not just the base interaction mode.
  // While an engine turn is in flight, refine 'streaming' with the live
  // activity from the event stream (executing tools / error) so the bar
  // reflects the real engine phase instead of a stale 'streaming' label.
  const overlayOpen =
    showExitConfirm || showPalette || showFilePicker || showDiffDetail || permissionRequest !== null;
  const statusMode: 'idle' | 'streaming' | 'executing' | 'error' | 'overlay' | 'steer' = overlayOpen
    ? 'overlay'
    : mode === 'streaming'
      ? (activity === 'executing' ? 'executing' : activity === 'error' ? 'error' : 'streaming')
      : mode;

  const hasError = activeErrors.length > 0;

  // Token ceiling for the session gauge: the active provider/model's real
  // context window instead of a hardcoded constant.
  const tokensMax = useMemo(
    () => getCapabilities(provider, model).maxContextWindow,
    [provider, model],
  );

  // Operation summary strip above the editor. Interactive mode shows the
  // pending tool as a confirm affordance; auto/goal show what is running live
  // (auto-approved, no confirmation). Steps/expected collapse on compact widths
  // and on short frames (compactVertical).
  const { width: termWidth, height: termHeight } = useTerminalSize();
  const layoutPolicy = computeOpenCodeLayout(termWidth, getFrameHeight(termHeight));
  const operationCompact =
    getBreakpoint(termWidth).density === 'compact' || layoutPolicy.compactVertical;
  const operationSummaryNode = useMemo(() => {
    if (permissionRequest && executionMode === 'interactive') {
      const op = synthesizeOperation(
        permissionRequest.toolName,
        permissionRequest.inputSummary,
        permissionRequest.diffs,
      );
      return <OperationSummary operations={[op]} mode="confirm" compact={operationCompact} />;
    }
    if (executionMode !== 'interactive') {
      const ops = operationsFromTools(sidebarData.tools ?? []);
      if (ops.length > 0) {
        return <OperationSummary operations={ops} mode="live" compact={operationCompact} autoApproved />;
      }
    }
    return null;
  }, [permissionRequest, executionMode, sidebarData.tools, operationCompact]);

  return (
    <FocusStackProvider value={focusStack}>
      {/* Focus layers (bottom → top): sibling order defines stack order for
          layers mounted in the same commit; later state-driven mounts push on
          top. Overlay layers register from within their own components. */}
      <FocusLayerMount layer={editorLayer} />
      {hasError && !goalState?.active && !permissionRequest && (
        <FocusLayerMount layer={errorLayer} />
      )}
      {goalState?.active && <FocusLayerMount layer={goalLayer} />}
      {permissionRequest && <FocusLayerMount layer={permissionLayer} />}
      <Layout
        sidebarHidden={sidebarHidden}
        headerBar={<HeaderBar provider={provider} model={model} uiMode={uiMode} />}
        errorBar={
          hasError ? (
            <ErrorBar errors={activeErrors} compact={layoutPolicy.compactVertical} />
          ) : null
        }
        operationSummary={operationSummaryNode}
        chatPanel={
          <TranscriptPanel
            messages={messages}
            frozenChains={frozenChains}
            liveChain={liveChain}
            scrollRef={chatScrollRef}
            toolOutputExpanded={toolOutputExpanded}
            isStreaming={mode === 'streaming'}
          />
        }
        editor={
          <ComposerPanel
            text={inputState.text}
            cursorPos={inputState.cursorPos}
            isSteerMode={inputState.steerMode ?? false}
            attachments={attachmentState.attachments}
            deleteMode={attachmentState.deleteMode}
            onMeasure={handleEditorMeasure}
          />
        }
        sessionInfo={
          <SessionInfo
            sessionId={sessionId}
            tokensUsed={totalTokensUsed}
            tokensMax={tokensMax}
            startTime={sessionStartTime}
          />
        }
        sidebar={<SidebarPanel data={sidebarData} />}
        statusBar={
          <AppStatusBar
            statusMode={statusMode}
            mode={mode}
            provider={provider}
            model={model}
            turnCount={turnCount}
            maxTurns={maxTurns}
            totalTokensUsed={totalTokensUsed}
            tools={sidebarData.tools}
            goalState={goalState}
            sessionStartTime={sessionStartTime}
          />
        }
        overlay={
          showDiffDetail && permissionRequest ? (
            <PermissionDialog
              request={permissionRequest}
              onClose={closeDiffDetail}
              maxRows={layoutPolicy.overlayMaxRows}
            />
          ) : showPalette ? (
            <CommandPalette
              commands={paletteCommands}
              onClose={commands.closePalette}
              maxRows={layoutPolicy.overlayMaxRows}
              maxWidth={layoutPolicy.overlayMaxWidth}
            />
          ) : showFilePicker ? (
            <FilePicker
              files={fileItems}
              onSelect={onFileSelect}
              onCancel={composer.closeFilePicker}
              maxRows={layoutPolicy.overlayMaxRows}
              maxWidth={layoutPolicy.overlayMaxWidth}
            />
          ) : showExitConfirm ? (
            <ExitConfirmDialog
              onConfirm={commands.confirmExit}
              onCancel={commands.closeExitConfirm}
            />
          ) : null
        }
      />
    </FocusStackProvider>
  );
}

interface AppRootProps {
  queryEngine: QueryEngine;
  provider?: string;
  model?: string;
  maxTurns?: number;
  themeName?: string;
  /** Session restored by kc --continue/--resume before the UI started. */
  resumedSession?: ResumedSession;
  /** JT-09: interrupted-job notices reported at startup. */
  recoveryNotes?: string[];
}

export function AppRoot({ queryEngine, provider, model, maxTurns, themeName, resumedSession, recoveryNotes }: AppRootProps) {
  return (
    <ThemeProvider initialTheme={themeName || DEFAULT_THEME}>
      <AppOpenCode
        queryEngine={queryEngine}
        provider={provider || 'unknown'}
        model={model || 'unknown'}
        maxTurns={maxTurns || 50}
        resumedSession={resumedSession}
        recoveryNotes={recoveryNotes}
      />
    </ThemeProvider>
  );
}
