/**
 * Offline AGP lab CLI.
 *
 * Subcommands: status | list | archive | evaluate
 * promote / rollback / report arrive in T7.
 *
 * Usage:
 *   npx tsx scripts/agp/cli.ts status [--root <dir>]
 *   npx tsx scripts/agp/cli.ts list [--root <dir>] [artifactId]
 *   npx tsx scripts/agp/cli.ts archive --root <dir> <artifactId> <variantId>
 *   npx tsx scripts/agp/cli.ts evaluate --baseline-run <dir> --candidate-run <dir>
 *        [--root <dir>] [--repeats 3] [--variant-id <id>] [--artifact-id <id>]
 *
 * `status` with no lab data prints an empty state and exits 0.
 * `evaluate` never mutates the catalog — it only writes an immutable gate report.
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolveLabPaths, type LabPaths } from './lab-paths.js';
import { VersionStore } from './version-store.js';
import { OverlayStore, computeOverlayPayloadHash } from './overlay-store.js';
import { EvidenceStore } from './evidence-store.js';
import { loadCatalog } from './catalog-writer.js';
import { evaluateAcceptance, type AcceptanceGateResult } from './acceptance-gate.js';
import {
  promoteVariant,
  rollbackActive,
  recoverPendingPromotion,
  tryAcquirePromoteLock,
  releasePromoteLock,
} from './promotion.js';
import { runFailureRecoveryE2e } from './e2e.js';
import { buildCanaryReport, suggestRollback } from './report.js';
import {
  combineTaskSetHashes,
  type EvidenceIdentity,
} from './evaluator-backend.js';
import {
  GATE_POLICY_VERSION,
  loadEvalSet,
  loadTaskRecords,
  aggregateSplitResult,
  type SplitResult,
  type TaskResult,
} from '../eval/metrics.js';

interface CliArgs {
  command: string;
  root: string | undefined;
  positional: string[];
  flags: Record<string, string>;
}

function parseArgs(argv: string[]): CliArgs {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  let command = '';

  const valueFlags = new Set([
    '--root',
    '--baseline-run',
    '--candidate-run',
    '--repeats',
    '--variant-id',
    '--artifact-id',
    '--operator',
    '--reason',
  ]);
  const booleanFlags = new Set(['--yes', '--no-promote']);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (booleanFlags.has(arg)) {
      flags[arg.slice(2)] = 'true';
      continue;
    }
    if (valueFlags.has(arg)) {
      const value = argv[++i];
      if (!value) {
        throw new Error(`${arg} requires a value`);
      }
      flags[arg.slice(2)] = value;
      continue;
    }
    if (arg.startsWith('--')) {
      throw new Error(`unknown flag: ${arg}`);
    }
    if (!command) {
      command = arg;
      continue;
    }
    positional.push(arg);
  }

  return { command, root: flags.root, positional, flags };
}

function ensureStores(paths: LabPaths): {
  versions: VersionStore;
  overlays: OverlayStore;
  evidence: EvidenceStore;
} {
  const versions = new VersionStore(paths);
  const overlays = new OverlayStore(paths, versions);
  const evidence = new EvidenceStore(paths);
  return { versions, overlays, evidence };
}

function hasAnyLabData(paths: LabPaths): boolean {
  return (
    fs.existsSync(paths.catalogPath) ||
    fs.existsSync(paths.versionsPath) ||
    fs.existsSync(paths.overlaysPath) ||
    fs.existsSync(paths.evidenceDir)
  );
}

function cmdStatus(paths: LabPaths): number {
  console.log('AGP offline lab');
  console.log(`  root: ${paths.root}`);

  if (!hasAnyLabData(paths)) {
    console.log('  catalog: missing');
    console.log('  artifacts: 0');
    console.log('  variants: 0');
    console.log('  evidence: 0');
    console.log('  (empty — no lab data yet)');
    return 0;
  }

  const catalogLoad = loadCatalog(paths.catalogPath);
  console.log(`  catalog: ${catalogLoad.state}`);

  const { versions, overlays, evidence } = ensureStores(paths);
  const artifactIds = overlays.listArtifacts();
  let variantCount = 0;
  for (const id of artifactIds) {
    variantCount += overlays.listVariants(id).length;
  }
  const evidenceCount = evidence.list().length;

  console.log(`  artifacts: ${artifactIds.length}`);
  console.log(`  variants: ${variantCount}`);
  console.log(`  evidence: ${evidenceCount}`);
  console.log(`  lineages: ${versions.listArtifacts().length}`);

  for (const id of artifactIds) {
    const baseline = overlays.getBaseline(id);
    const variants = overlays.listVariants(id);
    const promoted = variants.filter(v => v.status === 'promoted');
    const active = promoted.length > 0 ? promoted[promoted.length - 1].variantId : null;
    console.log(`    ${id}`);
    console.log(`      kind=${baseline?.kind ?? '?'} baseHash=${baseline?.baseHash ?? '?'} active=${active ?? 'null'}`);
    for (const v of variants) {
      console.log(`      - ${v.variantId} status=${v.status} evidence=${v.evidenceRef ? v.evidenceRef.slice(0, 20) + '…' : '(none)'}`);
    }
  }
  return 0;
}

function cmdList(paths: LabPaths, positional: string[]): number {
  const { overlays, evidence } = ensureStores(paths);
  const artifactFilter = positional[0];

  if (!hasAnyLabData(paths)) {
    console.log('(empty — no lab data yet)');
    return 0;
  }

  const ids = artifactFilter
    ? overlays.listArtifacts().filter(id => id === artifactFilter)
    : overlays.listArtifacts();

  if (ids.length === 0) {
    console.log(artifactFilter ? `no artifact ${artifactFilter}` : '(no artifacts)');
    return 0;
  }

  for (const id of ids) {
    const baseline = overlays.getBaseline(id);
    console.log(`${id}`);
    console.log(`  kind: ${baseline?.kind ?? '?'}`);
    console.log(`  baseHash: ${baseline?.baseHash ?? '?'}`);
    console.log(`  baseline: ${baseline?.description?.slice(0, 120) ?? ''}`);
    const variants = overlays.listVariants(id);
    if (variants.length === 0) {
      console.log('  variants: (none)');
      continue;
    }
    console.log('  variants:');
    for (const v of variants) {
      console.log(
        `    ${v.variantId}  status=${v.status}  parent=${v.parentVariantId ?? 'null'}  evidence=${v.evidenceRef || '(none)'}`
      );
    }
  }

  const hashes = evidence.list();
  console.log(`evidence files: ${hashes.length}`);
  return 0;
}

function cmdArchive(paths: LabPaths, positional: string[]): number {
  const artifactId = positional[0];
  const variantId = positional[1];
  if (!artifactId || !variantId) {
    console.error('usage: archive <artifactId> <variantId>');
    return 2;
  }
  const { overlays } = ensureStores(paths);
  const result = overlays.archive(artifactId, variantId);
  if (!result.ok) {
    console.error(`archive failed: ${result.reason}`);
    return 1;
  }
  console.log(`archived ${artifactId}/${variantId} → ${result.variant.status}`);
  return 0;
}

function splitFromRecords(records: TaskResult[], split: string): SplitResult {
  return aggregateSplitResult(records.filter(r => r.split === split));
}

function taskIds(records: TaskResult[], split: string): string[] {
  return records.filter(r => r.split === split).map(r => r.taskId);
}

function runDirList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter(value => typeof value === 'string' && value.length > 0))];
}

interface ArmRun {
  dir: string;
  records: TaskResult[];
  runId: string;
  identity: EvidenceIdentity | null;
  meta: {
    runId?: string;
    split?: string;
    setSource?: string;
    identity?: EvidenceIdentity;
  };
}

function loadArmRun(dir: string): ArmRun {
  const records = loadTaskRecords(dir);
  let meta: ArmRun['meta'] = {};
  const metaPath = path.join(dir, 'meta.json');
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as ArmRun['meta'];
    } catch {
      meta = {};
    }
  }
  const runId =
    typeof meta.runId === 'string' && meta.runId
      ? meta.runId
      : (records[0]?.runId ?? path.basename(dir));
  const identity =
    meta.identity && typeof meta.identity === 'object' ? meta.identity : null;
  return { dir, records, runId, identity, meta };
}

function mergeRunIdentities(
  identities: EvidenceIdentity[],
  repeatCount: number,
  taskSetHash?: string,
): EvidenceIdentity | null {
  const present = identities.filter((identity): identity is EvidenceIdentity => !!identity);
  if (present.length === 0) return null;
  const first = present[0]!;
  return {
    ...first,
    ...(taskSetHash ? { taskSetHash } : {}),
    runIds: uniqueStrings(present.flatMap(identity => identity.runIds)),
    repeatIndex: -1,
    repeatCount,
  };
}

function expectedTaskIdsFor(runs: ArmRun[], split: string): string[] | undefined {
  for (const run of runs) {
    if (run.meta.split && run.meta.split !== split) continue;
    if (typeof run.meta.setSource === 'string' && fs.existsSync(run.meta.setSource)) {
      const set = loadEvalSet(run.meta.setSource);
      if (set.split === split) return set.tasks.map(task => task.taskId);
    }
  }
  const ids = uniqueStrings(runs.flatMap(run => taskIds(run.records, split)));
  return ids.length > 0 ? ids : undefined;
}

/**
 * T6 + JT-15 evaluate: compare one or more eval-run directories per arm and
 * write an immutable, identity-bound gate report. Never mutates the catalog.
 *
 * `--repeats` is only the caller's expectation. Observed repeats are derived
 * from DISTINCT completed run ids; duplicate ids never inflate the sample and
 * a single run labeled `--repeats 3` is blocked.
 */
