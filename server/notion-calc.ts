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
export const richHeading = (level: 2 | 3, ...rich: RichText[]) => textBlock(`heading_${level}`, rich);
export const para = (...rich: RichText[]) => textBlock("paragraph", rich);
export const bullet = (...rich: RichText[]) => textBlock("bulleted_list_item", rich);
export const numbered = (...rich: RichText[]) => textBlock("numbered_list_item", rich);
/** Callout with an emoji, an optional Notion color (e.g. "yellow_background") and optional nested blocks. */
export const callout = (emoji: string, ...rich: RichText[]) => textBlock("callout", rich, { icon: { type: "emoji", emoji } });
export const box = (emoji: string, color: string, rich: RichText[], children: Block[] = []) =>
  textBlock("callout", rich, { icon: { type: "emoji", emoji }, color, ...(children.length ? { children } : {}) });
export const divider = (): Block => ({ object: "block", type: "divider", divider: {} });
/** Collapsed list item that opens to show its children (keeps long lists short on a phone). */
export const toggle = (rich: RichText[], children: Block[]) => textBlock("toggle", rich, { children });
/** A section heading that folds its content away. */
export const foldHeading = (text: string, children: Block[]) => textBlock("heading_2", [t(text)], { is_toggleable: true, children });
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

// ------------------------------------------------------------------ 早报 / 晚报
// Same order and wording as the email (brief-email.ts): verdict, four KPI cards, market, 行业动态,
// event tracking, other news, 7-day trends, outlook.
const LIGHT: Record<string, [string, string]> = {
  平稳: ["🟢", "green_background"], 关注: ["🟡", "yellow_background"], 警戒: ["🟠", "orange_background"], 危机: ["🔴", "red_background"],
};
const TREND: Record<string, [string, string]> = {
  up: ["▲ 升温", "red"], down: ["▼ 缓和", "green"], flat: ["● 持平", "gray"], new: ["◆ 新增", "blue"], closed: ["✓ 结案", "gray"],
};
const LEVEL: Record<string, string> = { P1: "red_background", P2: "yellow_background", P3: "blue_background" };
const SOURCE: Record<string, string> = { 媒体: "blue", 公众号: "green", 网帖: "gray" };
const price = (v: number | null | undefined) => (v === null || v === undefined ? "—" : v >= 0.01 ? `$${v.toFixed(4)}` : `$${v.toExponential(3)}`);
const br = () => t("\n");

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
  ];

  // Phones stack Notion columns, so the four KPI cards become one compact box.
  const bench = m?.benchmark24h;
  out.push(box("📊", "gray_background", [
    t("高威胁 ", { color: "gray" }), t(String(k.high), { bold: true, color: k.high > 0 ? "red" : "default" }),
    t(`　中威胁 ${k.medium}（昨同时段 ${k.mediumPrev}）`, { color: "gray" }), br(),
    t("负面 ", { color: "gray" }), t(String(k.negative), { bold: true }),
    t(`　昨同时段 ${k.negativePrev} · 相关 ${k.relevant} 条`, { color: "gray" }), br(),
    t("新发表 ", { color: "gray" }), t(String(k.published), { bold: true }),
    t(`　昨同时段 ${k.publishedPrev} · 正面 ${k.positive} 条`, { color: "gray" }), br(),
    t("TRX 相对大盘 ", { color: "gray" }), pct(m?.excess24h, true),
    t(`　大盘 ${bench === null || bench === undefined ? "—" : `${bench > 0 ? "+" : ""}${bench.toFixed(2)}%`}`, { color: "gray" }),
  ]));

  if (m) {
    out.push(heading("市场走势"));
    if (m.trx.series.length > 1) out.push(...image(trxChart(m.trx.series, true), "TRX 近 24 小时（小时价，USD）"));
    const coins = [{ symbol: "TRX", price: m.trx.price, change24h: m.trx.change24h }, ...m.coins];
    out.push(para(...coins.flatMap((c, i) => [
      ...(i ? [br()] : []), t(c.symbol, { bold: true }), t(`　${price(c.price)}　`), pct(c.change24h, i === 0),
    ])));
  }

  const ind = b.industry;
  if (ind && ind.items.length) {
    out.push(heading("行业动态"));
    if (ind.macro.length) {
      out.push(para(...ind.macro.flatMap((x, i) => [
        t(`${i ? "　　" : ""}${x.label} `, { color: "gray" }), t(x.value, { bold: true }),
        ...(x.change ? [t(` ${x.change}`, { color: x.dir === "up" ? "green" : x.dir === "down" ? "red" : "gray" })] : []),
      ])));
    }
    for (const it of ind.items) {
      out.push(bullet(
        t(` ${it.categoryLabel} `, { color: "gray_background" }), t(" "),
        t(it.summary, it.tron ? { color: "yellow_background" } : {}),
        ...(it.url ? [t("　"), t(it.source || "原文", { url: it.url, color: "gray" })] : []),
      ));
    }
  }

  out.push(heading("事件追踪"));
  if (!b.events.length) out.push(para(t("本时段没有需要追踪的事件。", { color: "gray" })));
  b.events.forEach((e, i) => {
    const [trendText, trendColor] = TREND[e.trend] || TREND.flat;
    if (i) out.push(divider());
    out.push(richHeading(3,
      t(` ${e.level} `, { bold: true, color: LEVEL[e.level] || "blue_background" }), t(` ${e.title}　`),
      t(`${e.count} 条${e.prevCount !== null ? `（上期 ${e.prevCount}）` : ""}　`, { color: "gray" }),
      t(trendText, { color: trendColor }),
    ));
    if (e.state) out.push(para(t("📍 当前状态　", { bold: true, color: "gray" }), t(e.state)));
    if (e.escalate) out.push(box("⚠️", "orange_background", [t("升级条件　", { bold: true }), t(e.escalate)]));
    for (const [label, text] of [["发生了什么", e.happened], ["怎么看", e.view], ["还没确认", e.unconfirmed], [next, e.next]] as const) {
      if (text?.trim()) out.push(para(t(`${label}　`, { bold: true, color: "gray" }), t(text)));
    }
    const sources = e.sources.filter(x => safeUrl(x.url));
    if (sources.length) {
      out.push(toggle([t(`来源（${sources.length}）`, { color: "gray" })], sources.map(src =>
        para(t(` ${src.kind} `, { color: `${SOURCE[src.kind] || "gray"}_background` }), t("  "), t(src.label, { url: src.url })))));
    }
  });

  if (b.others.length) {
    out.push(heading("其他动态"));
    for (const o of b.others) out.push(para(t(`${o.label}　`, { bold: true, color: "gray" }), t(o.text)));
  }

  // 7-day charts sit in a folded heading so the page stays short on a phone.
  const tr = b.trends;
  if (tr?.days?.length) {
    const red = "#c8202a";
    const charts = [
      ...image(trendChart("bar", tr.days, [{ name: "新发表", values: tr.published, color: red }], "", 140, true), "每日新发表条数（最后一天截至本期）"),
      ...image(trendChart("line", tr.days, [{ name: "负面占比", values: tr.negativeShare, color: red }], "%", 156, true), "负面内容占比"),
      ...image(trendChart("bar", tr.days, [{ name: "中威胁", values: tr.medium, color: red }], "", 156, true), "中威胁条数"),
      ...image(trendChart("line", tr.days, [{ name: "豆包", values: tr.geoDoubao, color: red }, { name: "DeepSeek", values: tr.geoDeepseek, color: "#2f6db3" }], "%", 140, true), "AI 回答负面率（智推时代）"),
    ];
    if (charts.length) out.push(foldHeading("舆情趋势（近 7 日）", charts));
  }

  if (b.outlook?.trim()) {
    out.push(box("🔮", "red_background", [t(b.kind === "pm" ? "明日预判" : "今日预判", { bold: true }), br(), t(b.outlook)]));
  }
  return out;
}

