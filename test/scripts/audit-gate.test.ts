import { describe, expect, it } from 'vitest';
import { AUDIT_EXEMPTIONS, evaluateAuditReport } from '../../scripts/ci/check-audit.mjs';

function makeReport(vulnerabilities: Record<string, unknown>) {
  return { auditReportVersion: 2, vulnerabilities };
}

describe('dependency audit gate (check-audit)', () => {
  it('passes when there are no high or critical advisories', () => {
    const result = evaluateAuditReport(
      makeReport({
        example: {
          name: 'example',
          severity: 'moderate',
          via: [{ source: 1, name: 'example', severity: 'moderate', title: 'mod', url: 'https://github.com/advisories/GHSA-1111-2222-3333' }],
        },
      }),
      { now: new Date('2026-12-05T00:00:00Z') },
    );
    expect(result.ok).toBe(true);
    expect(result.blocked).toEqual([]);
  });

  it('fails closed on any unexempted high or critical advisory', () => {
    const result = evaluateAuditReport(
      makeReport({
        ws: {
          name: 'ws',
          severity: 'high',
          via: [{ source: 2, name: 'ws', severity: 'high', title: 'DoS', url: 'https://github.com/advisories/GHSA-37g9-w4hg-h9qr' }],
        },
      }),
      { now: new Date('2026-12-05T00:00:00Z') },
    );
    expect(result.ok).toBe(false);
    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0]).toMatchObject({ id: 'GHSA-37G9-W4HG-H9QR', packageName: 'ws', severity: 'high' });
  });

  it('allows an active explicitly-dated exemption and rejects it once expired', () => {
    const zodReport = makeReport({
      zod: {
        name: 'zod',
        severity: 'high',
        via: [{ source: 1243066, name: 'zod', severity: 'high', title: 'Zod DoS', url: 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5' }],
      },
    });

    const beforeExpiry = evaluateAuditReport(zodReport, { now: new Date('2026-12-05T00:00:00Z') });
    expect(beforeExpiry.ok).toBe(true);
    expect(beforeExpiry.exempted).toHaveLength(1);
    expect(beforeExpiry.exempted[0]?.id).toBe('GHSA-MRHX-C7XC-M3W5');

    const afterExpiry = evaluateAuditReport(zodReport, { now: new Date('2027-03-06T00:00:00Z') });
    expect(afterExpiry.ok).toBe(false);
    expect(afterExpiry.expiredExemptions).toHaveLength(AUDIT_EXEMPTIONS.length);
    expect(afterExpiry.blocked).toHaveLength(1);
  });

  it('fails closed on malformed audit JSON', () => {
    const result = evaluateAuditReport({ error: { summary: 'network error' } }, { now: new Date('2026-12-05T00:00:00Z') });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('missing vulnerabilities');
  });
});
