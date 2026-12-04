// Notion 同步: pure parts — block builders for the four daily documents (早报 / 晚报 / 行业信息流 /
// 竞品与价格) and the scheduling rules. notion-sync.ts does the D1 reads and the Notion API calls.
import { BRIEF_LABEL, bjDayStart, bjHHMM, type BriefKind } from "./brief-calc";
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
export const callout = (emoji: string, ...rich: RichText[]) => textBlock("callout", rich, { icon: { type: "emoji", emoji } });
export const divider = (): Block => ({ object: "block", type: "divider", divider: {} });

export function table(header: string[], rows: string[][]): Block {
  const row = (cells: string[]): Block => ({
    object: "block", type: "table_row", table_row: { cells: cells.map(c => [t(c || "—")]) },
  });
  return {
    object: "block", type: "table",
    table: { table_width: header.length, has_column_header: true, has_row_header: false, children: [row(header), ...rows.map(row)] },
  };
}

// ------------------------------------------------------------------ database & page properties
export function databaseSchema(parentPageId: string) {
  return {
    parent: { type: "page_id", page_id: parentPageId },
    title: [t("TRON 情报")],
    properties: {
      名称: { title: {} },
      日期: { date: {} },
      类型: { select: { options: (Object.keys(DOC_LABEL) as DocType[]).map(k => ({ name: DOC_LABEL[k] })) } },
    },
  };
}

export function pageProperties(day: string, type: DocType) {
  return {
    名称: { title: [t(`${day} ${DOC_LABEL[type]}`)] },
    日期: { date: { start: day } },
    类型: { select: { name: DOC_LABEL[type] } },
  };
}

// ------------------------------------------------------------------ 早报 / 晚报
type BriefLike = {
  id: string; kind: BriefKind; title: string; dateLabel: string; windowStart: number; windowEnd: number;
  verdict: { level: string; change: string; lead: string; points: string[] };
  kpis: { high: number; highPrev: number; medium: number; mediumPrev: number; negative: number; negativePrev: number;
    relevant: number; published: number; publishedPrev: number; positive: number; positivePrev: number };
  market: { trx: { price: number | null; change24h: number | null }; note: string; coinsNote: string } | null;
  events: { level: string; title: string; trend: string; count: number; prevCount: number | null;
    happened: string; view: string; unconfirmed: string; escalate: string; next: string;
    sources: { kind: string; label: string; url: string }[] }[];
  others: { label: string; text: string }[];
  outlook: string;
  asks?: string[];
  industry?: {
    macro?: { label: string; value: string; change: string }[];
    items: { summary: string; categoryLabel?: string; source?: string; url?: string; tronNote?: string; tron?: number }[];
  } | null;
};

const TREND: Record<string, string> = { up: "升", down: "降", flat: "持平", new: "新" };
const prev = (n: number | null | undefined) => (n === null || n === undefined ? "" : `（上期 ${n}）`);

