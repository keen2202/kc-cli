import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { arch, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { inspectArgs, outcomes, runEvents, withProvider, withTemp } from './harness.mjs';

const [, , nodeEntry, rustEntry] = process.argv;
assert.ok(nodeEntry && rustEntry, 'usage: node benchmark.mjs <installed-kc/dist/main.js> <kc-rust-probe>');
assert.equal(platform(), 'linux', 'RSS measurement uses GNU time on Linux');

function sampleCount(name, fallback, minimum) {
  const count = Number(process.env[name] ?? fallback);
  assert.ok(Number.isSafeInteger(count) && count >= minimum, `${name} must be an integer >= ${minimum}`);
  return count;
}

const warmup = sampleCount('KC_PROBE_WARMUP', 5, 0);
const runs = sampleCount('KC_PROBE_RUNS', 30, 1);
const commands = {
  node: [process.execPath, resolve(nodeEntry)],
  rust: [resolve(rustEntry)],
};

async function measure(command, jobs) {
  return withTemp((dirs) => withProvider('text', async (provider) => {
    const rssPath = join(dirs.root, 'rss.txt');
    let firstTextAt;
    let submittedAt;
    const jobMs = [];
    function submit(child) {
      submittedAt = performance.now();
      child.stdin.write('Hello.\n');
    }
    const result = await runEvents('/usr/bin/time', [
      '--format=%M', '--output', rssPath, ...command, ...inspectArgs(dirs.workspace),
    ], {
      dirs, baseUrl: provider.baseUrl, onStart: submit,
      onEvent: (payload, child, now) => {
        if (payload.type === 'agent:text_delta') firstTextAt ??= now;
        if (payload.type === 'agent:job_outcome') {
          jobMs.push(now - submittedAt);
          if (jobMs.length < jobs) submit(child);
          else child.stdin.end();
        }
      },
      timeoutMs: 120_000,
    });
    assert.equal(result.code, 0, result.stderr);
    const terminal = outcomes(result);
    assert.equal(terminal.length, jobs);
    assert.ok(terminal.every(({ status, evidenceComplete }) => status === 'succeeded' && evidenceComplete));
    assert.equal(provider.requests.length, jobs, 'workloads must issue the same number of provider requests');
    const text = result.events.filter(({ payload }) => payload.type === 'agent:text_delta');
    assert.equal(text.map(({ payload }) => payload.text).join(''), 'Plan complete. Done.'.repeat(jobs));
    assert.ok(firstTextAt);
    const peakRssKiB = Number((await readFile(rssPath, 'utf8')).trim());
    assert.ok(Number.isFinite(peakRssKiB) && peakRssKiB > 0, 'GNU time did not report RSS');
    return { firstTextMs: firstTextAt - result.started, jobMs, peakRssKiB };
  }));
}

async function compare(jobs) {
  const samples = { node: [], rust: [] };
  for (let i = 0; i < warmup + runs; i += 1) {
    for (const engine of i % 2 === 0 ? ['node', 'rust'] : ['rust', 'node']) {
      const sample = await measure(commands[engine], jobs);
      if (i >= warmup) samples[engine].push(sample);
    }
  }
  return samples;
}

function percentiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const midpoint = Math.floor(sorted.length / 2);
  return {
    p50: sorted.length % 2 === 0 ? (sorted[midpoint - 1] + sorted[midpoint]) / 2 : sorted[midpoint],
    p95: sorted[Math.ceil(0.95 * sorted.length) - 1],
  };
}

const short = await compare(1);
const long = await compare(60);
const metrics = Object.fromEntries(['node', 'rust'].map((engine) => [engine, {
  firstTextMs: percentiles(short[engine].map((sample) => sample.firstTextMs)),
  peakRssMiB: percentiles(long[engine].map((sample) => sample.peakRssKiB / 1_024)),
  jobMs: percentiles(long[engine].flatMap((sample) => sample.jobMs.slice(1))),
}]));
const { node, rust } = metrics;
const decision = {
  firstText: rust.firstTextMs.p95 <= node.firstTextMs.p95 * 0.70,
  peakRss: rust.peakRssMiB.p50 <= node.peakRssMiB.p50 * 0.70,
  jobLatency: rust.jobMs.p95 <= node.jobMs.p95 * 1.10,
};

console.log(JSON.stringify({
  platform: { os: platform(), arch: arch(), kernel: release(), node: process.version },
  warmup, runs, jobsPerSession: 60,
  rustBinaryBytes: (await stat(commands.rust[0])).size,
  metrics, decision,
  numericThresholdsMet: Object.values(decision).every(Boolean),
  samples: { singleJob: short, longSession: long },
}, null, 2));
