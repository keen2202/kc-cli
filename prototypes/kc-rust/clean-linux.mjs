import assert from 'node:assert/strict';
import { chmod, copyFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectArgs, outcomes, runEvents, withProvider, withTemp } from './harness.mjs';

const binary = resolve(process.argv[2] ?? fileURLToPath(new URL('./target/release/kc-rust-probe', import.meta.url)));
const image = process.argv[3] ?? 'ubuntu:24.04';

await withTemp((dirs) => withProvider('text', async (provider) => {
  const stagedBinary = join(dirs.root, 'kc-rust-probe');
  await copyFile(binary, stagedBinary);
  await chmod(stagedBinary, 0o755);
  const result = await runEvents('docker', [
    'run', '--rm', '--pull', 'never', '--read-only', '--network', 'host',
    '--user', `${process.getuid()}:${process.getgid()}`,
    '--mount', `type=bind,src=${dirs.root},dst=/fixture`,
    image, 'sh', '-ec',
    [
      'if command -v node || command -v npm; then exit 2; fi',
      '/fixture/kc-rust-probe --version >&2',
      'ldd /fixture/kc-rust-probe >&2',
      'exec /fixture/kc-rust-probe "$@"',
    ].join('\n'),
    'kc-rust-probe', ...inspectArgs('/fixture/workspace'),
    '--ledger-dir', '/fixture/ledger', '--base-url', provider.baseUrl, 'Hello.',
  ], { dirs, baseUrl: provider.baseUrl });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(outcomes(result).map(({ status }) => status), ['succeeded']);
  assert.ok(result.events.some(({ payload }) => payload.type === 'agent:text_delta'));
  assert.equal(provider.requests.length, 1);
  const [version, ...runtimeLibraries] = result.stderr.trim().split('\n').map((line) => line.trim());
  assert.match(version, /^kc-rust-probe \d+\.\d+\.\d+$/);
  console.log(JSON.stringify({
    image,
    version,
    binaryBytes: (await stat(binary)).size,
    runtimeLibraries,
  }, null, 2));
}));
