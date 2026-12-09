import { describe, expect, it } from "vitest";
import { geoReportDoc, industryReportDoc, monitorReportDoc } from "./reportDocs";

const headings = (blocks: { kind: string; title?: string }[]) => blocks.filter(b => b.kind === "heading").map(b => b.title);

describe("geoReportDoc", () => {
  const doc = geoReportDoc({
    reportWeek: "202611", reportPeriod: "2026-11", generatedAt: Date.UTC(2026, 11, 7, 14, 20),
    summaryMetrics: {
      overallSentimentAvg: 3.3, friendlySourceRate: 14.9, targetFactsCoverage: 12.3, ourContentRate: 4.6, alertCount: 32, totalCollections: 1302,
      platformBreakdown: [{ platform: "chatgpt", sentimentAvg: 3.36, collectionCount: 124, citationCountAvg: 4.97, topDomains: [{ domain: "www.sec.gov", count: 86 }] }],
      previous: { overallSentimentAvg: 3.3, friendlySourceRate: 16, targetFactsCoverage: 18.2, ourContentRate: 8, alertCount: 4, totalCollections: 1765 },
      previousPeriod: "2026-10-01 ~ 2026-10-31",
    },
    questionDetails: [{ questionId: "SYC-EMO-01", platform: "chatgpt", avgScore: 2.5 }],
    citationAnalysis: { topCited: [{ domain: "www.sec.gov", url: "https://www.sec.gov/x", sourceType: "unfriendly", citationCount: 128 }] },
    alertsSummary: [{ alertType: "sentiment_drop", severity: "high", title: "t", createdAt: "2026-11-26T13:58:52.000Z" }],
  }, "月报");

  it("names the month with its dates and lays out every section", () => {
    expect(doc.title).toBe("GEO 监测月报");
    expect(doc.period).toBe("2026-11（2026-11-01 ~ 2026-11-30）");
    expect(doc.fileName).toBe("GEO月报_2026-11.pdf");
    expect(headings(doc.blocks)).toEqual(["本期要点", "与上期对照", "各平台表现", "引用来源 Top 20", "问题评分矩阵", "预警记录"]);
  });

  it("writes the change against last period in percentage points", () => {
    const html = doc.blocks.map(b => (b.kind === "html" ? b.html : "")).join("");
    expect(html).toContain("-5.9 个百分点");
    expect(html).toContain("上期 1,765 条");
  });
});

describe("monitorReportDoc", () => {
  it("keeps the comparison and lists sources by size", () => {
    const doc = monitorReportDoc({
      reportType: "monthly", reportPeriod: "2026-11", generatedAt: null,
      reportData: {
        overview: { total: 200, effective: 100, bySource: { web: 50, x: 150 }, sentiment: { positive: 20, neutral: 30, negative: 50 }, threat: { high: 1, medium: 9 }, relevance: { high: 60 } },
        sources: { topDomains: [{ domain: "x.com", articles: 150, negatives: 30, stance: "hostile" }], hostileActivity: [], newDomains: [] },
        threats: { highThreatList: [], topNegatives: [], compare: { prevPeriodLabel: "2026-10-01 ~ 2026-10-31", total: 200, prevTotal: 100, negatives: 50, prevNegatives: 25, highThreat: 1, prevHighThreat: 0 } },
        penetration: { citedDomainsCount: 0, amplified: [], newlyAmplifiedHostile: [] },
        costs: { analysisUsd: 0, fetchUsd: 0.01, totalUsd: 0.01, byEngine: { x_api: { articles: 150, fetchUsd: 0 } } },
      },
    });
    expect(doc.fileName).toBe("舆情月报_2026-11.pdf");
    const html = doc.blocks.map(b => (b.kind === "html" ? b.html : "")).join("");
    expect(html).toContain("较上期 +100.0%");
    const sources = doc.blocks.find(b => b.kind === "table" && b.cols[0].label === "平台");
    expect(sources && sources.kind === "table" ? sources.rows.map(r => r[0]) : []).toEqual(["X", "Web/新闻"]);
  });
});

describe("industryReportDoc", () => {
  it("orders events by time and skips empty sections", () => {
    const doc = industryReportDoc({
      from: Date.UTC(2026, 9, 31, 16), to: Date.UTC(2026, 10, 30, 16), generatedAt: 0, reportPeriod: "2026-11", kind: "月报",
      headline: "h", overview: "o", sections: [], competitors: [], tron: [], watch: [], numbers: [],
      events: [
        { summary: "b", category: "c", importance: 4, source: "s", publishedAt: 2, tronNote: "" },
        { summary: "a", category: "c", importance: 5, source: "s", publishedAt: 1, tronNote: "" },
      ],
    });
    expect(headings(doc.blocks)).toEqual(["重要事件"]);
    const events = doc.blocks.find(b => b.kind === "table");
    expect(events && events.kind === "table" ? events.rows.map(r => r[1].slice(0, 1)) : []).toEqual(["a", "b"]);
    expect(doc.fileName).toBe("行业月报_2026-11.pdf");
  });
});
