// Vitest global setup — keep unit tests runnable on hosts without a real
// sandbox backend (Windows/macOS without Docker, CI containers without bwrap).
// Production default remains failIfNoSandbox=true; only the test process opts out.
import * as os from 'node:os';
import * as path from 'node:path';

if (process.env.KC_SANDBOX_FAIL_IF_NO_SANDBOX === undefined) {
  process.env.KC_SANDBOX_FAIL_IF_NO_SANDBOX = 'false';
}

// JT-08: the durable job ledger is runtime-owned user data. Tests redirect it
// to a per-process temp directory so no test writes into the user's home.
if (process.env.KC_JOB_LEDGER_DIR === undefined) {
  process.env.KC_JOB_LEDGER_DIR = path.join(os.tmpdir(), `kc-test-job-ledger-${process.pid}`);
}

// JT-09: child-process survivor registry is runtime data too.
if (process.env.KC_PROCESS_REGISTRY_DIR === undefined) {
  process.env.KC_PROCESS_REGISTRY_DIR = path.join(os.tmpdir(), `kc-test-process-registry-${process.pid}`);
}
