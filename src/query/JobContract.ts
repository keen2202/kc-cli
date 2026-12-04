// Compatibility shim (refactor F1).
//
// The implementation moved to src/core/job-contract.ts because the state layer
// (job-ledger, job-recovery) must validate contracts without importing the
// query feature module. Query-layer and test imports keep this path.

export * from '../core/job-contract.js';