function cmdEvaluate(paths: LabPaths, flags: Record<string, string>): number {
  const baselineDirs = runDirList(flags['baseline-run']);
  const candidateDirs = runDirList(flags['candidate-run']);
  if (baselineDirs.length === 0 || candidateDirs.length === 0) {
    console.error(
      'usage: evaluate --baseline-run <dir[,dir...]> --candidate-run <dir[,dir...]> ' +
        '[--repeats 3] [--variant-id id] [--artifact-id id]'
    );
    return 2;
  }

  const baselineRuns = baselineDirs.map(loadArmRun);
  const candidateRuns = candidateDirs.map(loadArmRun);
  const baselineRecords = baselineRuns.flatMap(run => run.records);
  const candidateRecords = candidateRuns.flatMap(run => run.records);
  if (baselineRecords.length === 0 || candidateRecords.length === 0) {
    console.error('baseline or candidate run has no task records');
    return 1;
  }

  const baselineRunIds = uniqueStrings(baselineRuns.map(run => run.runId));
  const candidateRunIds = uniqueStrings(candidateRuns.map(run => run.runId));
  const observedRepeats = Math.min(baselineRunIds.length, candidateRunIds.length);
  const declared = Number(flags.repeats ?? '');
  const expectedRepeats = Number.isFinite(declared) && declared > 0 ? declared : observedRepeats;

  const baselineSplits = {
    heldIn: splitFromRecords(baselineRecords, 'held-in'),
    heldOut: splitFromRecords(baselineRecords, 'held-out'),
  };
  const candidateSplits = {
    heldIn: splitFromRecords(candidateRecords, 'held-in'),
    heldOut: splitFromRecords(candidateRecords, 'held-out'),
  };

  const allIdentities = [...baselineRuns, ...candidateRuns]
    .map(run => run.identity)
    .filter((identity): identity is EvidenceIdentity => !!identity);
  const mergedTaskSetHash =
    allIdentities.length > 0
      ? combineTaskSetHashes(allIdentities.map(identity => identity.taskSetHash))
      : undefined;
  let baselineIdentity = mergeRunIdentities(
    baselineRuns.map(run => run.identity).filter((i): i is EvidenceIdentity => !!i),
    observedRepeats,
    mergedTaskSetHash,
  );
  let candidateIdentity = mergeRunIdentities(
    candidateRuns.map(run => run.identity).filter((i): i is EvidenceIdentity => !!i),
    observedRepeats,
    mergedTaskSetHash,
  );

  // Bind candidate identity to the overlay payload/baseline when the caller
  // named the artifact. Promotion later re-checks the same binding.
  const artifactId = flags['artifact-id'] ?? candidateIdentity?.artifactId ?? null;
  const variantId = flags['variant-id'] ?? candidateIdentity?.variantId ?? null;
  const { overlays } = ensureStores(paths);
  let canonicalPayloadHash = candidateIdentity?.canonicalPayloadHash ?? null;
  let baseHash = candidateIdentity?.baseHash ?? null;
  if (artifactId && variantId) {
    const variant = overlays.getVariant(artifactId, variantId);
    const baseline = overlays.getBaseline(artifactId);
    if (variant) canonicalPayloadHash = computeOverlayPayloadHash(variant.payload);
    if (baseline) baseHash = baseline.baseHash;
    if (candidateIdentity) {
      candidateIdentity = {
        ...candidateIdentity,
        artifactId,
        variantId,
        canonicalPayloadHash,
        baseHash,
      };
    }
    if (baselineIdentity) {
      baselineIdentity = { ...baselineIdentity, baseHash: null };
    }
  }

  const costKnown = [
    baselineSplits.heldIn,
    baselineSplits.heldOut,
    candidateSplits.heldIn,
    candidateSplits.heldOut,
  ].every(split => (split.costKnown ?? 0) >= split.tasks);
  const evidenceClass =
    candidateSplits.heldIn.evidenceClass ??
    candidateSplits.heldOut.evidenceClass ??
    candidateIdentity?.evidenceClass ??
    'unknown';
  const safetyStatus =
    candidateSplits.heldIn.safetyObserved && candidateSplits.heldOut.safetyObserved
      ? 'observed'
      : 'unknown';

  const gateInput = {
    baseline: baselineSplits,
    candidate: candidateSplits,
    expectedRepeats,
    baselineRunIds,
    candidateRunIds,
    baselineIdentity: baselineIdentity ?? undefined,
    candidateIdentity: candidateIdentity ?? undefined,
    heldInTaskIds: uniqueStrings(taskIds(baselineRecords, 'held-in')),
    heldOutTaskIds: uniqueStrings(taskIds(baselineRecords, 'held-out')),
    candidateHeldInTaskIds: uniqueStrings(taskIds(candidateRecords, 'held-in')),
    candidateHeldOutTaskIds: uniqueStrings(taskIds(candidateRecords, 'held-out')),
    expectedHeldInTaskIds: expectedTaskIdsFor(baselineRuns, 'held-in'),
    expectedHeldOutTaskIds: expectedTaskIdsFor(baselineRuns, 'held-out'),
    costKnown,
    evidenceClass,
  };

  const result = evaluateAcceptance(gateInput);

  const evidence = new EvidenceStore(paths);
  const identityBase = candidateIdentity ?? baselineIdentity;
  const identity: EvidenceIdentity | null = identityBase
    ? {
        ...identityBase,
        artifactId,
        variantId,
        canonicalPayloadHash,
        baseHash,
        taskSetHash: mergedTaskSetHash ?? identityBase.taskSetHash,
        runIds: uniqueStrings([
          ...(baselineIdentity?.runIds ?? []),
          ...(candidateIdentity?.runIds ?? []),
        ]),
        repeatIndex: -1,
        repeatCount: observedRepeats,
        gatePolicyVersion: GATE_POLICY_VERSION,
        evidenceClass,
        safetyStatus,
      }
    : null;

  const content: Record<string, unknown> = {
    format: 'kc.agp.gate_report.v2',
    artifactId,
    variantId,
    baselineRunId: baselineDirs.join(','),
    candidateRunId: candidateDirs.join(','),
    baselineRunIds,
    candidateRunIds,
    evaluatedAt: Date.now(),
    expectedRepeats,
    observedRepeats,
    repeats: expectedRepeats,
    gate: result as AcceptanceGateResult,
    splits: {
      baseline: baselineSplits,
      candidate: candidateSplits,
    },
  };
  if (identity) {
    content.identity = identity;
    content.runIds = identity.runIds;
    content.taskSetHash = identity.taskSetHash;
    content.evaluatorHash = identity.evaluatorHash;
    content.gatePolicyVersion = identity.gatePolicyVersion;
  }

  const written = evidence.write(
    identity
      ? { kind: 'gate-report', identity, content }
      : { kind: 'gate-report', content },
  );

  console.log(
    JSON.stringify(
      {
        ...result,
        observedRepeats,
        expectedRepeats,
        evidenceRef: written.evidenceHash,
        readOnly: written.readOnly,
      },
      null,
      2
    )
  );
  return result.accept ? 0 : 1;
}

