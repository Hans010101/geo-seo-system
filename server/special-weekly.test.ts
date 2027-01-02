import { describe, expect, it, vi } from "vitest";

vi.mock("./db", () => ({ getDb: async () => null, getSysConfig: async () => null, setSysConfig: async () => {} }));
import { buildSpecialReport, evidenceDay, type EntryInput } from "./special-weekly";
import { postKey } from "./special-auto";
import { dateRangePeriod } from "../shared/report-period";

const keyOf = (url: string) => postKey(url)!;

const bj = (d: string, h = 12) => Date.parse(`${d}T${String(h).padStart(2, "0")}:00:00+08:00`);
const week = dateRangePeriod({ startDate: "2026-12-25", endDate: "2026-12-31" });
const post = (topicSlug: string, seq: number, over: Partial<EntryInput> = {}): EntryInput => ({
  topicSlug, seq, platform: "微博", url: `https://weibo.com/1/Q${topicSlug}${seq}xyz`, firstSeenDate: "2026-12-26", deadFoundAt: null, linkStatus: "valid",
  evidenced: 0, screenshotFile: null, complained: 0, ...over,
});
const topics = [
  { slug: "old", name: "旧专项", status: "archived", establishedAt: bj("2026-12-10"), createdAt: bj("2026-12-10") },
  { slug: "new", name: "新专项", status: "active", establishedAt: bj("2026-12-28"), createdAt: bj("2026-12-28") },
  { slug: "idle", name: "没动静", status: "archived", establishedAt: bj("2026-12-08"), createdAt: bj("2026-12-08") },
  { slug: "later", name: "之后立项", status: "active", establishedAt: bj("2027-01-01"), createdAt: bj("2027-01-01") },
];

describe("专项报告", () => {
  it("reads the day of a picture from its name", () => {
    expect(evidenceDay(post("a", 1, { evidenced: 1, screenshotFile: "202612311958-868e37a10db7c7443b492e33.jpg" }))).toBe("2026-12-31");
    expect(evidenceDay(post("a", 1, { evidenced: 1, screenshotFile: "2026-12-30-029-X.png" }))).toBe("2026-12-30");
    expect(evidenceDay(post("a", 1, { evidenced: 1, screenshotFile: "001-抖音-原帖补图.jpg" }))).toBe("2026-12-26");
    expect(evidenceDay(post("a", 1))).toBeNull();
  });

  it("counts what happened in the week, by Beijing day", () => {
    const shared = "https://weibo.com/1/Qshared99";
    const entries = [
      post("old", 1, { firstSeenDate: "2026-12-12", linkStatus: "dead", deadFoundAt: "2026-12-26", complained: 1, evidenced: 1, screenshotFile: "2026-12-12-001.png" }),
      post("old", 2, { url: shared }),
      post("new", 1, { url: shared, evidenced: 1, screenshotFile: "202701011540-x.jpg" }),
      post("new", 2, { firstSeenDate: "2026-12-31", evidenced: 1, screenshotFile: "202612312359-x.jpg", linkStatus: "dead", deadFoundAt: "2027-01-01" }),
      post("new", 3, { firstSeenDate: "2027-01-01" }),
      post("idle", 1, { firstSeenDate: "2026-12-08" }),
      post("later", 1, { firstSeenDate: "2027-01-01" }),
    ];
    const r = buildSpecialReport(week, topics, entries, [
      { postKey: "weibo:" + "x", submittedAt: bj("2026-12-31") },
      { postKey: keyOf(shared), submittedAt: bj("2026-12-31", 23) }, { postKey: keyOf(shared), submittedAt: bj("2027-01-01", 0) },
    ], { old: { "2026-12-24": 4, "2026-12-25": 2 }, new: { "2026-12-11": 3, "2026-12-28": 5 } });
    expect(r.topics.map(t => t.slug)).toEqual(["new", "old"]);
    expect(r.newTopics).toBe(1);
    expect(r.topics[0]).toMatchObject({ added: 2, dead: 0, removed: 0, evidenced: 1, complaints: 6, total: { added: 2, dead: 0, evidenced: 1, complaints: 9 } });
    expect(r.topics[1]).toMatchObject({ added: 1, dead: 1, removed: 1, evidenced: 0, complaints: 3, total: { added: 2, dead: 1, evidenced: 1, complaints: 7 } });
    expect(r.sum).toEqual({ added: 3, dead: 1, removed: 1, evidenced: 1, complaints: 9 });
    expect(r.unique.added).toBe(2);
    // The new topic's older complaints are not counted for the week before it existed.
    expect(r.previous).toMatchObject({ added: 0, complaints: 4 });
    expect(r.platforms).toEqual([{ platform: "微博", added: 2, dead: 1, removed: 1, evidenced: 1 }]);
  });
});
