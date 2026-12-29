import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("identity matrix (source-enforced owner scope)", () => {
  const handlers = read("functions/_lib/handlers.ts");
  test("private reads filter by verified user id, guest gets empty", () => {
    for (const table of ["watches", "alert_rules", "alert_reads"]) {
      expect(handlers).toContain(table);
    }
    expect(handlers).toContain('eq("user_id", user.id)');
    expect(handlers).toContain("if (!ctx.user)");
    // Client-supplied owner ids are never trusted.
    expect(handlers).not.toContain("args.userId");
    expect(handlers).not.toContain("args.user_id");
  });
  test("logout/account switch clears private cache", () => {
    const account = read("src/account.tsx");
    expect(account).toContain("removeQueries");
    expect(account).toContain("setSessionToken(null)");
  });
  test("export carries no synthetic email", () => {
    expect(handlers).not.toContain("exportedAt: new Date().toISOString(),\n      email");
  });
});

describe("mobile matrix (source breakpoints)", () => {
  const css = ["src/Preview.css", "src/InkShell.css", "src/theme.css", "src/tokenStatus.css"]
    .map(read).join("\n");
  test("small widths, nav collapse, reduced motion, safe area", () => {
    expect(css).toContain("max-width:365px");
    expect(css).toContain("max-width:410px");
    expect(css).toContain("max-width:1240px");
    expect(css).toContain("prefers-reduced-motion");
    expect(css).toContain("safe-area-inset");
  });
  test("star animation + eager first images preserved", () => {
    const app = read("src/App.tsx");
    expect(app).toContain("watch-star");
    expect(read("src/logo.tsx")).toContain("fetchPriority");
  });
});

describe("gapfix migration is additive and off by default", () => {
  const sql = read("supabase/migrations/202612270006_gapfix.sql");
  test("heartbeat, outbox lease, unified registry, no token set", () => {
    expect(sql).toContain("service_heartbeats");
    expect(sql).toContain("claim_alert_outbox");
    expect(sql).toContain("token_registry_unified");
    expect(sql).not.toMatch(/insert into public\.token_utility_registry[^;]*active/);
    expect(sql).not.toContain("drop table");
  });
});
