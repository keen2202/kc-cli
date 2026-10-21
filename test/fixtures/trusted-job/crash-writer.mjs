// JT-09 crash fixture: a real child process that writes durable job state and
// then dies before recording a terminal outcome.
//
// Usage: node crash-writer.mjs <ledgerRoot> <workspaceRoot> <jobId> <mode>
//   modes:
//     prepared     — header + checkpoint only, exits 0
//     before-write — header + running operation whose file is left at pre-image
//     after-write  — header + running operation whose file is at post-image,
//                    then a partial tail record (crash during append), exits 1
//
// The ledger line format must match src/state/job-ledger.ts (schemaVersion 1,
// contiguous seq, checksum over `seq\0canonicalJson(payload)`).

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${entries.join(',')}}`;
}

function checksum(seq, payload) {
  return `sha256:${createHash('sha256').update(`${seq}\0${canonicalJson(payload)}`).digest('hex')}`;
}

const [ledgerRoot, workspaceRoot, jobId, mode = 'prepared'] = process.argv.slice(2);
if (!ledgerRoot || !workspaceRoot || !jobId) {
  console.error('usage: crash-writer.mjs <ledgerRoot> <workspaceRoot> <jobId> [mode]');
  process.exit(2);
}

const projectHash = createHash('sha256').update(path.resolve(workspaceRoot)).digest('hex').slice(0, 16);
const jobDir = path.join(path.resolve(ledgerRoot), projectHash, jobId);
fs.mkdirSync(jobDir, { recursive: true });
const ledgerPath = path.join(jobDir, 'ledger.jsonl');

const contract = {
  schemaVersion: 1,
  jobId,
  sessionId: 'session-crash',
  revision: 1,
  intent: 'modify',
  patchExpectation: 'must_change',
  workspaceRoot: path.resolve(workspaceRoot),
  baselineId: 'baseline-crash',
  writablePaths: [],
  requiredChecks: [],
  source: 'explicit',
};

const filePath = path.join(path.resolve(workspaceRoot), 'a.ts');
const before = fs.existsSync(filePath) ? `sha256:${createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')}` : null;
const afterContent = 'export const a = 2;\n';
const after = `sha256:${createHash('sha256').update(afterContent).digest('hex')}`;

const records = [
  { kind: 'job', contract, createdAt: Date.now() },
];
if (mode !== 'prepared') {
  records.push({
    kind: 'operation',
    operation: {
      schemaVersion: 1,
      jobId,
      operationId: 'op-crash',
      seq: 1,
      state: 'running',
      kind: 'tool',
      toolName: 'FileWrite',
      contractRevision: 1,
      startedAt: Date.now(),
      fileHashes: { [filePath]: { before, after } },
    },
  });
}

let lines = '';
records.forEach((payload, index) => {
  const seq = index + 1;
  lines += `${JSON.stringify({
    schemaVersion: 1,
    jobId,
    seq,
    recordedAt: Date.now(),
    checksum: checksum(seq, payload),
    payload,
  })}\n`;
});
fs.writeFileSync(ledgerPath, lines, 'utf-8');

if (mode === 'before-write') {
  // File stays at its pre-image: the operation provably never applied.
  process.exit(0);
}

if (mode === 'after-write') {
  // The side effect happened, but the process dies before recording it (and
  // mid-append on the next record, leaving a truncated tail).
  fs.writeFileSync(filePath, afterContent, 'utf-8');
  fs.appendFileSync(ledgerPath, '{"schemaVersion":1,"jobId":', 'utf-8');
  process.exit(1);
}

// prepared: no side effect, no outcome.
process.exit(0);
