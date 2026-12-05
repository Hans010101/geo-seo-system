// Notion 同步: pure parts — block builders for the four daily documents (早报 / 晚报 / 行业信息流 /
// 竞品与价格) and the scheduling rules. notion-sync.ts does the D1 reads and the Notion API calls.
import type { BriefData } from "./brief";
import { BRIEF_LABEL, bjDayStart, bjHHMM } from "./brief-calc";
import { trendChart, trxChart } from "./brief-email";
import { CATEGORIES, ENTITIES, INDUSTRY_SOURCES } from "./industry-calc";

export type DocType = "am" | "pm" | "industry" | "competitor";
export const DOC_LABEL: Record<DocType, string> = {
  am: BRIEF_LABEL.am, pm: BRIEF_LABEL.pm, industry: "行业信息流", competitor: "竞品与价格",
};
/** Beijing hours at which the 竞品与价格 page gets a fresh data snapshot. */
export const SNAPSHOT_HOURS = [9, 17, 23] as const;
/** Feed items below this importance stay on the web page only (same cut as the 早晚报 section). */
export const MIN_IMPORTANCE = 3;
/** Players whose news goes to the 竞品与价格 page (TRON's own news stays in 行业信息流). */
export const COMPETITORS: string[] = ENTITIES.filter(e => e.key !== "tron").map(e => e.key);

// ------------------------------------------------------------------ block primitives
export type RichText = {
  type: "text";
  text: { content: string; link?: { url: string } | null };
  annotations?: { bold?: boolean; italic?: boolean; color?: string };
};
export type Block = Record<string, unknown> & { object: "block"; type: string };

