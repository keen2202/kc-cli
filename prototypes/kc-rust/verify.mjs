import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { readFile, readdir, writeFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeJobOutcome } from '../../dist/query/JobOutcome.js';
import { captureWorkspaceSnapshot } from '../../dist/services/workspace-snapshot.js';
import { JobLedger, projectNamespace } from '../../dist/state/job-ledger.js';
import { listLedgerJobIds, recoverJob } from '../../dist/state/job-recovery.js';
import { inspectArgs, outcomes, runEvents, withProvider, withTemp } from './harness.mjs';

const binary = resolve(process.argv[2] ?? fileURLToPath(new URL('./target/release/kc-rust-probe', import.meta.url)));

async function run(dirs, baseUrl, options = {}, prompt = []) {
  return runEvents(binary, [...inspectArgs(dirs.workspace), ...prompt], { ...options, dirs, baseUrl });
}

async function checkLedger(dirs, outcome, stopReason, observations = {}) {
  const ledger = new JobLedger({ workspaceRoot: dirs.workspace, rootDir: dirs.ledger });
  const stored = await ledger.read(outcome.jobId);
  assert.equal(stored.recordCount, 2);
  assert.equal(stored.lastSeq, 2);
  assert.equal(stored.truncatedTail, false);
  assert.equal(stored.contract.jobId, outcome.jobId);
  assert.equal(stored.contract.sessionId, outcome.sessionId);
  assert.equal(stored.contract.intent, 'inspect');
  assert.equal(stored.contract.patchExpectation, 'must_not_change');
  assert.equal(stored.contract.source, 'inferred_restricted');
  assert.deepEqual(stored.contract.writablePaths, []);
  assert.deepEqual(stored.contract.requiredChecks, []);
  assert.deepEqual(stored.outcome, outcome);
  assert.deepEqual(outcome, computeJobOutcome({
    contract: stored.contract,
    stopReason,
    workspaceDigest: outcome.workspaceDigest,
    evidenceComplete: true,
    usageQuality: 'unknown',
    ...observations,
  }));
  return stored.contract;
}

test('stdin drains at EOF, retaining conversational history and a valid ledger per job', () => withTemp(async (dirs) => {
  await writeFile(join(dirs.workspace, 'sample.txt'), 'fixture text\n');
  await symlink('sample.txt', join(dirs.workspace, 'sample-link'));
  const snapshot = await captureWorkspaceSnapshot(dirs.workspace);
  await withProvider('text', async (provider) => {
    const result = await run(dirs, provider.baseUrl, { onStart: (child) => child.stdin.end('Hi.\n\nHello again.\n') });
    assert.equal(result.code, 0, result.stderr);
    const jobs = outcomes(result);
    assert.equal(jobs.length, 2);
    for (const job of jobs) {
      assert.equal(job.status, 'succeeded');
      assert.equal(job.evidenceComplete, true);
      assert.equal(job.workspaceDigest, snapshot.digest);
      const contract = await checkLedger(dirs, job, 'task_satisfied');
      assert.equal(contract.baselineId, snapshot.digest);
    }
    assert.deepEqual(result.events.map(({ payload }) => payload.type), [
      'agent:text_delta', 'agent:job_outcome', 'agent:text_delta', 'agent:job_outcome',
    ]);
    assert.equal(provider.requests.length, 2);
    assert.deepEqual(provider.requests[1].body.messages.map(({ role }) => role), ['user', 'assistant', 'user']);
  });
}));

for (const mode of ['error', 'truncated']) {
  test(`provider ${mode} emits one durable failure and exits 1`, () => withTemp((dirs) => withProvider(mode, async (provider) => {
    const result = await run(dirs, provider.baseUrl, {}, ['Hello.']);
    assert.equal(result.code, 1, result.stderr);
    const jobs = outcomes(result);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'failed');
    assert.equal(jobs[0].stopReason, 'provider_error');
    await checkLedger(dirs, jobs[0], 'provider_error');
  })));
}