export function briefBlocks(b: BriefLike, site = "https://trongeo.asia"): Block[] {
  const out: Block[] = [
    para(t(`${b.dateLabel} · 统计窗口 ${bjHHMM(b.windowStart)}–${bjHHMM(b.windowEnd)}`, { color: "gray" }),
      t("  网页版", { url: `${site}/briefs/${b.id}`, color: "gray" })),
    callout(b.verdict.level === "高危" ? "🔴" : b.verdict.level === "关注" ? "🟠" : "🟢",
      t(`${b.verdict.level} · ${b.verdict.change}　`, { bold: true }), t(b.verdict.lead)),
    ...b.verdict.points.map(p => bullet(t(p))),
    heading("核心指标"),
    bullet(t(`负面 ${b.kpis.negative}${prev(b.kpis.negativePrev)}，正面 ${b.kpis.positive}${prev(b.kpis.positivePrev)}`)),
    bullet(t(`高威胁 ${b.kpis.high}${prev(b.kpis.highPrev)}，中威胁 ${b.kpis.medium}${prev(b.kpis.mediumPrev)}`)),
    bullet(t(`发布量 ${b.kpis.published}${prev(b.kpis.publishedPrev)}，相关 ${b.kpis.relevant}`)),
  ];
  if (b.events.length) out.push(heading("重点事件"));
  for (const e of b.events) {
    out.push(heading(`${e.level} · ${e.title}（${e.count} 条${e.prevCount === null ? "" : `，上期 ${e.prevCount}`}，${TREND[e.trend] || e.trend}）`, 3));
    const rows: [string, string][] = [["发生了什么", e.happened], ["怎么看", e.view], ["未证实", e.unconfirmed], ["升级信号", e.escalate], ["接下来看", e.next]];
    for (const [label, text] of rows) if (text?.trim()) out.push(para(t(`${label}：`, { bold: true }), t(text)));
    for (const s of e.sources) out.push(bullet(t(`${s.kind}　`, { color: "gray" }), t(s.label, { url: s.url })));
  }
  if (b.others.length) {
    out.push(heading("其他"));
    for (const o of b.others) out.push(bullet(t(`${o.label}：`, { bold: true }), t(o.text)));
  }
  if (b.market) {
    out.push(heading("市场"));
    if (b.market.note) out.push(para(t(b.market.note)));
    if (b.market.coinsNote) out.push(para(t(b.market.coinsNote)));
  }
  const industry = b.industry?.items || [];
  const macro = b.industry?.macro || [];
  if (industry.length || macro.length) out.push(heading("行业动态"));
  if (macro.length) out.push(para(t(macro.map(m => `${m.label} ${m.value}${m.change ? ` ${m.change}` : ""}`).join(" · "), { color: "gray" })));
  if (industry.length) {
    for (const i of industry) {
      out.push(bullet(
        ...(i.categoryLabel ? [t(`【${i.categoryLabel}】`, { bold: true })] : []),
        t(i.summary, { url: i.url }),
        ...(i.source ? [t(`　${i.source}`, { color: "gray" })] : []),
        ...(i.tron && i.tronNote ? [t(`　TRON：${i.tronNote}`, { italic: true, color: "blue" })] : []),
      ));
    }
  }
  if (b.outlook?.trim()) out.push(heading("研判"), para(t(b.outlook)));
  if (b.asks?.length) {
    out.push(heading("待决事项"));
    for (const a of b.asks) out.push(bullet(t(a)));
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

export function entitiesOf(row: Pick<FeedRow, "entities">): string[] {
  try {
    const list = JSON.parse(row.entities || "[]");
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export const isCompetitorItem = (row: Pick<FeedRow, "entities">) => entitiesOf(row).some(e => COMPETITORS.includes(e));

/** One feed line: time, category (or players), importance, summary linked to the article, sources, TRON note. */
export function feedBlock(row: FeedRow, kind: "industry" | "competitor"): Block {
  const stars = "★".repeat(Math.max(1, Math.min(5, row.importance ?? 1)));
  const players = entitiesOf(row).filter(e => COMPETITORS.includes(e)).map(entLabel);
  const tag = kind === "competitor" && players.length ? players.join(" / ") : catLabel(row.category);
  const sourceNames = (row.sources || row.source).split(",").map(s => srcLabel(s.trim())).filter(Boolean);
  const sourceText = sourceNames.length > 1 ? `${sourceNames[0]} 等 ${sourceNames.length} 家` : sourceNames[0] || "";
  return bullet(
    t(`${bjHHMM(row.publishedAt)} `, { bold: true }),
    t(`【${tag}】`, { bold: true }),
    t(`${stars} `, { color: (row.importance ?? 0) >= 4 ? "red" : "gray" }),
    t(row.summary || row.title, { url: row.url }),
    t(`　${sourceText}`, { color: "gray" }),
    ...(row.tron && row.tronNote ? [t(`　TRON：${row.tronNote}`, { italic: true, color: "blue" })] : []),
  );
}

/** First blocks of a new feed page. */
export function feedIntro(kind: "industry" | "competitor", day: string): Block[] {
  return kind === "industry"
    ? [para(t(`${day} 行业动态，重要度 ${MIN_IMPORTANCE} 星及以上，按分拣时间陆续追加。`, { color: "gray" }))]
    : [para(t(`${day} 竞品（${COMPETITORS.map(entLabel).join("、")}）动态与价格数据：新闻随分拣追加，数据每天 ${SNAPSHOT_HOURS.map(h => `${h}:00`).join(" / ")} 各记一次快照。`, { color: "gray" }))];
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
const pctText = (v: number | null) => (v === null || !Number.isFinite(v) ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(2)}%`);
const share = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)}%`);

export function snapshotBlocks(hour: number, prices: PriceRow[], dash: Dashboard): Block[] {
  const out: Block[] = [heading(`${String(hour).padStart(2, "0")}:00 数据快照`, 3)];
  if (prices.length) {
    out.push(table(["币种", "价格", "24h", "7d"], prices.map(p => [p.symbol, usd(p.price), pctText(p.change24h), pctText(p.change7d)])));
  }
  if (dash.chains.length) {
    out.push(para(t(`各链稳定币（DefiLlama，数据日 ${dash.latestDay || "—"}）`, { color: "gray" })));
    out.push(table(["链", "稳定币", "占比", "7d", "USDT", "USDT 占比", "24h 手续费"], dash.chains.map(c => [
      c.label, usd(c.stablecoins), share(c.stableShare), pctText(c.stable7d), usd(c.usdt), share(c.usdtShare), usd(c.fees24h),
    ])));
  }
  if (dash.issuers.length) {
    out.push(table(["发行方 / 储备", "规模", "7d", "30d"], dash.issuers.map(i => [i.label, usd(i.value), pctText(i.change7d), pctText(i.change30d)])));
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
