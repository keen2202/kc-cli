import type {
  JobReadinessArea, JobReadinessConfig, JobReadinessProbes, JobReadinessReport, ReadinessDiagnostics,
} from './protocol.js';

function sandboxFix(osName: string): string {
  if (osName === 'win32') {
    return 'Install/start Docker Desktop or enable Windows Sandbox, then re-run readiness.';
  }
  if (osName === 'darwin') {
    return 'Install/start Docker Desktop (the macOS real backend), then re-run readiness.';
  }
  return 'Install bubblewrap (bwrap) or Docker, or configure sandbox.backend with a real backend, then re-run readiness.';
}

export function describeSandbox(probes: Pick<JobReadinessProbes, 'sandbox' | 'nativeSmoke'>): JobReadinessReport['sandbox'] {
  return {
    backend: probes.sandbox.backend,
    capability: probes.sandbox.capability,
    canary: probes.nativeSmoke?.sandboxCanary
      ?? probes.sandbox.canary
      ?? 'not-run',
  };
}

export function evaluateEnvironment(
  settings: JobReadinessConfig['sandbox'],
  sandbox: JobReadinessReport['sandbox'],
  strict: boolean,
  platform: string,
  area: JobReadinessArea,
  { addBlocker, addWarning }: ReadinessDiagnostics,
): void {
  area.detail =
    `backend=${sandbox.backend ?? 'none'} capability=${sandbox.capability} canary=${sandbox.canary}`;
  if (!settings.enabled) {
    if (strict) {
      addBlocker(
        'sandbox_disabled',
        'sandbox_unavailable',
        'Sandboxing is explicitly disabled, but a strict job requires a real execution boundary.',
        'Enable sandbox.enabled (or run a non-strict exploratory job knowingly).',
      );
      area.ok = false;
    } else {
      addWarning('sandbox_disabled', 'Sandboxing is disabled; commands would run unisolated.');
    }
  } else if (sandbox.canary === 'failed') {
    addBlocker(
      'sandbox_canary_failed',
      'sandbox_unavailable',
      `Sandbox backend "${sandbox.backend ?? 'unknown'}" is present but failed its execution canary.`,
      `Repair or replace the sandbox backend, then re-run readiness. ${sandboxFix(platform)}`,
    );
    area.ok = false;
  } else if (sandbox.capability !== 'real') {
    const requiresReal = strict || settings.failIfNoSandbox;
    const detail =
      `No verified real sandbox backend is available ` +
      `(backend=${sandbox.backend ?? 'none'}, capability=${sandbox.capability}).`;
    if (requiresReal) {
      addBlocker(
        'sandbox_unavailable',
        'sandbox_unavailable',
        detail,
        sandboxFix(platform),
      );
      area.ok = false;
    } else {
      addWarning(
        'sandbox_degraded',
        `${detail} Non-strict mode continues without isolation.`,
      );
    }
  }
}
