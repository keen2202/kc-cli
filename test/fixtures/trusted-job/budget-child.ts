// JT-12 cross-process budget fixture: one real child process that reserves a
// worst-case amount against a shared file-backed budget ledger.
//
// Usage: node --import tsx budget-child.ts <ledgerFile> <limitUsd> <requestId> <amountUsd>
// Prints one JSON line: { ok, availableUsd }.

import { FileBudgetLeaseLedger } from '../../../src/services/budget/budget-ledger-file.js';

const [filePath, limitUsd, requestId, amountUsd] = process.argv.slice(2);
if (!filePath || !limitUsd || !requestId || !amountUsd) {
  console.error('usage: budget-child.ts <file> <limit> <requestId> <amount>');
  process.exit(2);
}

const ledger = new FileBudgetLeaseLedger({
  filePath,
  limitUsd: Number(limitUsd),
});

const result = ledger.reserve(requestId, Number(amountUsd));
process.stdout.write(
  `${JSON.stringify({
    ok: result.ok,
    availableUsd: ledger.availableUsd,
    ...(result.ok ? {} : { reason: result.reason }),
  })}\n`,
);
