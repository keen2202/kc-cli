import React, { useMemo, type ComponentProps } from 'react';
import type { GoalState, InteractionMode, SidebarData } from '../view-protocol.js';
import { StatusBar } from './StatusBarView.js';

type StatusBarProps = ComponentProps<typeof StatusBar>;
interface AppStatusBarProps extends Pick<StatusBarProps, 'provider' | 'model' | 'turnCount' | 'maxTurns'> {
  statusMode: StatusBarProps['mode'];
  mode: InteractionMode;
  goalState: GoalState | null;
  sessionStartTime: number;
  totalTokensUsed: number;
  tools: SidebarData['tools'];
}

export function AppStatusBar({
  statusMode, provider, model, mode, goalState, sessionStartTime, totalTokensUsed, tools, turnCount, maxTurns,
}: AppStatusBarProps) {
  // Status-bar live fields: the most recent running tool and overall progress.
  // Progress is iteration-based while a goal is active, otherwise turn-based.
  const runningTool = useMemo(() => {
    const running = (tools ?? []).filter((tool) => tool.status === 'running');
    return running[running.length - 1];
  }, [tools]);
  // Live elapsed for the running tool is ticked inside StatusBar from this
  // start timestamp (no per-second re-render here).
  const operationStartTime = mode === 'streaming' ? runningTool?.startTime : undefined;
  const progressPercent = goalState?.active
    ? (goalState.iteration / Math.max(1, goalState.maxIterations)) * 100
    : (turnCount / Math.max(1, maxTurns)) * 100;
  // ETA inputs (unit-based, tick-free): StatusBar self-ticks the elapsed time
  // and extrapolates over the remaining units, matching the progress semantics
  // (per goal iteration while a goal runs, else per turn).
  const queryStartTime = mode === 'streaming' ? sessionStartTime : undefined;
  const etaCompletedUnits = goalState?.active ? goalState.iteration : turnCount;
  const etaRemainingUnits = goalState?.active
    ? Math.max(0, goalState.maxIterations - goalState.iteration)
    : Math.max(0, maxTurns - turnCount);

  return (
    <StatusBar
      mode={statusMode}
      provider={provider}
      model={model}
      turnCount={turnCount}
      maxTurns={maxTurns}
      tokensUsed={totalTokensUsed}
      currentOperation={runningTool?.name}
      operationStartTime={operationStartTime}
      progressPercent={progressPercent}
      queryStartTime={queryStartTime}
      etaCompletedUnits={etaCompletedUnits}
      etaRemainingUnits={etaRemainingUnits}
    />
  );
}
