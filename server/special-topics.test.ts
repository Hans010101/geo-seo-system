import { describe, expect, it, vi } from "vitest";

vi.mock("./db", () => ({ getDb: async () => null, getSysConfig: async () => null, setSysConfig: async () => {} }));
import { bjDay, orderTopics, peakDay } from "./special-topics";

describe("overview helpers", () => {
  const now = Date.UTC(2026, 11, 9, 8); // 16:00 Beijing
  it("finds the busiest Beijing day of the last 7 days", () => {
    const t = (d: number, h: number) => Date.UTC(2026, 11, d, h - 8);
    const peak = peakDay([t(9, 10), t(9, 11), t(8, 23), t(8, 1), t(8, 2), t(1, 9), null], now);
    expect(peak).toEqual({ day: "2026-12-08", count: 3 });
    expect(bjDay(t(9, 0))).toBe("2026-12-09");
  });

  it("orders topics newest first", () => {
    const list = orderTopics([
      { slug: "a", establishedAt: Date.UTC(2026, 11, 7), createdAt: 1 },
      { slug: "b", establishedAt: Date.UTC(2026, 11, 9), createdAt: 2 },
      { slug: "c", establishedAt: Date.UTC(2026, 11, 8), createdAt: 3 },
      { slug: "d", establishedAt: Date.UTC(2026, 11, 8), createdAt: 4 },
    ]);
    expect(list.map(x => x.slug)).toEqual(["b", "d", "c", "a"]);
  });
});
