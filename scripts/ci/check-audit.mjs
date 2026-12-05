#!/usr/bin/env node
// Dependency security audit gate (audit round3 T23/L4).
//
// Runs `npm audit --json` and fails closed on any unexempted high/critical
// advisory or on any expired exemption. Exemptions must be explicitly dated,
// narrowly scoped to a single GHSA identifier, and removed as soon as the
// tracked major-version upgrade lands.

import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const AUDIT_EXEMPTIONS = [
  {
    id: 'GHSA-mrhx-c7xc-m3w5',
    packageName: 'zod',
    added: '2026-12-05',
    expires: '2027-03-05',
    reason:
      'Fix requires breaking zod@4 upgrade (explicit non-goal in docs/specs/refactor-2026-12-spec.md §3.3; @modelcontextprotocol/sdk also pins zod@3).',
  },
];

const BLOCKED_SEVERITIES = new Set(['high', 'critical']);

function extractAdvisoryId(url) {
  if (typeof url !== 'string') return null;
  const match = url.match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i);
  return match ? match[0].toUpperCase() : null;
}

/**
 * Evaluate an `npm audit --json` report against blocked severities and
 * time-bounded exemptions. Pure function for deterministic testing.
 */
export function evaluateAuditReport(report, options = {}) {
  const exemptions = options.exemptions ?? AUDIT_EXEMPTIONS;
  const now = options.now ?? new Date();

  if (!report || typeof report !== 'object' || !report.vulnerabilities || typeof report.vulnerabilities !== 'object') {
    return {
      ok: false,
      blocked: [],
      exempted: [],
      expiredExemptions: [],
      error: 'Invalid npm audit JSON report: missing vulnerabilities object',
    };
  }

  const today = now.toISOString().slice(0, 10);
  const activeExemptions = new Map();
  const expiredExemptions = [];

  for (const exemption of exemptions) {
    const id = exemption.id.toUpperCase();
    if (typeof exemption.expires !== 'string' || today > exemption.expires) {
      expiredExemptions.push(exemption);
    } else {
      activeExemptions.set(id, exemption);
    }
  }

  const seenBlocked = new Map();
  const seenExempted = new Map();

  for (const [pkgName, entry] of Object.entries(report.vulnerabilities)) {
    const viaList = Array.isArray(entry?.via) ? entry.via : [];
    for (const via of viaList) {
      if (!via || typeof via !== 'object') continue;
      const severity = String(via.severity ?? entry.severity ?? '').toLowerCase();
      if (!BLOCKED_SEVERITIES.has(severity)) continue;

      const id = extractAdvisoryId(via.url) ?? `source:${via.source ?? pkgName}`;
      const record = {
        id,
        packageName: via.name ?? pkgName,
        severity,
        title: via.title ?? 'Unknown advisory',
        url: via.url ?? '',
      };

      const exemption = activeExemptions.get(id.toUpperCase());
      if (exemption && (!exemption.packageName || exemption.packageName === record.packageName)) {
        seenExempted.set(id, { ...record, expires: exemption.expires, reason: exemption.reason });
      } else {
        seenBlocked.set(`${id}:${record.packageName}`, record);
      }
    }
  }

  const blocked = [...seenBlocked.values()];
  const exempted = [...seenExempted.values()];
  const ok = blocked.length === 0 && expiredExemptions.length === 0;
  return { ok, blocked, exempted, expiredExemptions, error: null };
}

function runCli() {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npmCmd, ['audit', '--json'], {
    encoding: 'utf-8',
    maxBuffer: 16 * 1024 * 1024,
  });

  if (result.error) {
    console.error(`[check-audit] FAIL: unable to execute npm audit: ${result.error.message}`);
    process.exit(1);
  }

  let report;
  try {
    report = JSON.parse(result.stdout || '');
  } catch (error) {
    console.error(`[check-audit] FAIL: could not parse npm audit JSON (${error instanceof Error ? error.message : String(error)})`);
    if (result.stderr) console.error(result.stderr.trim());
    process.exit(1);
  }

  if (report.error) {
    console.error(`[check-audit] FAIL: npm audit reported an error: ${report.error.summary ?? JSON.stringify(report.error)}`);
    process.exit(1);
  }

  const evaluation = evaluateAuditReport(report);

  for (const item of evaluation.exempted) {
    console.log(
      `[check-audit] EXEMPT (until ${item.expires}): ${item.id} (${item.packageName}, ${item.severity}) — ${item.reason}`,
    );
  }

  if (!evaluation.ok) {
    if (evaluation.error) console.error(`[check-audit] FAIL: ${evaluation.error}`);
    for (const exp of evaluation.expiredExemptions) {
      console.error(`[check-audit] FAIL: expired exemption ${exp.id} (${exp.packageName}, expired ${exp.expires})`);
    }
    for (const item of evaluation.blocked) {
      console.error(`[check-audit] FAIL: unexempted ${item.severity} advisory ${item.id} in ${item.packageName}: ${item.title} (${item.url})`);
    }
    process.exit(1);
  }

  console.log(
    `[check-audit] OK: 0 unexempted high/critical advisories (${evaluation.exempted.length} explicitly-dated exemption(s))`,
  );
}

const isEntrypoint = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isEntrypoint) runCli();
