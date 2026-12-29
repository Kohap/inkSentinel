// Post-launch copy regression (2026-12-29): below the live token, no
// surface may still claim prelaunch state; fee disclosure branches on
// verified status; utility gates stay off.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  PLANNED_FEE_DISCLOSURE, feeDisclosureLines, feeDisclosureSummary,
  type FeeDisclosure,
} from "../shared/tokenLaunch";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const verified = (): FeeDisclosure => ({
  ...structuredClone(PLANNED_FEE_DISCLOSURE),
  status: "verified",
  baseFee: {
    ...structuredClone(PLANNED_FEE_DISCLOSURE.baseFee),
    creatorDestinationStatus: "verified",
    creatorDestination: "Factory v3 FeeEscrow, claimed by launching wallet",
  },
  temporaryFees: { status: "none-verified", charges: [] },
  verification: {
    evidenceDigest: "sha256:test", verifiedAtUtcMs: 1,
    contract: "0x0000000000000000000000000000000000000001",
    factory: "0x0000000000000000000000000000000000000002",
    poolId: "0x00", launchTransaction: "0x00", mismatchReason: null,
  },
});

describe("live token copy below the fold", () => {
  test("verified fee summary states split, no planned/pending wording", () => {
    const s = feeDisclosureSummary(verified());
    expect(s).toContain("0% team allocation verified");
    expect(s).toContain("split 60% creator / 10% $HKT / 30% protocol");
    expect(s).toContain("creator share is 0.6% of swap volume");
    expect(s).not.toContain("planned");
    expect(s).not.toContain("pending verification");
    const lines = feeDisclosureLines(verified()).join("\n");
    expect(lines).toContain("0% verified team allocation");
    expect(lines).toContain("No additional hook tax is charged");
    expect(lines).not.toContain("is planned");
  });

  test("planned disclosure keeps prelaunch wording for pending states", () => {
    expect(feeDisclosureSummary(PLANNED_FEE_DISCLOSURE))
      .toContain("0% team allocation planned");
  });

  test("static surfaces no longer claim not launched", () => {
    for (const p of ["src/App.tsx", "index.html", "src/pro.tsx",
      "functions/_lib/handlers.ts"]) {
      const src = read(p);
      expect(src).not.toContain("is not launched yet");
      expect(src).not.toContain("no official token has launched");
      expect(src).not.toContain("No official contract has been published yet");
    }
    const page = read("src/tokenPage.tsx");
    expect(page).not.toContain("disclosed separately before launch");
    expect(page).toContain("checked against the live launch");
    const status = read("src/tokenStatus.tsx");
    expect(status).toContain('display.state === "live"');
    expect(status).not.toContain(
      "Liquidity ownership will be disclosed separately before launch.</dd>");
  });
});
