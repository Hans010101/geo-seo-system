import { describe, expect, it } from "vitest";
import type { BriefData } from "./brief";
import {
  DOC_ORDER, briefBlocks, childPage, chunks, dayTitle, dueSnapshotHour, feedBlock, feedBlocks, isCompetitorItem, snapshotBlocks, t,
  type Block, type FeedRow,
} from "./notion-calc";
import { NotionClient, normalizePageId } from "./notion-sync";

const BJ = (iso: string) => Date.parse(`${iso}+08:00`);
type Rich = { text: { content: string; link?: { url: string } }; annotations?: Record<string, unknown> };
const textOf = (block: Record<string, unknown>) =>
  ((block[block.type as string] as { rich_text: Rich[] }).rich_text).map(r => r.text.content).join("");

const row = (over: Partial<FeedRow> = {}): FeedRow => ({
  id: "a1", source: "odaily", url: "https://www.odaily.news/zh-CN/newsflash/1", summary: "Tether 冻结 70 亿美元 USDT",
  title: "raw", publishedAt: BJ("2026-12-04T10:05:00"), category: "stablecoin", importance: 4,
  entities: '["tether"]', tron: 1, tronNote: "涉及 TRON 上 USDT", sourceCount: 3, sources: "odaily,chaincatcher,techflow",
  ...over,
});

