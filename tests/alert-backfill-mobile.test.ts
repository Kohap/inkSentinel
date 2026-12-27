// Residuals audit 2026-12-27: (1) alert backfill when
// ALERT_OUTBOX_ENABLED turns on, (2) mobile source-level proof.
// getAlerts recomputes 14 days of grouped events per poll; only fresh,
// unread events may enter the outbox. Mobile assertions pin the CSS
// fixes; they do not replace a live-browser pass at real widths.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ALERT_OUTBOX_MAX_EVENT_AGE_MS, InMemoryAlertOutboxStore,
  createAlertOutboxHost, isFreshAlertEvent, selectFreshAlertEvents,
} from "../functions/_lib/alert-outbox";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function host() {
  const store = new InMemoryAlertOutboxStore();
  const sent: string[] = [];
  const h = createAlertOutboxHost({
    store, enabled: true, now: () => NOW, random: () => 0.5,
    checkPermission: async () => true,
    deliver: async (e) => { sent.push(e.eventId); },
  });
  return { store, h, sent };
}
const msg = { userId: "u1", ruleVersion: 1, eventId: "ev", channel: "in-app" };

describe("alert backfill bound", () => {
  test("lookback is two hourly snapshot cycles, not the 14-day feed", () => {
    expect(ALERT_OUTBOX_MAX_EVENT_AGE_MS).toBe(2 * HOUR);
    expect(isFreshAlertEvent(NOW, NOW)).toBe(true);
    expect(isFreshAlertEvent(NOW - 2 * HOUR, NOW)).toBe(true);
    expect(isFreshAlertEvent(NOW - 2 * HOUR - 1, NOW)).toBe(false);
    expect(isFreshAlertEvent(NOW - 14 * 24 * HOUR, NOW)).toBe(false);
    // Snapshot clock skew is tolerated briefly, future events are not.
    expect(isFreshAlertEvent(NOW + 5 * 60_000, NOW)).toBe(true);
    expect(isFreshAlertEvent(NOW + 6 * 60_000, NOW)).toBe(false);
    expect(isFreshAlertEvent(Number.NaN, NOW)).toBe(false);
  });

  test("selectFreshAlertEvents drops history, keeps order", () => {
    const nowSec = NOW / 1_000;
    const events = [
      { key: "new", at: nowSec - 60 },
      { key: "hour-old", at: nowSec - 3_600 },
      { key: "yesterday", at: nowSec - 86_400 },
      { key: "fortnight", at: nowSec - 14 * 86_400 },
      { key: "future", at: nowSec + 3_600 },
    ];
    expect(selectFreshAlertEvents(events, nowSec).map((e) => e.key))
      .toEqual(["new", "hour-old"]);
  });

  test("host refuses stale eventAt; fresh and correction-style enqueue", async () => {
    const { store, h, sent } = host();
    expect(await h.enqueue({ ...msg, eventId: "old", eventAt: NOW - 24 * HOUR }))
      .toEqual({ outcome: "stale", entry: null, suppressed: true });
    expect(store.size).toBe(0);
    expect((await h.enqueue({ ...msg, eventId: "fresh", eventAt: NOW - HOUR })).outcome)
      .toBe("enqueued");
    // No eventAt = correction/internal entry; must not be age-blocked.
    expect((await h.enqueue({ ...msg, eventId: "ev:correction:x" })).outcome)
      .toBe("enqueued");
    const drained = await h.drain({ at: NOW });
    expect(drained.delivered).toBe(2);
    expect(sent).not.toContain("old");
    await expect(h.enqueue({ ...msg, eventAt: Number.NaN })).rejects.toThrow();
  });

  test("pending row aged out before drain is suppressed, not delivered", async () => {
    const { store, h, sent } = host();
    await h.enqueue({
      ...msg, eventId: "queued", eventAt: NOW,
      payload: { eventAtMs: NOW },
    }, NOW);
    const drained = await h.drain({ at: NOW + 3 * HOUR });
    expect(drained.delivered).toBe(0);
    expect(drained.suppressed).toBe(1);
    expect(sent).toEqual([]);
    const rows = await store.listByEvent("queued");
    expect(rows[0]?.status).toBe("suppressed");
    expect(rows[0]?.reason).toBe("stale-event");
    // Legitimate control: same row shape drained inside the window
    // (normal retry/worker delay) still delivers exactly once.
    const ok = host();
    await ok.h.enqueue({
      ...msg, eventId: "queued", eventAt: NOW, payload: { eventAtMs: NOW },
    }, NOW);
    expect((await ok.h.drain({ at: NOW + HOUR })).delivered).toBe(1);
    expect(ok.sent).toEqual(["queued"]);
  });

  test("getAlerts enqueues only fresh unread events with event time", () => {
    const handlers = read("functions/_lib/handlers.ts");
    expect(handlers).toContain(
      "selectFreshAlertEvents(grouped.filter((g) => !readKeys.has(g.key)), nowSec)",
    );
    expect(handlers).toContain("eventAtMs: event.at * 1_000");
    expect(handlers).not.toContain("grouped.map((g) => g.key)");
    // The 14-day recompute itself stays: feed/history still show it.
    expect(handlers).toContain("hourBucket(nowSec) - 24 * 14");
  });
});