// ------------------------------------------------------------------ 行业信息流 / 竞品
export type FeedRow = {
  id: string; source: string; url: string; summary: string | null; title: string; publishedAt: number;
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

/**
 * One feed line: time, colored tag, ★ for importance 4–5, the summary as plain text (yellow when it
 * concerns TRON), then the source name carrying the link, and the TRON note.
 */
export function feedBlock(row: FeedRow, kind: "industry" | "competitor"): Block {
  const importance = row.importance ?? 0;
  const players = entitiesOf(row).filter(e => COMPETITORS.includes(e));
  const tags: [string, string][] = kind === "competitor" && players.length
    ? players.map(p => [entLabel(p), ENT_COLOR[p] || "gray"])
    : [[catLabel(row.category), CAT_COLOR[row.category || "other"] || "gray"]];
  const sourceNames = (row.sources || row.source).split(",").map(s => srcLabel(s.trim())).filter(Boolean);
  const sourceText = sourceNames.length > 1 ? `${sourceNames[0]} 等 ${sourceNames.length} 家` : sourceNames[0] || "原文";
  return bullet(
    t(`${bjHHMM(row.publishedAt)}  `, { color: "gray" }),
    ...tags.flatMap(([label, color]) => [t(` ${label} `, { color: `${color}_background` }), t(" ")]),
    ...(importance >= 4 ? [t(`${"★".repeat(Math.min(5, importance))} `, { color: "red" })] : []),
    t(row.summary || row.title, { bold: importance >= 4, ...(row.tron ? { color: "yellow_background" } : {}) }),
    t("　"), t(sourceText, { url: row.url, color: "gray" }),
    ...(row.tron && row.tronNote ? [t(`　TRON：${row.tronNote}`, { italic: true, color: "brown" })] : []),
  );
}

/** Time-of-day sections on the feed pages; items fetched just after midnight but published the day before go in the first. */
export const FEED_SEGMENTS = [
  { from: 0, label: "🌙 凌晨　00:00–06:00" }, { from: 6, label: "🌅 上午　06:00–12:00" },
  { from: 12, label: "☀️ 下午　12:00–18:00" }, { from: 18, label: "🌆 晚间　18:00–24:00" },
] as const;
export function feedSegment(publishedAt: number, dayStart: number): number {
  if (publishedAt < dayStart) return 0;
  const hour = Math.floor((publishedAt - dayStart) / 3_600_000);
  let seg = 0;
  FEED_SEGMENTS.forEach((x, i) => { if (hour >= x.from) seg = i; });
  return seg;
}

/** Feed lines with a section heading in front of each time-of-day section not yet on the page. */
export function feedBlocks(rows: FeedRow[], kind: "industry" | "competitor", dayStart: number, lastSegment: number): { blocks: Block[]; segment: number } {
  const blocks: Block[] = [];
  let segment = lastSegment;
  for (const row of rows) {
    const seg = feedSegment(row.publishedAt, dayStart);
    if (seg > segment) { segment = seg; blocks.push(heading(FEED_SEGMENTS[seg].label, 3)); }
    blocks.push(feedBlock(row, kind));
  }
  return { blocks, segment };
}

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