describe("notion blocks", () => {
  it("caps text at Notion's 2000 characters and drops non-http links", () => {
    const long = t("x".repeat(2500), { url: "javascript:alert(1)" });
    expect(long.text.content.length).toBe(2000);
    expect(long.text.link).toBeUndefined();
    expect(t("ok", { url: "https://a.b/c" }).text.link).toEqual({ url: "https://a.b/c" });
  });

  it("builds plain child pages; each day holds the four documents in a fixed order", () => {
    expect(DOC_ORDER).toEqual(["am", "pm", "industry", "competitor"]);
    const page = childPage("p1", "2026-12-04") as { parent: { page_id: string }; properties: { title: { title: Rich[] } } };
    expect(page.parent.page_id).toBe("p1");
    expect(page.properties.title.title[0].text.content).toBe("2026-12-04");
    expect(dayTitle("2026-12-04")).toBe("2026-12-04 周五");
    expect(dayTitle("2026-12-06")).toBe("2026-12-06 周日");
  });

  it("formats a feed line: plain summary, link only on the source, colored tag, stars only for 4–5", () => {
    const line = feedBlock(row(), "industry");
    expect(line.type).toBe("bulleted_list_item");
    expect(textOf(line)).toBe("10:05   稳定币与支付  ★★★★ Tether 冻结 70 亿美元 USDT　Odaily 等 3 家　TRON：涉及 TRON 上 USDT");
    const rich = (line.bulleted_list_item as { rich_text: Rich[] }).rich_text;
    const linked = rich.filter(r => r.text.link);
    expect(linked.map(r => r.text.content)).toEqual(["Odaily 等 3 家"]);
    expect(linked[0].text.link?.url).toBe("https://www.odaily.news/zh-CN/newsflash/1");
    expect(rich.find(r => r.text.content === " 稳定币与支付 ")?.annotations?.color).toBe("green_background");
    expect(rich.find(r => r.text.content.startsWith("Tether"))?.annotations).toEqual({ bold: true, color: "yellow_background" });
    expect(textOf(feedBlock(row({ importance: 3, tron: 0 }), "industry"))).not.toContain("★");
    // On the competitor page the tag is the player, not the category.
    expect(textOf(feedBlock(row(), "competitor"))).toContain(" Tether ");
  });

  it("puts a time-of-day heading before each new section of the feed", () => {
    const day = BJ("2026-12-04T00:00:00");
    const rows = [
      row({ id: "y", publishedAt: BJ("2026-12-03T23:50:00") }), row({ id: "a", publishedAt: BJ("2026-12-04T01:00:00") }),
      row({ id: "b", publishedAt: BJ("2026-12-04T13:00:00") }),
    ];
    const first = feedBlocks(rows, "industry", day, -1);
    expect(first.blocks.map(b => b.type)).toEqual(["heading_3", "bulleted_list_item", "bulleted_list_item", "heading_3", "bulleted_list_item"]);
    expect(textOf_(first.blocks[0])).toContain("凌晨");
    expect(textOf_(first.blocks[3])).toContain("下午");
    expect(first.segment).toBe(2);
    // A later batch still in the afternoon adds no heading.
    expect(feedBlocks([row({ publishedAt: BJ("2026-12-04T14:00:00") })], "industry", day, 2).blocks.map(b => b.type)).toEqual(["bulleted_list_item"]);
  });

  it("routes only competitor-tagged items to the competitor page", () => {
    expect(isCompetitorItem(row({ entities: '["tether","tron"]' }))).toBe(true);
    expect(isCompetitorItem(row({ entities: '["tron"]' }))).toBe(false);
    expect(isCompetitorItem(row({ entities: "not json" }))).toBe(false);
  });

  it("lays out a brief like the email: verdict, KPI cards, market, industry, events, trends, outlook", () => {
    const series = Array.from({ length: 25 }, (_, i) => [BJ("2026-12-03T09:00:00") + i * 3_600_000, 0.29 - i * 0.0004] as [number, number]);
    const brief = {
      id: "2026-12-04-am", kind: "am", title: "TRON 舆情早报", dateLabel: "2026年12月4日 周五",
      windowStart: BJ("2026-12-03T17:18:00"), windowEnd: BJ("2026-12-04T09:18:00"), generatedAt: 0, nextLabel: "",
      verdict: { level: "关注", change: "降", lead: "WLFI 纠纷为主线", points: ["币市暴跌：约 22 条", "零散"] },
      kpis: { high: 0, highPrev: 0, medium: 9, mediumPrev: 7, negative: 20, negativePrev: 15, relevant: 40, published: 50, publishedPrev: 45, positive: 5, positivePrev: 4 },
      market: { trx: { price: 0.2823, change24h: -3.16, series }, benchmark24h: -4.62, excess24h: 1.46, note: "", coinsNote: "",
        coins: [{ symbol: "JST", name: "JST", price: 0.03, change24h: 1.2, series }] },
      events: [{ key: "k", short: "s", level: "P2", title: "WLFI 纠纷", trend: "up", count: 70, prevCount: 13, state: "双方对峙", escalate: "监管介入",
        happened: "发文指控", view: "双方纠纷", unconfirmed: "", next: "看回应", ids: [], sources: [{ kind: "媒体", label: "报道一", url: "https://x.y/1" }] }],
      others: [{ label: "正面", text: "零散" }], outlook: "继续发酵", asks: [], model: "m",
      trends: { days: ["11-28", "11-29", "11-30", "12-01", "12-02", "12-03", "12-04"], published: [1, 2, 3, 4, 5, 6, 7],
        negativeShare: [10, 11, 12, 13, 14, 15, 16], medium: [1, 1, 2, 2, 3, 3, 4], geoDoubao: [5, 5, 5, 5, 5, 5, 5], geoDeepseek: [4, 4, 4, 4, 4, 4, 4] },
      industry: { total: 1, macro: [{ label: "纳斯达克", value: "24,130", change: "+2.31%", dir: "up" }],
        items: [{ summary: "行业一", categoryLabel: "监管政策", source: "Odaily", url: "https://o/1", tron: 1, tronNote: "" }] },
    } as unknown as BriefData;
    const blocks = briefBlocks(brief);
    const texts = blocks.map(textOf_);
    expect(blocks[1].type).toBe("callout");
    expect((blocks[1].callout as { color: string }).color).toBe("yellow_background");
    expect(texts[1]).toBe("关注 · 较上期降\nWLFI 纠纷为主线");
    expect(((blocks[1].callout as { children: Block[] }).children).map(textOf_)).toEqual(["币市暴跌：约 22 条", "零散"]);
    // Phone layout: no columns anywhere; the KPI cards are one box.
    expect(JSON.stringify(blocks)).not.toContain("column_list");
    expect(texts[2]).toBe("高威胁 0　中威胁 9（昨同时段 7）\n负面 20　昨同时段 15 · 相关 40 条\n新发表 50　昨同时段 45 · 正面 5 条\nTRX 相对大盘 +1.46%　大盘 -4.62%");
    expect(texts).toContain("TRX　$0.2823　-3.16%\nJST　$0.0300　+1.20%");
    expect(texts).toEqual(expect.arrayContaining(["市场走势", "行业动态", "事件追踪", "其他动态"]));
    expect(texts).toContain(" P2  WLFI 纠纷　70 条（上期 13）　▲ 升温");
    expect(texts).toContain("发生了什么　发文指控");
    expect(texts).toContain("今天看什么　看回应");
    expect(texts.some(x => x.startsWith("还没确认"))).toBe(false); // empty fields are left out
    expect(texts).toContain("📍 当前状态　双方对峙");
    expect(texts).toContain("升级条件　监管介入");
    const sources = blocks.find(b => b.type === "toggle") as { toggle: { children: Block[] } };
    expect(textOf_(sources as unknown as Block)).toBe("来源（1）");
    expect(sources.toggle.children.map(textOf_)).toEqual([" 媒体   报道一"]);
    const trends = blocks.find(b => textOf_(b) === "舆情趋势（近 7 日）") as { heading_2: { is_toggleable: boolean; children: Block[] } };
    expect(trends.heading_2.is_toggleable).toBe(true);
    expect(trends.heading_2.children).toHaveLength(4);
    expect(texts.at(-1)).toBe("今日预判\n继续发酵");
    // Every chart fits Notion's 2000-character URL limit, so none is dropped.
    const images = JSON.stringify(blocks).match(/"type":"image"/g) || [];
    expect(images).toHaveLength(5);
  });

  it("renders the data snapshot as tables", () => {
    const blocks = snapshotBlocks(9, [{ symbol: "TRX", price: 0.2996, change24h: -0.34, change7d: 1.2 }], {
      latestDay: "2026-12-03",
      chains: [{ label: "TRON", stablecoins: 8.2e10, stableShare: 29.4, stable7d: -0.5, usdt: 7.9e10, usdtShare: 42.1, fees24h: 1.2e6, token: "TRX", token7d: 1, token30d: 2 }],
      issuers: [{ label: "Tether · USDT 总量", value: 1.8e11, change7d: null, change30d: -2 }],
    });
    expect(textOf(blocks[0])).toBe("📊 09:00 数据快照");
    const tables = blocks.filter(b => b.type === "table") as { table: { children: { table_row: { cells: Rich[][] } }[] } }[];
    expect(tables).toHaveLength(3);
    expect(tables[0].table.children[1].table_row.cells.map(c => c[0].text.content)).toEqual(["TRX", "$0.2996", "-0.34%", "+1.20%"]);
    expect(tables[1].table.children[1].table_row.cells.map(c => c[0].text.content)).toEqual(["TRON", "$82.00B · 29.4%", "$79.00B · 42.1%", "-0.50%"]);
    expect(tables[2].table.children[1].table_row.cells.map(c => c[0].text.content)).toEqual(["Tether · USDT 总量", "$180.00B", "—", "-2.00%"]);
  });
});

