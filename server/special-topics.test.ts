import { describe, expect, it, vi } from "vitest";

vi.mock("./db", () => ({ getDb: async () => null, getSysConfig: async () => null, setSysConfig: async () => {} }));
import {
  SyncValidationError, bjDay, entrySchema, orderTopics, parseBatch, parseTime, peakDay, reviewSchema, syncAuthorized, topicSchema,
} from "./special-topics";

describe("parseTime", () => {
  it("reads Beijing wall-clock strings, ISO strings and ms", () => {
    expect(parseTime("2026-12-09 15:40")).toBe(Date.UTC(2026, 11, 9, 7, 40));
    expect(parseTime("2026-12-09")).toBe(Date.UTC(2026, 11, 8, 16));
    expect(parseTime("2026-12-09T07:40:00Z")).toBe(Date.UTC(2026, 11, 9, 7, 40));
    expect(parseTime(1796777400)).toBe(1796777400000);
    expect(parseTime("")).toBeNull();
    expect(parseTime("昨天")).toBeNaN();
  });
});

describe("entry payloads", () => {
  const base = { seq: 30, title: "@bboczeng: 孙宇晨果然是个“搅屎棍”", platform: "X", link_status: "valid" };

  it("keeps an empty link empty (链接待核) and maps 是/否, 失效", () => {
    const [e] = parseBatch(entrySchema, { entries: [{ ...base, url: "", complained: "是", evidenced: "否", link_status: "失效", read_count: "1,234" }] }, "entries", 10);
    expect(e.url).toBeNull();
    expect(e.complained).toBe(true);
    expect(e.evidenced).toBe(false);
    expect(e.link_status).toBe("dead");
    expect(e.read_count).toBe(1234);
  });

  it("stores unknown platforms as given", () => {
    const [e] = parseBatch(entrySchema, [{ ...base, platform: "UC" }], "entries", 10);
    expect(e.platform).toBe("UC");
  });

  it("rejects the whole batch with details when one item is bad", () => {
    try {
      parseBatch(entrySchema, { entries: [base, { ...base, seq: 0, url: "baidu.com" }] }, "entries", 10);
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(SyncValidationError);
      const fields = (e as SyncValidationError).details.map(d => `${d.index}:${d.field}`);
      expect(fields).toEqual(expect.arrayContaining(["1:seq", "1:url"]));
    }
  });

  it("refuses unknown fields so typos are caught", () => {
    expect(() => parseBatch(entrySchema, [{ ...base, readcount: 3 }], "entries", 10)).toThrow(SyncValidationError);
  });
});

describe("topic and review payloads", () => {
  it("accepts the documented topic fields", () => {
    const [t] = parseBatch(topicSchema, {
      slug: "juankuan-dengbang", name: "捐款登榜动机质疑", keywords: ["捐", "榜"], established_at: "2026-12-09", status: "active",
      sheet_url: "https://docs.google.com/spreadsheets/d/x", complained_total: 21, recomplaint_rounds: 1, recomplaint_pending: false,
    }, "topics", 10);
    expect(t.keywords).toBe("捐、榜");
    expect(t.established_at).toBe(Date.UTC(2026, 11, 8, 16));
  });

  it("rejects bad slugs", () => {
    expect(() => parseBatch(topicSchema, { slug: "捐款", name: "x" }, "topics", 10)).toThrow(SyncValidationError);
  });

  it("needs a review time", () => {
    expect(() => parseBatch(reviewSchema, { added: 3 }, "reviews", 10)).toThrow(SyncValidationError);
  });
});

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

  it("checks the bearer token", () => {
    const token = "x".repeat(40);
    expect(syncAuthorized(`Bearer ${token}`, token)).toBe(true);
    expect(syncAuthorized(`Bearer ${token}y`, token)).toBe(false);
    expect(syncAuthorized(token, token)).toBe(false);
    expect(syncAuthorized(`Bearer short`, "short")).toBe(false);
  });
});