function cmdPromote(paths: LabPaths, positional: string[], flags: Record<string, string>): number {
  const artifactId = flags['artifact-id'] ?? positional[0];
  const variantId = flags['variant-id'] ?? positional[1];
  if (!artifactId || !variantId) {
    console.error('usage: promote <artifactId> <variantId> --yes [--operator name] [--reason text]');
    return 2;
  }
  const lock = tryAcquirePromoteLock(paths);
  if (!lock.ok) {
    console.error(`promote lock held: ${lock.lockPath}`);
    return 1;
  }
  try {
    const { overlays, evidence } = ensureStores(paths);
    const result = promoteVariant(paths, overlays, evidence, {
      artifactId,
      variantId,
      operator: flags.operator ?? process.env.USER ?? process.env.USERNAME ?? 'unknown',
      reason: flags.reason ?? '',
      confirmed: flags.yes === 'true',
    });
    if (!result.ok) {
      console.error(`promote failed: ${result.reason}`);
      return 1;
    }
    console.log(`promoted ${artifactId}/${variantId} evidence=${result.evidenceRef}`);
    return 0;
  } finally {
    releasePromoteLock(lock.lockPath);
  }
}

function cmdRollback(paths: LabPaths, positional: string[], flags: Record<string, string>): number {
  const artifactId = flags['artifact-id'] ?? positional[0];
  if (!artifactId) {
    console.error('usage: rollback <artifactId> --yes [--operator name] [--reason text]');
    return 2;
  }
  const lock = tryAcquirePromoteLock(paths);
  if (!lock.ok) {
    console.error(`rollback lock held: ${lock.lockPath}`);
    return 1;
  }
  try {
    const { overlays } = ensureStores(paths);
    const result = rollbackActive(paths, overlays, {
      artifactId,
      operator: flags.operator ?? process.env.USER ?? process.env.USERNAME ?? 'unknown',
      reason: flags.reason ?? 'rollback',
      confirmed: flags.yes === 'true',
    });
    if (!result.ok) {
      console.error(`rollback failed: ${result.reason}`);
      return 1;
    }
    console.log(
      `rolled back ${artifactId}: active ${result.previousActive} → ${result.newActive ?? 'baseline'}`
    );
    return 0;
  } finally {
    releasePromoteLock(lock.lockPath);
  }
}