for (const [signal, code, reason] of [['SIGINT', 130, 'cancelled'], ['SIGTERM', 143, 'sigterm']]) {
  test(`${signal} cancels an active stream and exits with stdin still open`, () => withTemp((dirs) => withProvider('hang-after-text', async (provider) => {
    const result = await run(dirs, provider.baseUrl, {
      onStart: (child) => child.stdin.write('Hi.\n'),
      onEvent: (payload, child) => { if (payload.type === 'agent:text_delta') child.kill(signal); },
    });
    assert.equal(result.code, code, result.stderr);
    const jobs = outcomes(result);
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].status, 'cancelled');
    assert.equal(jobs[0].stopReason, reason);
    await checkLedger(dirs, jobs[0], reason);
  })));
}

test('TypeScript recovery reads a Rust job interrupted by SIGKILL', () => withTemp((dirs) => withProvider('hang-after-text', async (provider) => {
  const result = await run(dirs, provider.baseUrl, {
    onEvent: (payload, child) => { if (payload.type === 'agent:text_delta') child.kill('SIGKILL'); },
  }, ['Hi.']);
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  assert.deepEqual(result.events.map(({ payload }) => payload.type), ['agent:text_delta']);

  const ledger = new JobLedger({ workspaceRoot: dirs.workspace, rootDir: dirs.ledger });
  const jobIds = await listLedgerJobIds(ledger);
  assert.equal(jobIds.length, 1);
  const [jobId] = jobIds;
  const file = join(ledger.directory, jobId, 'ledger.jsonl');
  const beforeRecovery = await readFile(file);
  const stored = await ledger.read(jobId);
  assert.equal(stored.recordCount, 1);
  assert.equal(stored.truncatedTail, false);

  const report = await recoverJob({ ledger, jobId, workspaceRoot: dirs.workspace });
  assert.equal(report.status, 'interrupted');
  assert.equal(report.contract?.jobId, jobId);
  assert.equal(report.outcome, null);
  assert.deepEqual(report.operations, []);
  assert.deepEqual(report.unknownEffects, []);
  assert.deepEqual(report.pendingReservationIds, []);
  assert.equal(report.requiresOperator, false);
  assert.deepEqual(await readFile(file), beforeRecovery);
  assert.deepEqual(await readdir(dirs.workspace), []);
  assert.equal(provider.requests.length, 1);
})));

test('an unexpected tool request is blocked with no workspace write', () => withTemp((dirs) => withProvider('write', async (provider) => {
  const result = await run(dirs, provider.baseUrl, { onStart: (child) => child.stdin.end('Hi.\nHello.\n') });
  assert.equal(result.code, 1, result.stderr);
  const jobs = outcomes(result);
  assert.deepEqual(jobs.map(({ status }) => status), ['succeeded', 'blocked']);
  assert.equal(jobs[1].stopReason, 'permission_denied');
  assert.equal(existsSync(join(dirs.workspace, 'proof.txt')), false);
  await checkLedger(dirs, jobs[0], 'task_satisfied');
  await checkLedger(dirs, jobs[1], 'permission_denied');
})));

test('workspace mutation prevents success and takes precedence over cancellation', () => withTemp((dirs) => withProvider('hang-after-text', async (provider) => {
  const file = join(dirs.workspace, 'sample.txt');
  await writeFile(file, 'old');
  const result = await run(dirs, provider.baseUrl, {
    onEvent: (payload, child) => {
      if (payload.type === 'agent:text_delta') {
        writeFileSync(file, 'new');
        child.kill('SIGTERM');
      }
    },
  }, ['Hi.']);
  assert.equal(result.code, 1, result.stderr);
  const jobs = outcomes(result);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].stopReason, 'scope_violation');
  assert.deepEqual(jobs[0].modifiedFiles, ['sample.txt']);
  assert.equal(await readFile(file, 'utf8'), 'new');
  await checkLedger(dirs, jobs[0], 'sigterm', { reasons: ['scope_violation'], modifiedFiles: ['sample.txt'] });
})));

test('a ledger directory write failure yields an unverified job before any provider call', () => withTemp((dirs) => withProvider('text', async (provider) => {
  await writeFile(join(dirs.ledger, projectNamespace(dirs.workspace)), 'occupied namespace');
  const result = await run(dirs, provider.baseUrl, {}, ['Hello.']);
  assert.equal(result.code, 1, result.stderr);
  const jobs = outcomes(result);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'unverified');
  assert.equal(jobs[0].stopReason, 'evidence_io_error');
  assert.equal(jobs[0].evidenceComplete, false);
  assert.equal(provider.requests.length, 0);
})));
