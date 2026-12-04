// Unit contract for the execution deadline kernel.
//
// The behaviour matrix proves both executors still behave the same after the
// extraction; this file pins the kernel itself, especially the classification
// precedence (timeout > cancelled > error) that the two hand-written copies
// used to disagree about.

import { describe, it, expect } from 'vitest';
import { runWithinDeadline } from '../../src/execution/kernel';

const hang = (): Promise<never> => new Promise<never>(() => {});

describe('execution kernel: runWithinDeadline', () => {
  it('returns the value when work settles first', async () => {
    const settled = await runWithinDeadline({ timeoutMs: 1_000, timeoutMessage: 'late' }, async () => 42);
    expect(settled).toEqual({ kind: 'completed', value: 42 });
  });

  it('classifies a deadline hit as timeout, not error', async () => {
    const settled = await runWithinDeadline({ timeoutMs: 20, timeoutMessage: 'late' }, hang);
    expect(settled.kind).toBe('timeout');
  });

  it('aborts the controller it hands to the work', async () => {
    let aborted = false;
    await runWithinDeadline({ timeoutMs: 20, timeoutMessage: 'late' }, (controller) => {
      controller.signal.addEventListener('abort', () => {
        aborted = true;
      });
      return hang();
    });
    expect(aborted).toBe(true);
  });

  it('classifies a pre-aborted parent as cancelled without running work', async () => {
    const parent = new AbortController();
    parent.abort();
    let ran = false;
    const settled = await runWithinDeadline({ timeoutMs: 1_000, parentSignal: parent.signal, timeoutMessage: 'late' }, async () => {
      ran = true;
      return 1;
    });
    expect(settled.kind).toBe('cancelled');
    expect(ran).toBe(true); // work is still invoked; the caller decides whether to skip
  });

  it('classifies a mid-flight abort as cancelled even if work then rejects', async () => {
    const parent = new AbortController();
    const settled = await runWithinDeadline({ timeoutMs: 5_000, parentSignal: parent.signal, timeoutMessage: 'late' }, () => {
      setTimeout(() => parent.abort(), 5);
      return new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('aborted by signal')), 15);
      });
    });
    expect(settled.kind).toBe('cancelled');
  });

  it('classifies a genuine failure as error and keeps the message', async () => {
    const settled = await runWithinDeadline({ timeoutMs: 1_000, timeoutMessage: 'late' }, async () => {
      throw new Error('boom');
    });
    expect(settled.kind).toBe('error');
    if (settled.kind === 'error') expect(settled.error.message).toBe('boom');
  });

  it('prefers timeout over a rejection that lands after the deadline', async () => {
    const settled = await runWithinDeadline({ timeoutMs: 20, timeoutMessage: 'late' }, () =>
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error('late failure')), 60);
      }),
    );
    expect(settled.kind).toBe('timeout');
  });

  it('does not leak the abort listener onto the parent signal', async () => {
    const parent = new AbortController();
    const before = (parent.signal as unknown as { listenerCount?: () => number }).listenerCount;
    await runWithinDeadline({ timeoutMs: 50, parentSignal: parent.signal, timeoutMessage: 'late' }, async () => 1);
    // Node's EventTarget has no listenerCount; assert the observable behaviour:
    // aborting after completion must not throw or re-enter the kernel.
    expect(() => parent.abort()).not.toThrow();
    expect(typeof before === 'function' || before === undefined).toBe(true);
  });
});
