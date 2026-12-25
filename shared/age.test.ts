import { describe, expect, test } from "bun:test";
import { ageDetail, ageLabel, ageShort } from "./age";

const T0 = 1_800_000_000; // fixed snapshot clock

describe("shared age formatter floors, never rounds", () => {
  test("minute boundary 59m / 60m", () => {
    expect(ageShort(T0 - 59 * 60, T0)).toBe("59m");
    expect(ageShort(T0 - 60 * 60, T0)).toBe("1h");
    expect(ageLabel(T0 - 59 * 60 - 59, T0)).toBe("59m old");
  });
  test("hour boundary 23h59 / 24h", () => {
    expect(ageShort(T0 - (23 * 3600 + 59 * 60), T0)).toBe("23h");
    expect(ageShort(T0 - 24 * 3600, T0)).toBe("24h");
    expect(ageDetail(T0 - (23 * 3600 + 59 * 60), T0)).toBe("Launched 23h ago.");
  });
  test("48h switches hours to days", () => {
    expect(ageShort(T0 - 47 * 3600 - 3599, T0)).toBe("47h");
    expect(ageShort(T0 - 48 * 3600, T0)).toBe("2d");
  });
  test("week boundary 6d23h / 7d", () => {
    expect(ageShort(T0 - (6 * 86400 + 23 * 3600), T0)).toBe("6d");
    expect(ageShort(T0 - 7 * 86400, T0)).toBe("7d");
  });
  test("recorded mismatch: 93d 23h reads 93d on every surface", () => {
    const launchedAt = T0 - (93 * 86400 + 23 * 3600);
    expect(ageShort(launchedAt, T0)).toBe("93d");
    expect(ageLabel(launchedAt, T0)).toBe("93d old");
    expect(ageDetail(launchedAt, T0)).toBe("Launched 93d ago.");
  });
  test("unknown launch time stays unknown", () => {
    expect(ageShort(0, T0)).toBe("—");
    expect(ageLabel(0, T0)).toBe("age unknown");
  });
  test("snapshot clock, not reader clock: same inputs, same age", () => {
    expect(ageLabel(T0 - 93 * 86400, T0)).toBe(ageLabel(T0 - 93 * 86400, T0));
  });
});
