// Compatibility shim (refactor F1).
//
// Pure job-scope arithmetic moved to src/core/job-scope.ts so the contract
// validator (also in core) does not depend on the utils layer. Tool modules
// keep importing this path.

export * from '../core/job-scope.js';
