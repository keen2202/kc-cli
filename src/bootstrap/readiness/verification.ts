import type { JobIntent } from '../../core/job.js';
import { createCommandRegistry } from '../../executors/controlledCommand.js';
import type {
  JobReadinessArea, JobReadinessConfig, JobReadinessReport, ReadinessDiagnostics, TestRunnerReadinessProbe,
} from './protocol.js';

type ConfiguredChecks = NonNullable<JobReadinessConfig['job']['checks']>;
type ConfiguredCommands = NonNullable<JobReadinessConfig['job']['commands']>;

export function describeVerification(
  intent: JobIntent,
  configuredChecks: ConfiguredChecks,
  runner: TestRunnerReadinessProbe,
): JobReadinessReport['verification'] {
  return {
    required: intent !== 'inspect' || configuredChecks.length > 0,
    runner: runner.command ?? (configuredChecks.length > 0 ? 'job.checks' : null),
  };
}

export function evaluateApprovedChecks(
  configuredChecks: ConfiguredChecks,
  configuredCommands: ConfiguredCommands,
  workspaceRoot: string | undefined,
  verification: JobReadinessReport['verification'],
  area: JobReadinessArea,
  { addBlocker }: ReadinessDiagnostics,
): void {
  if (configuredChecks.length > 0) {
    const commandIds = new Set(configuredCommands.map((spec) => spec.commandId));
    const missing = [
      ...new Set(
        configuredChecks
          .filter((check) => !commandIds.has(check.commandId))
          .map((check) => check.commandId),
      ),
    ];
    const checkIds = configuredChecks.map((check) => check.id);
    const duplicateChecks = [...new Set(checkIds.filter((id, index) => checkIds.indexOf(id) !== index))];

    if (missing.length > 0) {
      addBlocker(
        'verification_command_missing',
        'needs_input',
        `Required checks reference unapproved command id(s): ${missing.join(', ')}.`,
        'Register each command under job.commands or remove the check; a contract can never add one.',
      );
      area.ok = false;
    }
    if (duplicateChecks.length > 0) {
      addBlocker(
        'verification_check_duplicate',
        'needs_input',
        `Duplicate required-check id(s): ${duplicateChecks.join(', ')}.`,
        'Give every check a unique id.',
      );
      area.ok = false;
    }

    verification.checks = configuredChecks.map((check) => ({
      id: check.id,
      commandId: check.commandId,
      required: check.required,
      approved: commandIds.has(check.commandId),
    }));
    verification.commands = configuredCommands.length;

    try {
      createCommandRegistry(configuredCommands, {
        workspaceRoot: workspaceRoot ?? process.cwd(),
      });
      if (area.ok) {
        area.detail =
          `configured checks=${configuredChecks.length} commands=${configuredCommands.length}`;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (missing.length === 0) {
        addBlocker(
          'verification_command_invalid',
          'needs_input',
          message,
          'Fix job.commands: unique ids, single-line commands, cwd inside the workspace, timeout within 1s..30min.',
        );
      }
      area.ok = false;
    }
  }
}

export function evaluateVerificationRunner(
  runner: TestRunnerReadinessProbe,
  verification: JobReadinessReport['verification'],
  area: JobReadinessArea,
  { addBlocker, addWarning }: ReadinessDiagnostics,
): void {
  if (verification.checks !== undefined) return;

  if (!runner.available) {
    const detail = 'No project test runner was detected, so required checks cannot be executed.';
    if (verification.required) {
      addBlocker(
        'verification_runner_missing',
        'verification_missing',
        detail,
        'Add a test script/config (e.g. package.json "test") or configure an approved verification command.',
      );
      area.ok = false;
    } else {
      addWarning('verification_not_required', `${detail} This inspect-only job does not require one.`);
    }
  } else {
    area.detail = `runner=${runner.command ?? 'detected'}`;
  }
}