function textOf_(block: Record<string, unknown>) {
  const body = block[block.type as string] as { rich_text?: Rich[] };
  return body.rich_text ? body.rich_text.map(r => r.text.content).join("") : "";
}

describe("notion scheduling", () => {
  it("picks the latest snapshot slot reached today (Beijing)", () => {
    expect(dueSnapshotHour(BJ("2026-12-04T08:59:00"))).toBeNull();
    expect(dueSnapshotHour(BJ("2026-12-04T09:00:00"))).toBe(9);
    expect(dueSnapshotHour(BJ("2026-12-04T16:59:00"))).toBe(9);
    expect(dueSnapshotHour(BJ("2026-12-04T17:20:00"))).toBe(17);
    expect(dueSnapshotHour(BJ("2026-12-04T23:45:00"))).toBe(23);
  });

  it("splits blocks into batches of 100", () => {
    expect(chunks(Array.from({ length: 250 }, (_, i) => i)).map(c => c.length)).toEqual([100, 100, 50]);
    expect(chunks([])).toEqual([]);
  });

  it("normalizes Notion page ids from URLs and bare hex", () => {
    const id = "1f2e3d4c5b6a79881f2e3d4c5b6a7988";
    expect(normalizePageId(`https://www.notion.so/team/TRON-${id}?pvs=4`)).toBe("1f2e3d4c-5b6a-7988-1f2e-3d4c5b6a7988");
    expect(normalizePageId("1f2e3d4c-5b6a-7988-1f2e-3d4c5b6a7988")).toBe("1f2e3d4c-5b6a-7988-1f2e-3d4c5b6a7988");
    expect(normalizePageId("not a page")).toBeNull();
  });
});

describe("notion client", () => {
  it("creates a long page with 100 blocks, then appends the rest, and stops at the call budget", async () => {
    const calls: { method: string; url: string; body: { children?: unknown[] } }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ method: String(init.method), url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ id: "page-1" }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new NotionClient("secret", 10, fetcher);
    const blocks = Array.from({ length: 230 }, () => feedBlock(row(), "industry"));
    expect(await client.createPage("day-1", "行业信息流", blocks)).toBe("page-1");
    expect(calls.map(c => `${c.method} ${c.url.replace("https://api.notion.com/v1", "")} ${c.body.children?.length}`)).toEqual([
      "POST /pages 100", "PATCH /blocks/page-1/children 100", "PATCH /blocks/page-1/children 30",
    ]);
    const tight = new NotionClient("secret", 1, fetcher);
    await expect(tight.append("p", blocks)).rejects.toThrow("budget");
  });

  it("calls the global fetch unbound (Workers throws Illegal invocation otherwise)", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (function (this: unknown) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(new Response(JSON.stringify({ id: "db" }), { status: 200 }));
    }) as typeof fetch;
    try {
      expect(await new NotionClient("secret").createPage("p", "2026-12-04")).toBe("db");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("retries a 429 and reports other errors with the status", async () => {
    let n = 0;
    const fetcher = (async () => {
      n++;
      if (n === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
      if (n === 2) return new Response(JSON.stringify({ id: "db" }), { status: 200 });
      return new Response("bad", { status: 400 });
    }) as unknown as typeof fetch;
    const client = new NotionClient("secret", 10, fetcher);
    expect(await client.createPage("p", "2026-12-04")).toBe("db");
    await expect(client.append("p", [feedBlock(row(), "industry")])).rejects.toThrow("400");
  });
});
