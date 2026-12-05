# KC-CLI Rust feasibility probe

`kc-rust-probe` runs text-only inspect jobs against a loopback HTTP fixture on Linux x86_64. It accepts a prompt argument or a line at a time through stdin, streams NDJSON, and writes v1 job records under a separate ledger root. The probe accepts the OpenAI provider and runs without workspace tools. Send `SIGINT` or `SIGTERM` to end a running stream and flush its terminal event.

## Build and verify

From the repository root, with stable Rust and Node 24 installed for the test and benchmark drivers.

```sh
cargo build --locked --release --manifest-path prototypes/kc-rust/Cargo.toml
cargo test --locked --manifest-path prototypes/kc-rust/Cargo.toml
npm run build
node prototypes/kc-rust/verify.mjs
```

`verify.mjs` compares Rust outcomes against the TypeScript outcome function and reads the probe's v1 ledgers with the TypeScript reader. Its temporary workspaces and ledger roots are separate. Tests cover stdin EOF, provider errors and incomplete streams, signals, tool refusal, evidence I/O failure, and TypeScript recovery after a Rust job is killed. Workspace fingerprints cover UTF-8 regular files and symlinks. Files above 16 MiB, paths the probe cannot read, and unsupported entry types make evidence incomplete. The v1 exclusions apply to `.git`, `.kc-cli`, and `node_modules` at the workspace root.

The [`clean-linux.mjs`](clean-linux.mjs) driver starts the fixture on the host and runs the binary in an Ubuntu container. It checks for the absence of Node and npm inside the container, streams a job, and records the binary size and dynamic libraries.

```sh
docker pull ubuntu:24.04
node prototypes/kc-rust/clean-linux.mjs
```

## Compare release artifacts

```sh
package_dir=$(mktemp -d)
release=$(npm pack --ignore-scripts --pack-destination "$package_dir")
npm install --prefix "$package_dir/install" --omit=dev --no-audit --no-fund "$package_dir/$release"
node prototypes/kc-rust/benchmark.mjs \
  "$package_dir/install/node_modules/kc-cli/dist/main.js" \
  prototypes/kc-rust/target/release/kc-rust-probe
```

The driver alternates execution order on one host with 5 warmups and 30 measured runs per workload. Both CLIs use the same prompts, response text, request count, and synced job records. It reports first-text p95 for a fresh single job, peak RSS for a 60-job process, and per-job p95 after startup. The Rust probe takes a full before-and-after workspace snapshot. The TypeScript reference uses its normal inspect path, including its standard initialization and event set. These results describe this text-only workload.

`KC_PROBE_WARMUP` and `KC_PROBE_RUNS` allow shorter smoke runs. The full report shows the feasibility thresholds for first-text latency (30% lower p95), peak RSS (30% lower median) and job latency (at most 10% higher p95). The Linux workflow uploads the measurements and the clean-container smoke report. A migration decision also requires review of the state transitions, cancellation ownership, and finalization path.

## Linux feasibility result

Local comparison on Linux x86_64 with Node 24.14.0, Rust 1.100.1, 5 warmups and 30 measured runs per workload. The npm reference was installed from a freshly packed `kc-cli` 3.2.0 tarball.

| Metric | TypeScript release | Rust probe |
| --- | ---: | ---: |
| Single-job first-text p95 | 503.46 ms | 11.02 ms |
| Peak RSS median across 60-job sessions | 144.65 MiB | 4.25 MiB |
| Per-job p95 after startup | 17.56 ms | 6.10 ms |

The 3.45 MiB release executable completed an inspect job in Ubuntu 24.04 without Node or npm. The lifecycle tests confirmed one terminal event per started job and verified the persisted records with the TypeScript reader. The session dispatches one job at a time, owns both interrupt handlers, and consumes the running job during finalization so it cannot append a second terminal record. These results support evaluating a headless runtime migration. Production cutover requires validation of the tool, permission, sandbox, budget and recovery paths.

[Headless runtime migration review](../../docs/specs/rust-headless-runtime-migration.md)
