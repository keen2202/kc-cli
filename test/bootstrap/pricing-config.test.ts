// JT-12: versioned price profiles from configuration.
//
// Settings files may declare `pricing.profiles`; the engine uses them for
// measured cost and strict-dollar reservations, and `kc readiness
// --strict-dollar` blocks when none matches the selected provider/model.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigSchema } from '../../src/bootstrap/config';
import { loadJobReadinessForCwd } from '../../src/bootstrap/job-readiness';

const profile = {
  id: 'openai-gpt-4o',
  version: '2026-10-01',
  provider: 'openai',
  modelPattern: 'gpt-4o',
  inputPer1k: 2.5,
  outputPer1k: 10,
  source: 'provider pricing page (fixture)',
  updatedAt: '2026-10-01',
};

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kc-pricing-config-'));
});

afterEach(() => {
  try {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* best-effort */
  }
});

function writeProjectSettings(settings: Record<string, unknown>): void {
  fs.mkdirSync(path.join(workspace, '.kc-cli'), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, '.kc-cli', 'settings.json'),
    JSON.stringify(settings),
    'utf-8',
  );
}

describe('pricing configuration (JT-12)', () => {
  it('parses a versioned price profile with USD/defaulted metadata', () => {
    const parsed = ConfigSchema.parse({ pricing: { profiles: [profile] } });
    expect(parsed.pricing.profiles).toHaveLength(1);
    expect(parsed.pricing.profiles[0]).toMatchObject({
      id: profile.id,
      version: profile.version,
      provider: 'openai',
      modelPattern: 'gpt-4o',
      currency: 'USD',
      inputPer1k: 2.5,
      outputPer1k: 10,
    });
  });

  it('defaults to no profiles (no implicit prices)', () => {
    const parsed = ConfigSchema.parse({});
    expect(parsed.pricing.profiles).toEqual([]);
  });

  it('rejects negative prices and malformed profiles', () => {
    expect(() =>
      ConfigSchema.parse({ pricing: { profiles: [{ ...profile, inputPer1k: -1 }] } }),
    ).toThrow();
    expect(() =>
      ConfigSchema.parse({ pricing: { profiles: [{ ...profile, version: '' }] } }),
    ).toThrow();
  });

  it('uses project price profiles for strict-dollar readiness', async () => {
    writeProjectSettings({
      provider: 'openai',
      model: 'gpt-4o',
      pricing: { profiles: [profile] },
    });

    const report = await loadJobReadinessForCwd(workspace, {
      strict: false,
      strictDollar: true,
      probes: {
        sandbox: { present: true, backend: 'fixture', capability: 'real', canary: 'not-run' },
        testRunner: { available: true, command: 'npm test', source: 'configured' },
      },
    });

    const codes = report.blockers.map((blocker) => blocker.code);
    expect(codes).not.toContain('price_profile_missing');
  });

  it('blocks strict-dollar readiness when the profile does not match', async () => {
    writeProjectSettings({
      provider: 'openai',
      model: 'gpt-4o-mini',
      pricing: { profiles: [profile] },
    });

    const report = await loadJobReadinessForCwd(workspace, {
      strict: false,
      strictDollar: true,
      probes: {
        sandbox: { present: true, backend: 'fixture', capability: 'real', canary: 'not-run' },
        testRunner: { available: true, command: 'npm test', source: 'configured' },
      },
    });

    expect(report.blockers.map((blocker) => blocker.code)).toContain('price_profile_missing');
  });
});
