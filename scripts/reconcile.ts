// Reconciliation summary over a supplied JSON sample. File input
// only: no network, no database, and no fabricated rows — whatever
// the file contains is what gets counted (shared/provenance.ts).
//
// Usage:
//   bun scripts/reconcile.ts <input.json> [--json]
//   bun scripts/reconcile.ts --input <input.json> [--json]
//
// Input shape:
//   {
//     "expectedLaunches": 20,          // optional, default 20
//     "expectedEvents": 10,            // optional, default 10
//     "launches": [{ "address": "0x…", "ticker": "…",
//                    "reportedLiquidity": 0, "lastStableLiquidity": 0,
//                    "scoringLiquidity": 0, "liquidityUnstable": false }],
//     "events":   [{ "id": "…", "address": "0x…", "kind": "score",
//                    "at": 0 }],
//     "publication": { "snapshotId": "…", "scoringVersion": "2.1.0",
//                      "capturedAt": 0 },
//     "heartbeats": [{ "service": "ingestion", "lastSuccessAt": 0,
//                      "cadenceSeconds": 3600 }],
//     "nowSec": 0                       // optional heartbeat clock
//   }
//
// Exit codes: 0 complete, 2 incomplete sample, 64 usage, 65 bad input.

import { readFileSync } from "node:fs";
import {
  formatReconciliationSummary,
  reconcileSummary,
  type ReconcileInput,
} from "../shared/provenance";

const USAGE =
  "Usage: bun scripts/reconcile.ts <input.json> [--json]\n" +
  "       bun scripts/reconcile.ts --input <input.json> [--json]";

function inputPath(argv: string[]): string | null {
  const flag = argv.indexOf("--input");
  if (flag >= 0) return argv[flag + 1] ?? null;
  return argv.find((arg) => !arg.startsWith("--")) ?? null;
}

function main(argv: string[]): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const path = inputPath(argv);
  if (!path) {
    console.error(USAGE);
    return 64;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.error(
      `reconcile: cannot read JSON from ${path}: ` +
        (error instanceof Error ? error.message : String(error)),
    );
    return 65;
  }

  try {
    const summary = reconcileSummary(parsed as ReconcileInput);
    console.log(
      argv.includes("--json")
        ? JSON.stringify(summary, null, 2)
        : formatReconciliationSummary(summary),
    );
    return summary.complete ? 0 : 2;
  } catch (error) {
    console.error(
      `reconcile: invalid input in ${path}: ` +
        (error instanceof Error ? error.message : String(error)),
    );
    return 65;
  }
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
