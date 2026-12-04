// Execution deadline kernel.
//
// Both controlled-execution paths — tool calls (`executors/operationExecutor`)
// and operator-approved verification commands (`executors/controlledCommand`) —
// need the same four mechanics: link the caller's abort signal, enforce a
// deadline, race the work against that deadline, and classify the result as
// completed / timed out / cancelled / failed.
//
// They each implemented that by hand. The duplication was not merely cosmetic:
// the two copies drifted on which failure wins when a timeout and a rejection
// race (see test/executors/execution-behavior-matrix.test.ts, which pins the
// intended behaviour before this extraction).
//
// What stays OUT of this module on purpose:
//   * authorization / permission policy
//   * sandbox wrapping decisions
//   * output truncation and result shaping
// Those are genuinely different between a tool call and a verification command.

export interface DeadlineOptions {
  /** Hard ceiling for the operation, in milliseconds. */
  timeoutMs: number;
  /** Caller's signal; aborting it cancels the operation. */
  parentSignal?: AbortSignal;
  /** Message used for the timeout error and for aborting the child controller. */
  timeoutMessage: string;
}

/** Result of running work under a deadline. */
export type SettledOutcome<T> =
  | { kind: 'completed'; value: T }
  | { kind: 'timeout' }
  | { kind: 'cancelled' }
  | { kind: 'error'; error: Error };

/**
 * Run `work` under a deadline and classify how it ended.
 *
 * Classification precedence is deliberate and must not be reordered:
 *   timeout > cancelled > error
 * A timeout that is observed must never be reported as a generic failure, and
 * an abort must never be reported as a spawn error.
 *
 * Never throws for timeout/cancellation — both are ordinary outcomes.
 */
export async function runWithinDeadline<T>(
  options: DeadlineOptions,
  work: (controller: AbortController) => Promise<T>,
): Promise<SettledOutcome<T>> {
  const { timeoutMs, parentSignal, timeoutMessage } = options;

  const controller = new AbortController();
  let timedOut = false;
  const wasAborted = parentSignal?.aborted === true;
  let onParentAbort: (() => void) | undefined;
  // A caller must still get a cancellation result if work ignores its signal.
  const cancellation = new Promise<never>((_resolve, reject) => {
    onParentAbort = () => {
      const reason = parentSignal?.reason;
      controller.abort(reason);
      reject(reason);
    };
    parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  });

  const timeoutError = new Error(timeoutMessage);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });

  try {
    const task = (async () => work(controller))();
    const value = await Promise.race([task, timeoutPromise, cancellation]);
    // A work promise that resolves after the deadline or an abort must still be
    // reported as the interruption, not as success.
    if (timedOut) return { kind: 'timeout' };
    if (wasAborted || controller.signal.aborted) return { kind: 'cancelled' };
    return { kind: 'completed', value };
  } catch (error) {
    if (timedOut) return { kind: 'timeout' };
    if (wasAborted || controller.signal.aborted) return { kind: 'cancelled' };
    return { kind: 'error', error: error instanceof Error ? error : new Error(String(error)) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onParentAbort) parentSignal?.removeEventListener('abort', onParentAbort);
  }
}