describe("mobile css proof (320/360/390/768 source audit)", () => {
  const preview = read("src/Preview.css");
  const shell = read("src/InkShell.css");
  const theme = read("src/theme.css");

  test("nav collapses before 768 and header targets are 44px", () => {
    expect(shell).toContain("@media(max-width:790px)");
    expect(shell).toContain(".is-header nav{display:none");
    expect(shell).toContain(".is-header nav[data-open=true]{display:flex");
    expect(shell).toContain("min-width:44px;height:44px"); // menu button
    expect(shell).toContain(".is-theme{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px");
    // The 365px shrink no longer drops the theme toggle below 44px.
    expect(shell).not.toContain(".is-theme{width:38px");
    expect(shell).toContain(".is-group-links a{display:inline-flex;align-items:center;gap:5px;min-height:44px");
    expect(shell).toContain(".is-socials a{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px");
  });

  test("preview interactive rows meet 44px", () => {
    for (const rule of [
      ".pv-sample button{", ".pv-details button{", ".pv-stamp button{",
      ".pv-pagenav button{padding:0 15px;min-height:44px",
      ".pv-save{position:absolute;right:0;justify-content:center;width:44px;height:44px",
    ]) expect(preview).toContain(rule);
    expect(preview).not.toContain("min-height:32px");
    expect(preview).not.toContain("min-height:36px");
    expect(preview).not.toContain("height:42px");
  });

  test("form text is 16px on phones (no iOS focus zoom)", () => {
    expect(theme).toContain("@media (max-width: 640px)");
    expect(theme).toContain(
      'input:not([type="checkbox"], [type="radio"]), select, textarea',
    );
    expect(preview).toContain(".pv-form input{font-size:16px}");
    expect(preview).toContain("height:44px;font-size:16px"); // scanner selects
    expect(preview).not.toContain(".pv-form input{font-size:15px}");
  });

  test("scanner record cannot overflow at 320/360", () => {
    expect(preview).toContain("@media(max-width:360px)");
    expect(preview).toContain(
      ".pv-record{grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto}",
    );
    expect(preview).toContain(".pv-record>span{min-width:0}");
    // Existing small-phone breakpoints for 390-class widths remain.
    expect(preview).toContain("@media(max-width:410px)");
    expect(preview).toContain("@media(max-width:375px)");
    expect(preview).toContain("@media(max-width:790px)");
  });

  test("base controls default to a 44px tap target", () => {
    expect(theme).toContain("min-height: 2.75rem");
    expect(theme).not.toContain("min-height: 2.25rem");
  });
});
