import { describe, expect, test } from "bun:test";
import {
  EMPTY_WORKSPACE, applyProOp, compound, parseWorkspace,
} from "../functions/_lib/pro-workspace";

const CA = "0x54fb94bdba98c7f0adc730a4a4330d1b6a1b1e88";
describe("pro workspace", () => {
  test("preset create rename delete, unique names, validation", () => {
    let ws = applyProOp(EMPTY_WORKSPACE,
      { kind: "preset.create", name: "Risk", signal: "warnings", minRisk: 60 }, 1, "id-00000001");
    expect(ws.presets[0]!.signal).toBe("warnings");
    expect(() => applyProOp(ws,
      { kind: "preset.create", name: "risk", signal: "all", minRisk: 0 }, 2, "id-00000002")).toThrow();
    expect(() => applyProOp(ws,
      { kind: "preset.create", name: "x", signal: "bogus", minRisk: 0 }, 2, "id-00000002")).toThrow();
    ws = applyProOp(ws, { kind: "preset.rename", id: "id-00000001", name: "High risk" }, 3, "id-00000003");
    expect(ws.presets[0]!.name).toBe("High risk");
    ws = applyProOp(ws, { kind: "preset.delete", id: "id-00000001" }, 4, "id-00000004");
    expect(ws.presets).toHaveLength(0);
  });
  test("compound alert + extra list members dedupe", () => {
    let ws = applyProOp(EMPTY_WORKSPACE,
      { kind: "alert.create", name: "Drop", contract: CA, dropPct: 25, scoreAtLeast: 60 }, 1, "id-00000001");
    expect(ws.alerts[0]!.contract).toBe(CA);
    expect(() => applyProOp(ws,
      { kind: "alert.create", name: "Bad", contract: CA, dropPct: 0, scoreAtLeast: 60 }, 2, "id-00000002")).toThrow();
    ws = applyProOp(ws, { kind: "list.create", name: "Watch" }, 3, "id-00000003");
    ws = applyProOp(ws, { kind: "list.add", id: "id-00000003", contract: CA }, 4, "id-00000004");
    ws = applyProOp(ws, { kind: "list.add", id: "id-00000003", contract: CA }, 5, "id-00000005");
    expect(ws.lists[0]!.members).toEqual([CA]);
    ws = applyProOp(ws, { kind: "list.remove", id: "id-00000003", contract: CA }, 6, "id-00000006");
    expect(ws.lists[0]!.members).toHaveLength(0);
  });
  test("parse drops foreign fields and corrupt rows", () => {
    const ws = parseWorkspace({ presets: [{ id: "id-00000001", name: "A", signal: "all",
      minRisk: 0, createdAtMs: 1, accountId: "other" }, { bad: true }], alerts: "no" });
    expect(ws.presets).toHaveLength(1);
    expect("accountId" in ws.presets[0]!).toBe(false);
  });
  test("compound match clear unknown", () => {
    const prev = { id: "a:1", contract: CA, chain: 57073, scope: "hookit-pool",
      atMs: 1000, score: 50, liquidityCents: 1000, trusted: true };
    const next = { ...prev, id: "a:2", atMs: 2000, score: 60, liquidityCents: 750 };
    expect(compound({ dropPct: 25, scoreAtLeast: 60 }, prev, next)).toBe("match");
    expect(compound({ dropPct: 25, scoreAtLeast: 60 }, prev, { ...next, score: 59 })).toBe("clear");
    expect(compound({ dropPct: 25, scoreAtLeast: 60 }, prev, { ...next, trusted: false })).toBe("unknown");
    expect(compound({ dropPct: 25, scoreAtLeast: 60 }, null, next)).toBe("unknown");
  });
});
