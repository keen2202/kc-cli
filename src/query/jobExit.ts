// Process exit-code projection for job outcomes (JT-06).
//
// Kept out of `main.ts` so every entry point (print, JSON, REPL, tests) can use
// the same rule without importing the CLI bootstrap:
//
//   * no versioned outcome → the legacy failure accumulator decides (back-compat
//     for jobs that predate the contract);
//   * any outcome present → outcomes are authoritative: 0 only when *every*
//     job succeeded; SIGTERM wins over plain cancellation; everything else
//     that is not a success is 1.

import { EXIT, exitCodeFor, type RunOutcome } from '../utils/exit-codes.js';
import { exitCodeForJobOutcome } from './JobOutcome.js';
import type { JobOutcome } from '../core/job.js';

export function exitCodeForJobRun(
  legacy: RunOutcome,
  outcomes: readonly JobOutcome[],
): number {
  if (outcomes.length === 0) return exitCodeFor(legacy);
  const codes = outcomes.map((outcome) => exitCodeForJobOutcome(outcome));
  if (codes.every((code) => code === EXIT.OK)) return EXIT.OK;
  if (codes.includes(EXIT.SIGTERM)) return EXIT.SIGTERM;
  if (codes.every((code) => code === EXIT.CANCELLED)) return EXIT.CANCELLED;
  return EXIT.FAILURE;
}
