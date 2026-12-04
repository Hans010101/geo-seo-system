import { describe, expect, it } from "vitest";
import {
  briefBlocks, chunks, databaseSchema, dueSnapshotHour, feedBlock, isCompetitorItem, pageProperties, snapshotBlocks, t,
  type FeedRow,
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

  it("builds the database and page properties", () => {
    const schema = databaseSchema("p1") as { properties: { 类型: { select: { options: { name: string }[] } } } };
    expect(schema.properties.类型.select.options.map(o => o.name)).toEqual(["早报", "晚报", "行业信息流", "竞品与价格"]);
    const props = pageProperties("2026-12-04", "competitor") as { 名称: { title: Rich[] }; 日期: { date: { start: string } } };
    expect(props.名称.title[0].text.content).toBe("2026-12-04 竞品与价格");
    expect(props.日期.date.start).toBe("2026-12-04");
  });

  it("formats a feed line with time, tag, stars, linked summary, sources and the TRON note", () => {
    const line = feedBlock(row(), "industry");
    expect(line.type).toBe("bulleted_list_item");
    expect(textOf(line)).toBe("10:05 【稳定币与支付】★★★★ Tether 冻结 70 亿美元 USDT　Odaily 等 3 家　TRON：涉及 TRON 上 USDT");
    const rich = (line.bulleted_list_item as { rich_text: Rich[] }).rich_text;
    expect(rich.find(r => r.text.content.startsWith("Tether"))?.text.link?.url).toBe("https://www.odaily.news/zh-CN/newsflash/1");
    // On the competitor page the tag is the player, not the category.
    expect(textOf(feedBlock(row(), "competitor"))).toContain("【Tether】");
  });

  it("routes only competitor-tagged items to the competitor page", () => {
    expect(isCompetitorItem(row({ entities: '["tether","tron"]' }))).toBe(true);
    expect(isCompetitorItem(row({ entities: '["tron"]' }))).toBe(false);
    expect(isCompetitorItem(row({ entities: "not json" }))).toBe(false);
  });

  it("lays out a brief: verdict, kpis, events with sources, industry, outlook", () => {
    const blocks = briefBlocks({
      id: "2026-12-04-am", kind: "am", title: "TRON 舆情早报", dateLabel: "2026年12月4日 周五",
      windowStart: BJ("2026-12-03T17:18:00"), windowEnd: BJ("2026-12-04T09:18:00"),
      verdict: { level: "关注", change: "升", lead: "WLFI 纠纷为主线", points: ["要点一"] },
      kpis: { high: 0, highPrev: 0, medium: 9, mediumPrev: 7, negative: 20, negativePrev: 15, relevant: 40, published: 50, publishedPrev: 45, positive: 5, positivePrev: 4 },
      market: { trx: { price: 0.3, change24h: 1 }, note: "TRX 抗跌", coinsNote: "" },
      events: [{ level: "P2", title: "WLFI 纠纷", trend: "up", count: 70, prevCount: 13, happened: "发文指控", view: "双方纠纷",
        unconfirmed: "", escalate: "监管介入", next: "看回应", sources: [{ kind: "媒体", label: "报道一", url: "https://x.y/1" }] }],
      others: [{ label: "正面", text: "零散" }], outlook: "继续发酵", asks: [],
      industry: { macro: [{ label: "纳斯达克", value: "24,130", change: "+2.31%" }], items: [{ summary: "行业一", categoryLabel: "监管政策", source: "Odaily", url: "https://o/1", tron: 0, tronNote: "" }] },
    });
    const texts = blocks.map(textOf_);
    expect(texts[1]).toBe("关注 · 升　WLFI 纠纷为主线");
    expect(texts).toContain("P2 · WLFI 纠纷（70 条，上期 13，升）");
    expect(texts).toContain("发生了什么：发文指控");
    expect(texts.some(x => x.startsWith("未证实"))).toBe(false); // empty fields are left out
    expect(texts).toContain("媒体　报道一");
    expect(texts).toContain("纳斯达克 24,130 +2.31%");
    expect(texts).toContain("【监管政策】行业一　Odaily");
    expect(texts.at(-1)).toBe("继续发酵");
  });

  it("renders the data snapshot as tables", () => {
    const blocks = snapshotBlocks(9, [{ symbol: "TRX", price: 0.2996, change24h: -0.34, change7d: 1.2 }], {
      latestDay: "2026-12-03",
      chains: [{ label: "TRON", stablecoins: 8.2e10, stableShare: 29.4, stable7d: -0.5, usdt: 7.9e10, usdtShare: 42.1, fees24h: 1.2e6, token: "TRX", token7d: 1, token30d: 2 }],
      issuers: [{ label: "Tether · USDT 总量", value: 1.8e11, change7d: null, change30d: -2 }],
    });
    expect(textOf(blocks[0])).toBe("09:00 数据快照");
    const tables = blocks.filter(b => b.type === "table") as { table: { children: { table_row: { cells: Rich[][] } }[] } }[];
    expect(tables).toHaveLength(3);
    expect(tables[0].table.children[1].table_row.cells.map(c => c[0].text.content)).toEqual(["TRX", "$0.2996", "-0.34%", "+1.20%"]);
    expect(tables[1].table.children[1].table_row.cells.map(c => c[0].text.content)).toEqual(["TRON", "$82.00B", "29.4%", "-0.50%", "$79.00B", "42.1%", "$1.2M"]);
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
    expect(await client.createPage("db-1", "2026-12-04", "industry", blocks)).toBe("page-1");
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
      expect((await new NotionClient("secret").createDatabase("p")).id).toBe("db");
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
    expect((await client.createDatabase("p")).id).toBe("db");
    await expect(client.append("p", [feedBlock(row(), "industry")])).rejects.toThrow("400");
  });
});
