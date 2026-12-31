import { describe, expect, it, vi } from "vitest";

vi.mock("./db", () => ({ getDb: async () => null, getSysConfig: async () => null, setSysConfig: async () => {} }));
import { bjDay, orderTopics, peakDay, withRunningTopics, briefDays, pickBoardEvents } from "./special-topics";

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

describe("withRunningTopics", () => {
  const card = { key: "a", level: "P2", name: "甲", count: 3, prevCount: 1, trend: "up", words: "甲" };
  it("keeps a taken-up event on the board until its topic is archived", () => {
    const list = withRunningTopics([card], [
      { name: "甲专项", eventKeys: '["a"]', n: 9, prev: 9, older: 0 }, { name: "乙专项", eventKeys: '["b","c"]', n: 2, prev: 5, older: 7 }, { name: "手工", eventKeys: "[]", n: 1, prev: 0, older: 0 }, { name: "丙", eventKeys: '["d"]', n: null, prev: null, older: null },
    ]);
    expect(list.map(e => [e.key, e.name, e.count, e.trend])).toEqual([["a", "甲", 3, "up"], ["b", "乙专项", 2, "down"], ["d", "丙", 0, "flat"]]);
  });
});

describe("the 事件追踪 board", () => {
  const e = (name: string, count: number, extra: object = {}) => ({ key: name, level: "P3", name, count, prevCount: count + 1, trend: "down", words: "", ...extra });
  const names = (list: { name: string }[]) => list.map(x => x.name);
  it("shows six at most: by level, then taken-up events, then size", () => {
    const list = [e("a", 3), e("b", 9), e("c", 4), e("d", 5), e("on", 1, { on: true }), e("p2", 2, { level: "P2" }), e("f", 6), e("g", 8)];
    expect(names(pickBoardEvents(list))).toEqual(["p2", "on", "b", "g", "f", "d"]);
    expect(pickBoardEvents(list)[1]).not.toHaveProperty("on");
  });
  it("drops ended events and those falling two days in a row", () => {
    const falling = { days: [3, 5, 9] };
    const list = [e("0", 0), e("closed", 2, { trend: "closed" }), e("falling", 3, falling), e("taken up", 3, { ...falling, on: true }), e("rising again", 3, { ...falling, prevCount: 1 }),
      e("one day", 3, { days: [3, 5, 4] }), e("p1", 3, { ...falling, level: "P1" }), e("unknown", 1)];
    expect(names(pickBoardEvents(list))).toEqual(["p1", "rising again", "one day", "unknown"]);
    expect(names(pickBoardEvents(list.slice(0, 4)))).toEqual(["taken up", "falling"]);
  });
  it("adds up two briefs to a day", () => {
    const b = [24, 35, 28, 22, 28, 15].map(count => [{ key: "k", count }]);
    expect(briefDays(b, "k")).toEqual([59, 50, 43]);
    expect(briefDays(b.slice(1), "k")).toBeUndefined();
  });
});
