import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), update: vi.fn(), analyze: vi.fn(), dispatch: vi.fn() }));
vi.mock("../db", () => ({ listUnanalyzedArticleIds: m.list, getMonitorArticleById: m.get, updateMonitorArticle: m.update }));
vi.mock("./analyzer", () => ({ analyzeArticle: m.analyze, shouldStoreMonitorAnalysis: () => true }));
vi.mock("./notify", () => ({
  dispatchHighThreatAlert: m.dispatch, sendBriefing: vi.fn(), alertThresholdMet: async (level: string) => level === "high" || level === "medium",
}));
import { retryFailedAnalyses } from "./pipeline";

const article = (id: number, url = `https://x.com/a/status/${id}`) => ({ id, url, urlHash: `h${id}`, title: "t", contentMd: "正文", sourcePlatform: "x", domain: "x.com" });
const result = (over = {}) => ({ sentimentScore: 1, relevance: "high", relevanceReason: "", threatLevel: "medium", threatRaised: false, summary: "s", ...over });

describe("retryFailedAnalyses", () => {
  beforeEach(() => { vi.clearAllMocks(); m.dispatch.mockResolvedValue({ created: true }); });

  it("stores the analysis, sends the missed alert and goes on after a failure", async () => {
    m.list.mockResolvedValue([1, 2, 3]);
    m.get.mockImplementation(async (id: number) => article(id));
    m.analyze.mockResolvedValueOnce(result()).mockRejectedValueOnce(new Error("invalid JSON")).mockResolvedValueOnce(result({ threatLevel: "none", sentimentScore: 3 }));
    expect(await retryFailedAnalyses({ deliveryEnabledOverride: true })).toEqual({ attempted: 3, analyzed: 2, alerts: 1 });
    expect(m.update.mock.calls.map(([id]) => id)).toEqual([1, 3]);
    expect(m.dispatch).toHaveBeenCalledTimes(1);
    expect(m.dispatch.mock.calls[0][1]).toEqual({ deliveryEnabledOverride: true, pushMinSeverity: "high" });
  });

  it("keeps the founder's off-topic posts visible", async () => {
    m.list.mockResolvedValue([4, 5]);
    m.get.mockImplementation(async (id: number) => article(id, id === 4 ? "https://x.com/justinsuntron/status/4" : undefined));
    m.analyze.mockResolvedValue(result({ relevance: "irrelevant", threatLevel: "none" }));
    await retryFailedAnalyses();
    expect(m.update.mock.calls.map(([, patch]) => patch.relevance)).toEqual(["low", "irrelevant"]);
  });
});
