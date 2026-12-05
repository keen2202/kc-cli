// Shared async helpers — extracted to avoid repeated Promise.race
// boilerplate across the codebase (QUAL-05).

/**
 * Race a promise against a timeout.
 * Rejects with a TimeoutError if the timeout fires before the promise settles.
 */
class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TimeoutError';
  }
}

/**
 * Wrap a promise with a timeout.  If the timeout fires first the returned
 * promise is rejected with a {@link TimeoutError}.
 *
 * @param promise - The operation to protect.
 * @param ms      - Timeout in milliseconds.
 * @param message - Optional error message (defaults to "Timeout after Nms").
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message?: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = setTimeout(() => {
      reject(new TimeoutError(message ?? `Timeout after ${ms}ms`));
    }, ms);
    // Allow the process to exit even if this timer is still pending.
    if (typeof id === 'object' && typeof id.unref === 'function') {
      id.unref();
    }
    promise.then(
      (val) => { clearTimeout(id); resolve(val); },
      (err) => { clearTimeout(id); reject(err); },
    );
  });
}

/**
 * A queue that runs at most one task at a time.
 *
 * Used where a stream of inputs (e.g. `--json` mode lines arriving faster than
 * the engine can answer) would otherwise drive one shared resource
 * concurrently. `push` returns a promise for that task's own result.
 */
export interface SerialQueue {
  /** Enqueue `task`; resolves/rejects with that task's outcome. */
  push<T>(task: () => Promise<T>): Promise<T>;
  /** Tasks accepted but not yet started. */
  readonly pending: number;
  /** Whether a task is currently running. */
  readonly running: boolean;
}

export function createSerialQueue(): SerialQueue {
  let chain: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let running = false;

  return {
    push<T>(task: () => Promise<T>): Promise<T> {
      pending += 1;
      const run = chain.then(async () => {
        pending -= 1;
        running = true;
        try {
          return await task();
        } finally {
          running = false;
        }
      });
      // A failed task must not break the chain for the tasks behind it; the
      // caller still gets the rejection from `run`.
      chain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    get pending(): number {
      return pending;
    },
    get running(): boolean {
      return running;
    },
  };
}
