import { useCallback, useRef, useState } from 'react';
import { updateState } from '../../bootstrap/state.js';
import type { ExecutionMode, GoalState, UiMode } from '../view-protocol.js';

export function useExecutionMode(
  runEngineTurn: (text: string) => Promise<string>,
  recordSubmission: (text: string) => void,
  addSystemMsg: (content: string) => void,
) {
  // Unified UI mode: what the agent does (build/plan) and how autonomously it
  // runs (auto/goal) live on one four-state dial cycled by Shift+Tab/Ctrl+G.
  // Refs mirror the latest values so stable closures (permission handler,
  // keybinding dispatch) always read the current mode.
  const [uiMode, setUiMode] = useState<UiMode>('build');
  const uiModeRef = useRef<UiMode>('build');
  const executionModeRef = useRef<ExecutionMode>('interactive');
  // Execution automation level derived from uiMode (build/plan are interactive).
  const executionMode: ExecutionMode =
    uiMode === 'auto' ? 'auto' : uiMode === 'goal' ? 'goal' : 'interactive';
  const [goalState, setGoalState] = useState<GoalState | null>(null);
  const goalCancelledRef = useRef(false);

  // Switch the unified UI mode. Auto/Goal route tool authorization through the
  // classifier (permissionMode 'auto') and auto-approve in the UI; Build
  // restores the ask-based confirmation flow; Plan forces the read-only
  // permission mode.
  const applyUiMode = useCallback((next: UiMode) => {
    uiModeRef.current = next;
    setUiMode(next);
    executionModeRef.current = next === 'auto' ? 'auto' : next === 'goal' ? 'goal' : 'interactive';
    updateState({
      permissionMode: next === 'build' ? 'default' : next === 'plan' ? 'plan' : 'auto',
    });
  }, []);

  // Goal mode: iterate the engine toward a high-level goal until the model
  // signals GOAL_ACHIEVED, the iteration cap is hit, or the user cancels (Esc).
  const runGoal = useCallback(async (goal: string) => {
    const maxIterations = 10;
    goalCancelledRef.current = false;
    setGoalState({ goal, iteration: 0, maxIterations, active: true });
    recordSubmission(goal);
    addSystemMsg(
      `[Goal mode] Working toward: ${goal}\n` +
      `Iterating up to ${maxIterations} times or until GOAL_ACHIEVED. Press Esc to stop.`,
    );

    let prompt =
      `Goal: ${goal}\n\n` +
      `Work autonomously toward this goal. When it is fully achieved, reply with the ` +
      `token GOAL_ACHIEVED on its own line. Otherwise keep making concrete progress.`;

    let achieved = false;
    for (let i = 0; i < maxIterations; i++) {
      if (goalCancelledRef.current) break;
      setGoalState((g) => (g ? { ...g, iteration: i + 1 } : g));
      const text = await runEngineTurn(prompt);
      if (/\bGOAL_ACHIEVED\b/.test(text)) {
        achieved = true;
        break;
      }
      prompt =
        `The goal is not yet complete: ${goal}\n` +
        `Continue working toward it. Reply GOAL_ACHIEVED when fully done.`;
    }

    setGoalState((g) => (g ? { ...g, active: false } : g));
    if (goalCancelledRef.current) {
      addSystemMsg('[Goal mode] Stopped by user.');
    } else if (achieved) {
      addSystemMsg('[Goal mode] Goal achieved.');
    } else {
      addSystemMsg(`[Goal mode] Reached iteration limit (${maxIterations}) without GOAL_ACHIEVED.`);
    }
  }, [runEngineTurn, recordSubmission, addSystemMsg]);

  const cancelGoal = useCallback(() => { goalCancelledRef.current = true; }, []);
  return { uiMode, uiModeRef, executionMode, executionModeRef, goalState, applyUiMode, runGoal, cancelGoal };
}
