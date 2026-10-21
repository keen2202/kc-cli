// JT-03/JT-05: operator-approved verification commands/checks from settings.

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigSchema } from '../../src/bootstrap/config';
import { loadJobReadinessForCwd } from '../../src/bootstrap/job-readiness';

describe('job command/check configuration', () => {
  it('defaults to no approved commands and no fixed checks', () => {
    const parsed = ConfigSchema.parse({});
    expect(parsed.job.commands).toEqual([]);
    expect(parsed.job.checks).toEqual([]);
  });

  it('parses approved commands and the fixed acceptance plan', () => {
    const parsed = ConfigSchema.parse({
      job: {
        commands: [
          { commandId: 'typecheck', command: 'npm run typecheck', timeoutMs: 120000, label: 'Type check', env: { CI: '1' } },
        ],
        checks: [
          { id: 'types', commandId: 'typecheck', required: true },
        ],
      },
    });

    expect(parsed.job.commands).toEqual([
      { commandId: 'typecheck', command: 'npm run typecheck', timeoutMs: 120000, label: 'Type check', env: { CI: '1' } },
    ]);
    expect(parsed.job.checks).toEqual([{ id: 'types', commandId: 'typecheck', required: true }]);
  });

  it('rejects empty command ids/commands and defaults required to true', () => {
    expect(() => ConfigSchema.parse({ job: { commands: [{ commandId: '', command: 'npm test' }] } })).toThrow();
    expect(() => ConfigSchema.parse({ job: { commands: [{ commandId: 'x', command: ' ' }] } })).toThrow();

    const parsed = ConfigSchema.parse({ job: { checks: [{ id: 'c', commandId: 'x' }] } });
    expect(parsed.job.checks[0]!.required).toBe(true);
  });

  it('feeds project settings into readiness with structured checks', async () => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-job-config-readiness-'));
    try {
      fs.mkdirSync(path.join(workspace, '.kc-cli'), { recursive: true });
      fs.writeFileSync(
        path.join(workspace, '.kc-cli', 'settings.json'),
        JSON.stringify({
          provider: 'openai',
          model: 'gpt-4o',
          job: {
            commands: [{ commandId: 'unit', command: 'npm test' }],
            checks: [{ id: 'unit-check', commandId: 'unit', required: true }],
          },
        }),
        'utf-8',
      );

      const report = await loadJobReadinessForCwd(workspace, {
        strict: false,
        probes: {
          sandbox: { present: true, backend: 'fixture', capability: 'real', canary: 'not-run' },
          testRunner: { available: false, command: null, source: 'missing' },
        },
      });

      expect(report.verification.required).toBe(true);
      expect(report.verification.runner).toBe('job.checks');
      expect(report.verification.checks).toEqual([
        { id: 'unit-check', commandId: 'unit', required: true, approved: true },
      ]);
      expect(report.verification.commands).toBe(1);
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