function cmdRecover(paths: LabPaths): number {
  const { overlays } = ensureStores(paths);
  const result = recoverPendingPromotion(paths, overlays);
  if (!result.ok) {
    console.error(`recover failed: ${result.reason}`);
    return 1;
  }
  if (result.recovered) {
    console.log(
      `recovered pending transaction: ${result.action ?? 'update'} active=${result.newActive ?? 'baseline'}`
    );
  } else if (result.aborted) {
    console.log(`no pending transaction to complete: ${result.reason ?? 'aborted'}`);
  } else {
    console.log('no pending promotion transaction');
  }
  return 0;
}

function cmdReport(paths: LabPaths, flags: Record<string, string>): number {
  const runsDir = path.join(paths.root, 'runs');
  const report = buildCanaryReport(runsDir);
  const baselineRate = flags['baseline-rate'] ? Number(flags['baseline-rate']) : 0.8;
  const suggestions = suggestRollback(report, baselineRate);
  console.log(JSON.stringify({ ...report, rollbackSuggestions: suggestions }, null, 2));
  return 0;
}

async function cmdDemo(paths: LabPaths, flags: Record<string, string>): Promise<number> {
  void paths;
  try {
    const r = await runFailureRecoveryE2e({
      labRoot: flags.root,
      repeats: flags.repeats ? Number(flags.repeats) : undefined,
      operator: flags.operator ?? 'agp-demo',
      promote: flags['no-promote'] !== 'true',
    });
    console.log(
      JSON.stringify(
        {
          outcome: r.gate.outcome,
          accept: r.gate.accept,
          reasons: r.gate.reasons,
          promoted: r.promoted,
          promoteReason: r.promoteReason,
          catalogActive: r.catalogActive,
          evidenceRef: r.evidenceRef,
          heldIn: r.heldIn,
          heldOut: r.heldOut,
        },
        null,
        2
      )
    );
    return r.promoted || r.gate.accept ? 0 : 1;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

function usage(): void {
  console.log(`usage: tsx scripts/agp/cli.ts <command> [--root <dir>]

commands:
  status                         lab summary (empty state when no data)
  list [artifactId]              list artifacts and variants
  archive <artifactId> <variantId>
                                 mark a variant retired
  evaluate --baseline-run <dir[,dir...]> --candidate-run <dir[,dir...]>
                                 run acceptance gate; write identity-bound evidence;
                                 no catalog mutation. Observed repeats come from
                                 distinct run ids; --repeats is an expectation only.
           [--repeats 3] [--variant-id id] [--artifact-id id]
  promote <artifactId> <variantId> --yes
                                 promote candidate (re-verifies evidence identity;
                                 --yes never skips evidence checks)
  rollback <artifactId> --yes    retire current promoted; active → previously
                                 VERIFIED compatible variant or baseline
  recover                        complete/abort a pending promotion transaction
  demo                           T8 e2e: failure-recovery-001 → evaluate → gate → promote
           [--repeats 3] [--no-promote] [--operator name]
  report                         canary metrics from .kc-cli/experiments/runs
           [--baseline-rate 0.8]
`);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    usage();
    return 2;
  }

  const paths = resolveLabPaths(args.root);

  switch (args.command) {
    case 'status':
      return cmdStatus(paths);
    case 'list':
      return cmdList(paths, args.positional);
    case 'archive':
      return cmdArchive(paths, args.positional);
    case 'evaluate':
      return cmdEvaluate(paths, args.flags);
    case 'promote':
      return cmdPromote(paths, args.positional, args.flags);
    case 'rollback':
      return cmdRollback(paths, args.positional, args.flags);
    case 'recover':
      return cmdRecover(paths);
    case 'demo':
      return cmdDemo(paths, args.flags);
    case 'report':
      return cmdReport(paths, args.flags);
    case '':
    case 'help':
    case '--help':
      usage();
      return args.command === '' ? 2 : 0;
    default:
      console.error(`unknown command: ${args.command}`);
      usage();
      return 2;
  }
}

// Run when invoked directly (tsx scripts/agp/cli.ts …), not when imported by tests.
const isDirectRun =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  /cli\.(ts|js|mjs)$/.test(process.argv[1]);

if (isDirectRun) {
  main().then(code => {
    process.exitCode = code;
  });
}
