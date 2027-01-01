// Save-report freeze regression (2026-12-27): the overflow menu sat
// on "Saving…" with every item disabled because the action fetch had
// no timeout. Pin the timeout, the timeout-specific error states,
// the clipboard race, and the bounded server prune query.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const api = read("src/api.ts");
const monitor = read("src/monitor.tsx");
const handlers = read("functions/_lib/handlers.ts");

describe("report save cannot freeze", () => {
  test("every action fetch carries a hard timeout", () => {
    expect(api).toContain("ACTION_TIMEOUT_MS = 15_000");
    expect(api).toContain("ACTION_TIMEOUT_MS");
    expect(api).toContain("new AbortController()");
    expect(api).toContain("Request timed out. Check before retrying.");
  });

  test("save timeout tells the user to check before retrying", () => {
    expect(monitor).toContain(
      "Save timed out. Check Alerts & reports before retrying, it may have saved.",
    );
    expect(monitor).toContain("Report could not be saved. Try again.");
  });

  test("copy and download surface timeouts and pending state", () => {
    expect(monitor).toContain("Building the report timed out. Try again.");
    expect(monitor).toContain('download.isPending ? "Building…"');
    expect(monitor).toContain("clipboard timeout");
  });

  test("server prune fetches only excess rows, not all reports", () => {
    expect(handlers).toContain("limit=1000&offset=200");
    expect(handlers).not.toContain("all.slice(200)");
  });
});