/** Notion caps one text object at 2000 characters. */
const MAX_TEXT = 2000;
const clip = (s: string, max = MAX_TEXT) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const safeUrl = (url?: string | null) => (url && /^https?:\/\//.test(url) && url.length <= 2000 ? url : null);

export function t(content: string, opts: { url?: string | null; bold?: boolean; italic?: boolean; color?: string } = {}): RichText {
  const rt: RichText = { type: "text", text: { content: clip(content) } };
  const link = safeUrl(opts.url);
  if (link) rt.text.link = { url: link };
  const annotations: RichText["annotations"] = {};
  if (opts.bold) annotations.bold = true;
  if (opts.italic) annotations.italic = true;
  if (opts.color) annotations.color = opts.color;
  if (Object.keys(annotations).length) rt.annotations = annotations;
  return rt;
}

const textBlock = (type: string, rich: RichText[], extra: Record<string, unknown> = {}): Block =>
  ({ object: "block", type, [type]: { rich_text: rich.filter(r => r.text.content), ...extra } });

export const heading = (text: string, level: 2 | 3 = 2) => textBlock(`heading_${level}`, [t(text)]);
export const para = (...rich: RichText[]) => textBlock("paragraph", rich);
export const bullet = (...rich: RichText[]) => textBlock("bulleted_list_item", rich);
export const numbered = (...rich: RichText[]) => textBlock("numbered_list_item", rich);
/** Callout with an emoji, an optional Notion color (e.g. "yellow_background") and optional nested blocks. */
export const callout = (emoji: string, ...rich: RichText[]) => textBlock("callout", rich, { icon: { type: "emoji", emoji } });
export const box = (emoji: string, color: string, rich: RichText[], children: Block[] = []) =>
  textBlock("callout", rich, { icon: { type: "emoji", emoji }, color, ...(children.length ? { children } : {}) });
export const divider = (): Block => ({ object: "block", type: "divider", divider: {} });
/** External image (QuickChart); left out when the URL is over Notion's 2000-character limit. */
export function image(url: string, caption = ""): Block[] {
  if (!safeUrl(url)) return [];
  return [{ object: "block", type: "image", image: { type: "external", external: { url }, caption: caption ? [t(caption)] : [] } }];
}

type Cell = string | RichText;
export function table(header: string[], rows: Cell[][]): Block {
  const row = (cells: Cell[], bold = false): Block => ({
    object: "block", type: "table_row",
    table_row: { cells: cells.map(c => [typeof c === "string" ? t(c || "—", bold ? { bold: true } : {}) : c]) },
  });
  return {
    object: "block", type: "table",
    table: { table_width: header.length, has_column_header: true, has_row_header: true, children: [row(header, true), ...rows.map(r => row(r))] },
  };
}

/** Percentage change, green up / red down (the site's and email's convention). */
const pct = (v: number | null | undefined, bold = false): RichText =>
  v === null || v === undefined || !Number.isFinite(v)
    ? t("—", { color: "gray" })
    : t(`${v > 0 ? "+" : ""}${v.toFixed(2)}%`, { color: v >= 0 ? "green" : "red", bold });

// ------------------------------------------------------------------ pages
/** Inside each day page the four documents always sit in this order. */
export const DOC_ORDER: DocType[] = ["am", "pm", "industry", "competitor"];

/** Day page title, e.g. 「2026-12-04 周五」. */
export function dayTitle(day: string) {
  const [y, m, d] = day.split("-").map(Number);
  return `${day} 周${"日一二三四五六"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}`;
}

/** A plain page under another page: a day page under 「TRON 情报」, or one of the day's documents. */
export function childPage(parentPageId: string, title: string, children: Block[] = []) {
  return { parent: { type: "page_id", page_id: parentPageId }, properties: { title: { title: [t(title)] } }, children };
}

// ------------------------------------------------------------------ shared pieces
/** Section heading in the site's style (a red bar before the title); with children it folds them away. */
export const section = (text: string, children?: Block[]) =>
  textBlock("heading_3", [t("▍", { color: "red" }), t(text)], children ? { is_toggleable: true, children } : {});

/**
 * The site's card grid as a header-less table. Notion gives every table column 120px whatever the
 * screen, so two columns fit a phone; an odd last card leaves an empty cell.
 */
export function grid(cells: RichText[][], cols = 2): Block {
  const rows: RichText[][][] = [];
  for (let i = 0; i < cells.length; i += cols) {
    const r = cells.slice(i, i + cols);
    while (r.length < cols) r.push([]);
    rows.push(r);
  }
  return {
    object: "block", type: "table",
    table: {
      table_width: cols, has_column_header: false, has_row_header: false,
      children: rows.map(r => ({ object: "block", type: "table_row", table_row: { cells: r.map(c => c.filter(x => x.text.content)) } })),
    },
  };
}

const br = () => t("\n");
/** One card: gray label, the value, gray note, on three lines. */
const card = (label: string, value: RichText, note = ""): RichText[] =>
  [t(label, { color: "gray" }), br(), value, ...(note ? [br(), t(note, { color: "gray" })] : [])];

// ------------------------------------------------------------------ 早报 / 晚报
// The web page's order and cards (DailyBriefs.tsx): verdict, four KPI cards, market, 行业动态, event
// cards, other news, 7-day trends, outlook.
const LIGHT: Record<string, [string, string]> = {
  平稳: ["🟢", "green_background"], 关注: ["🟡", "yellow_background"], 警戒: ["🟠", "orange_background"], 危机: ["🔴", "red_background"],
};
const TREND: Record<string, [string, string]> = {
  up: ["▲ 升温", "red"], down: ["▼ 缓和", "green"], flat: ["● 持平", "gray"], new: ["◆ 新增", "blue"], closed: ["✓ 结案", "gray"],
};
const LEVEL: Record<string, [string, string]> = { P1: ["🔴", "red_background"], P2: ["🟠", "orange_background"], P3: ["🔵", "blue_background"] };
const SOURCE: Record<string, string> = { 媒体: "blue", 公众号: "green", 网帖: "gray" };
const price = (v: number | null | undefined) => (v === null || v === undefined ? "—" : v >= 0.01 ? `$${v.toFixed(4)}` : `$${v.toExponential(3)}`);
const signed = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(2)}%`);
/** A label line over its text, as the site's 当前状态 / 发生了什么 rows read on a phone. */
const labelled = (label: string, text: string) => para(t(label, { bold: true, color: "gray" }), br(), t(text));

export function briefBlocks(b: BriefData, site = "https://trongeo.asia"): Block[] {
  const [icon, light] = LIGHT[b.verdict.level] || LIGHT["关注"];
  const k = b.kpis;
  const m = b.market;
  const next = b.kind === "pm" ? "明天看什么" : "今天看什么";
  const out: Block[] = [
    para(t(`${b.dateLabel} · 统计窗口 ${bjHHMM(b.windowStart)}–${bjHHMM(b.windowEnd)}　`, { color: "gray" }),
      t("网页版 ↗", { url: `${site}/briefs/${b.id}`, color: "gray" })),
    box(icon, light, [t(`${b.verdict.level} · 较上期${b.verdict.change}`, { bold: true }), br(), t(b.verdict.lead, { bold: true })],
      b.verdict.points.map(point => {
        const [head, ...rest] = point.split("：");
        return rest.length ? numbered(t(`${head}：`, { bold: true }), t(rest.join("："))) : numbered(t(point));
      })),
    grid([
      card("高威胁舆情", t(String(k.high), { bold: true, ...(k.high > 0 ? { color: "red" } : {}) }), `中威胁 ${k.medium}（昨 ${k.mediumPrev}）`),
      card("负面舆情", t(String(k.negative), { bold: true }), `昨 ${k.negativePrev} · 相关 ${k.relevant}`),
      card("新发表舆情", t(String(k.published), { bold: true }), `昨 ${k.publishedPrev} · 正面 ${k.positive}`),
      card("TRX 相对大盘", pct(m?.excess24h, true), `大盘 ${signed(m?.benchmark24h)}`),
    ]),
  ];

  if (m) {
    out.push(section("市场走势"));
    if (m.trx.series.length > 1) out.push(...image(trxChart(m.trx.series, true), "TRX 近 24 小时（小时价，USD）"));
    const coins = [{ symbol: "TRX", price: m.trx.price, change24h: m.trx.change24h }, ...m.coins];
    out.push(grid(coins.map(c => [t(c.symbol, { bold: true }), br(), t(price(c.price)), br(), pct(c.change24h)])));
  }

  const ind = b.industry;
  if (ind && ind.items.length) {
    out.push(section("行业动态"));
    if (ind.macro.length) {
      out.push(grid(ind.macro.map(x => card(x.label, t(x.value, { bold: true }), "").concat(
        x.change ? [t(`  ${x.change}`, { color: x.dir === "up" ? "green" : x.dir === "down" ? "red" : "gray" })] : []))));
    }
    ind.items.forEach((it, i) => {
      if (i) out.push(divider());
      out.push(para(
        t(it.summary, it.tron ? { color: "yellow_background" } : {}), br(),
        t(` ${it.categoryLabel} `, { color: "gray_background" }),
        ...(it.url ? [t("　"), t(it.source || "原文", { url: it.url, color: "gray" })] : []),
      ));
    });
  }

  out.push(section("事件追踪"));
  if (!b.events.length) out.push(para(t("本时段没有需要追踪的事件。", { color: "gray" })));
  for (const e of b.events) {
    const [trendText, trendColor] = TREND[e.trend] || TREND.flat;
    const [levelIcon, levelColor] = LEVEL[e.level] || LEVEL.P3;
    const inside: Block[] = [];
    if (e.state) inside.push(labelled("当前状态", e.state));
    if (e.escalate) inside.push(box("⚠️", "orange_background", [t("升级条件", { bold: true }), br(), t(e.escalate)]));
    for (const [label, text] of [["发生了什么", e.happened], ["怎么看", e.view], ["还没确认", e.unconfirmed], [next, e.next]] as const) {
      if (text?.trim()) inside.push(labelled(label, text));
    }
    const sources = e.sources.filter(x => safeUrl(x.url));
    if (sources.length) {
      inside.push(para(t("来源", { bold: true, color: "gray" }), ...sources.flatMap(src => [
        br(), t(` ${src.kind} `, { color: `${SOURCE[src.kind] || "gray"}_background` }), t(" "), t(src.label, { url: src.url }),
      ])));
    }
    // A bordered card (default-colored callout), like the site's event card.
    out.push(box(levelIcon, "default", [
      t(` ${e.level} `, { bold: true, color: levelColor }), t(" "), t(e.title, { bold: true }), br(),
      t(`${e.count} 条${e.prevCount !== null ? `（上期 ${e.prevCount}）` : ""}　`, { color: "gray" }), t(trendText, { color: trendColor, bold: true }),
    ], inside));
  }

  if (b.others.length) {
    out.push(section("其他动态"));
    b.others.forEach((o, i) => {
      if (i) out.push(divider());
      out.push(labelled(o.label, o.text));
    });
  }

  // 7-day charts fold away so the page stays short on a phone.
  const tr = b.trends;
  if (tr?.days?.length) {
    const red = "#c8202a";
    const charts = [
      ...image(trendChart("bar", tr.days, [{ name: "新发表", values: tr.published, color: red }], "", 140, true), "每日新发表条数（最后一天截至本期）"),
      ...image(trendChart("line", tr.days, [{ name: "负面占比", values: tr.negativeShare, color: red }], "%", 156, true), "负面内容占比"),
      ...image(trendChart("bar", tr.days, [{ name: "中威胁", values: tr.medium, color: red }], "", 156, true), "中威胁条数"),
      ...image(trendChart("line", tr.days, [{ name: "豆包", values: tr.geoDoubao, color: red }, { name: "DeepSeek", values: tr.geoDeepseek, color: "#2f6db3" }], "%", 140, true), "AI 回答负面率（智推时代）"),
    ];
    if (charts.length) out.push(section("舆情趋势（近 7 日）", charts));
  }

  if (b.outlook?.trim()) {
    out.push(box("🔮", "red_background", [t(b.kind === "pm" ? "明日预判" : "今日预判", { bold: true }), br(), t(b.outlook)]));
  }
  return out;
}

// ------------------------------------------------------------------ 行业信息流 / 竞品
export type FeedRow = {
  id: string; source: string; url: string; summary: string | null; title: string; publishedAt: number; fetchedAt?: number;
  category: string | null; importance: number | null; entities: string | null; tron: number | null; tronNote: string | null;
  sourceCount: number | null; sources: string | null;
};

const catLabel = (key: string | null) => CATEGORIES.find(c => c.key === key)?.label || "其他";
const srcLabel = (key: string) => INDUSTRY_SOURCES[key]?.label || key;
const entLabel = (key: string) => ENTITIES.find(e => e.key === key)?.label || key;
/** Tag colors: one per category on 行业信息流, one per player on 竞品与价格. */
const CAT_COLOR: Record<string, string> = {
  regulation: "red", macro: "blue", stablecoin: "green", exchange: "yellow", chain: "purple",
  institution: "brown", tokenization: "pink", security: "orange", market: "gray", other: "gray",
};
const ENT_COLOR: Record<string, string> = { binance: "yellow", solana: "purple", tether: "green", circle: "blue", ethereum: "gray" };

export function entitiesOf(row: Pick<FeedRow, "entities">): string[] {
  try {
    const list = JSON.parse(row.entities || "[]");
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export const isCompetitorItem = (row: Pick<FeedRow, "entities">) => entitiesOf(row).some(e => COMPETITORS.includes(e));
const playersOf = (row: Pick<FeedRow, "entities">) => entitiesOf(row).filter(e => COMPETITORS.includes(e));

/**
 * One feed item, laid out like the site's 行业快讯 row: the summary on its own line (bold for
 * importance 4–5, yellow when it concerns TRON), then a gray line with time, importance dots, tag
 * and the sources (the only link), then the TRON note; a divider below gives each item room.
 */
export function feedItem(row: FeedRow, kind: "industry" | "competitor"): Block[] {
  const importance = Math.max(0, Math.min(5, row.importance ?? 0));
  const players = playersOf(row);
  const tags: [string, string][] = kind === "competitor" && players.length
    ? players.map(p => [entLabel(p), ENT_COLOR[p] || "gray"])
    : [[catLabel(row.category), CAT_COLOR[row.category || "other"] || "gray"]];
  const names = Array.from(new Set((row.sources || row.source).split(",").map(s => srcLabel(s.trim())).filter(Boolean)));
  const sourceText = names.length > 2 ? `${names.slice(0, 2).join(" · ")} 等 ${names.length} 家`
    : names.length ? names.join(" · ") : "原文";
  return [
    para(
      t(row.summary || row.title, { bold: importance >= 4, ...(row.tron ? { color: "yellow_background" } : {}) }), br(),
      t(`${bjHHMM(row.publishedAt)}　`, { color: "gray" }),
      t("●".repeat(importance), { color: importance >= 5 ? "red" : importance >= 4 ? "orange" : "gray" }),
      t("○".repeat(5 - importance), { color: "gray" }), t("　"),
      ...tags.flatMap(([label, color]) => [t(` ${label} `, { color: `${color}_background` }), t(" ")]),
      t(" "), t(sourceText, { url: row.url, color: "gray" }),
      ...(row.tron && row.tronNote ? [br(), t(`TRON：${row.tronNote}`, { italic: true, color: "brown" })] : []),
    ),
    divider(),
  ];
}

/** A batch of feed items, newest first: the sync inserts each batch at the top of the page. */
export function feedBlocks(rows: FeedRow[], kind: "industry" | "competitor"): Block[] {
  return [...rows].sort((a, b) => b.publishedAt - a.publishedAt).flatMap(r => feedItem(r, kind));
}

type StatRow = Pick<FeedRow, "category" | "importance" | "entities">;
/** The counts line at the top of a feed page (the site's stat cards): total, important, then per tag. */
export function feedStatsText(kind: "industry" | "competitor", rows: StatRow[]): RichText[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const keys = kind === "competitor" ? playersOf(r).map(entLabel) : [catLabel(r.category)];
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1);
  }
  const important = rows.filter(r => (r.importance ?? 0) >= 4).length;
  const parts = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).map(([key, n]) => `${key} ${n}`);
  return [
    t(`共 ${rows.length} 条`, { bold: true }), t(`　重要 ${important} 条`, { color: important ? "orange" : "gray" }),
    ...(parts.length ? [br(), t(parts.join(" · "), { color: "gray" })] : []),
  ];
}
export const feedStats = (kind: "industry" | "competitor", rows: StatRow[]) => box("📊", "gray_background", feedStatsText(kind, rows));

// ------------------------------------------------------------------ 竞品数据快照
type Dashboard = {
  latestDay: string | null;
  chains: { label: string; stablecoins: number | null; stableShare: number | null; stable7d: number | null;
    usdt: number | null; usdtShare: number | null; fees24h: number | null; token: string | null; token7d: number | null; token30d: number | null }[];
  issuers: { label: string; value: number | null; change7d: number | null; change30d: number | null }[];
};
export type PriceRow = { symbol: string; price: number | null; change24h: number | null; change7d: number | null };

const usd = (v: number | null) => {
  if (v === null || !Number.isFinite(v)) return "—";
  if (Math.abs(v) >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (Math.abs(v) >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (Math.abs(v) >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(v < 1 ? 4 : 2)}`;
};
const share = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)}%`);

export function snapshotBlocks(hour: number, prices: PriceRow[], dash: Dashboard): Block[] {
  const out: Block[] = [heading(`📊 ${String(hour).padStart(2, "0")}:00 数据快照`, 3)];
  if (prices.length) {
    out.push(table(["币种", "价格", "24h", "7d"], prices.map(p => [p.symbol, usd(p.price), pct(p.change24h), pct(p.change7d)])));
  }
  if (dash.chains.length) {
    out.push(para(t(`各链稳定币　DefiLlama，数据日 ${dash.latestDay || "—"}`, { color: "gray" })));
    // Four columns: wider tables scroll sideways on a phone.
    out.push(table(["链", "稳定币", "USDT", "7d"], dash.chains.map(c => [
      c.label, `${usd(c.stablecoins)} · ${share(c.stableShare)}`, `${usd(c.usdt)} · ${share(c.usdtShare)}`, pct(c.stable7d),
    ])));
  }
  if (dash.issuers.length) {
    out.push(table(["发行方 / 储备", "规模", "7d", "30d"], dash.issuers.map(i => [i.label, usd(i.value), pct(i.change7d), pct(i.change30d)])));
  }
  return out;
}

// ------------------------------------------------------------------ scheduling
/** The snapshot slot due at `now` (Beijing): the latest of SNAPSHOT_HOURS already reached today, or null before 09:00. */
export function dueSnapshotHour(now: number): number | null {
  const hour = Math.floor((now - bjDayStart(now)) / 3_600_000);
  const due = SNAPSHOT_HOURS.filter(h => h <= hour);
  return due.length ? due[due.length - 1] : null;
}

/** Splits blocks into Notion's 100-per-request batches. */
export function chunks<T>(list: T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
