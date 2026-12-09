// 专项处置：Muse 侧「舆情专项台账 + 投诉处置」的只读镜像。
// Muse 每轮复查 / 立项 / 投诉 / 归档后推送到 /api/sync/*（Bearer 口令），这里只存结构化数据和 Google 链接，
// 截图与底账留在 Google。页面顶部的全局看板用 TRONGEO 自己的舆情数据和最新一期早晚报计算，不从 Muse 同步。
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getDb, getSysConfig, setSysConfig } from "./db";

type D1Stmt = { bind(...v: unknown[]): D1Stmt; all<T = unknown>(): Promise<{ results: T[] }>; first<T = unknown>(): Promise<T | null>; run(): Promise<{ meta?: { changes?: number } }> };
type D1Like = { prepare(sql: string): D1Stmt; batch(s: D1Stmt[]): Promise<{ meta?: { changes?: number } }[]> };

async function d1(): Promise<D1Like> {
  const database = await getDb();
  if (!database) throw new Error("Database unavailable");
  return (database as unknown as { $client: D1Like }).$client;
}

const DAY = 86_400_000;
const BJ = 8 * 3_600_000;
/** Beijing calendar day (YYYY-MM-DD) of a timestamp. */
export const bjDay = (ms: number) => new Date(ms + BJ).toISOString().slice(0, 10);
/** Start of the Beijing day that contains ms. */
export const bjDayStart = (ms: number) => Math.floor((ms + BJ) / DAY) * DAY - BJ;

export function syncAuthorized(header: string | null | undefined, token: string | undefined): boolean {
  if (!token || token.length < 32 || !header?.startsWith("Bearer ")) return false;
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(header.slice(7)), hash(token));
}

// ─── Payload validation ───

/** ms number, ISO string, or "YYYY-MM-DD HH:mm[:ss]" / "YYYY-MM-DD" read as Beijing time. */
export function parseTime(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.round(value < 1e12 ? value * 1000 : value) : NaN;
  if (typeof value !== "string") return NaN;
  const s = value.trim();
  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (local) {
    const [, y, mo, d, h = "0", mi = "0", se = "0"] = local;
    return Date.UTC(+y, +mo - 1, +d, +h, +mi, +se) - BJ;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : NaN;
}

const text = (max: number) => z.preprocess(v => (v === null || v === undefined ? "" : typeof v === "number" ? String(v) : v), z.string().trim().max(max));
const optText = (max: number) => z.preprocess(v => (v === undefined || v === null ? null : typeof v === "number" ? String(v) : v), z.string().trim().max(max).nullable())
  .transform(v => (v ? v : null));
const time = z.unknown().transform((v, ctx) => {
  const t = parseTime(v);
  if (Number.isNaN(t)) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: "无法识别的时间" }); return z.NEVER; }
  return t;
});
const link = z.preprocess(v => (v === undefined || v === null ? null : v), z.string().trim().max(2048).nullable())
  .transform((v, ctx) => {
    if (!v) return null;
    try {
      const u = new URL(v);
      if (u.protocol === "https:" || u.protocol === "http:") return v;
    } catch {}
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "链接须为 http(s) 地址，没有链接请留空" });
    return z.NEVER;
  });
const flag = z.preprocess(v => (v === "是" ? true : v === "否" || v === "" || v === null || v === undefined ? false : v), z.boolean());
const count = z.preprocess(v => (v === "" || v === null || v === undefined ? null : typeof v === "string" ? Number(v.replace(/[,，\s]/g, "")) : v),
  z.number().int().min(0).nullable());
const slugSchema = z.string().trim().min(1).max(80).regex(/^[a-z0-9][a-z0-9-]*$/, "slug 只能用小写字母、数字和连字符");

export const topicSchema = z.object({
  slug: slugSchema,
  name: text(60).refine(v => v.length > 0, "缺少专项名称"),
  keywords: z.union([z.array(z.string().trim().max(40)).max(40), z.string().max(400)]).optional()
    .transform(v => (Array.isArray(v) ? v.join("、") : v?.trim() || null)),
  established_at: time.optional(),
  status: z.enum(["active", "archived", "setting_up"]).default("active"),
  sheet_url: link.optional(),
  drive_url: link.optional(),
  screenshots_url: link.optional(),
  complained_total: count.optional(),
  recomplaint_rounds: count.optional(),
  recomplaint_pending: flag.optional(),
  event_keys: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
}).strict();

export const entrySchema = z.object({
  seq: z.preprocess(v => (typeof v === "string" ? Number(v) : v), z.number().int().positive()),
  title: text(1000).refine(v => v.length > 0, "缺少标题"),
  platform: text(40),
  url: link.optional(),
  published_at: time.optional(),
  author: optText(200).optional(),
  read_count: count.optional(),
  sentiment: z.preprocess(v => (v === "" || v === null || v === undefined ? null : typeof v === "string" ? Number(v) : v), z.number().int().min(1).max(5).nullable()).optional(),
  summary: optText(400).optional(),
  first_seen_date: optText(20).optional(),
  link_status: z.preprocess(v => (v === "失效" ? "dead" : v === "" || v === null || v === undefined || v === "有效" ? "valid" : v), z.enum(["valid", "dead"])),
  dead_found_at: optText(40).optional(),
  complained: flag.optional(),
  complaint_count: count.optional(),
  evidenced: flag.optional(),
  screenshot_file: optText(300).optional(),
  screenshot_drive_url: link.optional(),
  note: optText(4000).optional(),
}).strict();

export const reviewSchema = z.object({
  reviewed_at: time.refine(v => v !== null, "缺少复查时间"),
  added: count.optional(),
  newly_dead: count.optional(),
  total: count.optional(),
  note: optText(2000).optional(),
}).strict();

export type TopicInput = z.infer<typeof topicSchema>;
export type EntryInput = z.infer<typeof entrySchema>;
export type ReviewInput = z.infer<typeof reviewSchema>;

export class SyncValidationError extends Error {
  constructor(public details: { index: number | null; field: string; message: string }[]) {
    super("payload invalid");
  }
}

/** Whole-batch validation: any bad item rejects the batch and nothing is written. */
export function parseBatch<S extends z.ZodTypeAny>(schema: S, body: unknown, key: string, max: number): z.infer<S>[] {
  const items = Array.isArray(body) ? body
    : body && typeof body === "object" && Array.isArray((body as Record<string, unknown>)[key]) ? (body as Record<string, unknown[]>)[key]
    : body && typeof body === "object" ? [body] : null;
  if (!items || items.length === 0) throw new SyncValidationError([{ index: null, field: key, message: `请求体需为对象、数组或 { ${key}: [...] }` }]);
  if (items.length > max) throw new SyncValidationError([{ index: null, field: key, message: `单批最多 ${max} 条` }]);
  const out: z.infer<S>[] = [];
  const details: { index: number | null; field: string; message: string }[] = [];
  items.forEach((item, index) => {
    const r = schema.safeParse(item);
    if (r.success) out.push(r.data);
    else for (const issue of r.error.issues) details.push({ index, field: issue.path.join(".") || "(item)", message: issue.message });
  });
  if (details.length) throw new SyncValidationError(details.slice(0, 50));
  return out;
}

const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 32);

// ─── Writes ───

function topicUpsert(client: D1Like, t: TopicInput, now: number): D1Stmt {
  // Fields left out of the payload keep their stored value (COALESCE on excluded NULLs is not used:
  // an explicit null clears a link). Absent keys are sent as the stored-value sentinel below.
  const has = (k: keyof TopicInput) => Object.prototype.hasOwnProperty.call(t, k) && t[k] !== undefined;
  const cols: [string, unknown][] = [
    ["name", t.name],
    ["status", t.status],
    ...(has("keywords") ? [["keywords", t.keywords] as [string, unknown]] : []),
    ...(has("established_at") ? [["establishedAt", t.established_at] as [string, unknown]] : []),
    ...(has("sheet_url") ? [["sheetUrl", t.sheet_url] as [string, unknown]] : []),
    ...(has("drive_url") ? [["driveUrl", t.drive_url] as [string, unknown]] : []),
    ...(has("screenshots_url") ? [["screenshotsUrl", t.screenshots_url] as [string, unknown]] : []),
    ...(has("complained_total") ? [["complainedTotal", t.complained_total] as [string, unknown]] : []),
    ...(has("recomplaint_rounds") ? [["recomplaintRounds", t.recomplaint_rounds] as [string, unknown]] : []),
    ...(has("recomplaint_pending") ? [["recomplaintPending", t.recomplaint_pending ? 1 : 0] as [string, unknown]] : []),
    ...(has("event_keys") ? [["eventKeys", JSON.stringify(t.event_keys)] as [string, unknown]] : []),
  ];
  const hash = digest(t);
  const names = cols.map(c => c[0]);
  return client.prepare(
    `INSERT INTO specialTopics (slug, ${names.join(", ")}, hash, createdAt, updatedAt) VALUES (?, ${names.map(() => "?").join(", ")}, ?, ?, ?)
     ON CONFLICT(slug) DO UPDATE SET ${names.map(n => `${n} = excluded.${n}`).join(", ")}, hash = excluded.hash, updatedAt = excluded.updatedAt
     WHERE specialTopics.hash IS NOT excluded.hash`,
  ).bind(t.slug, ...cols.map(c => c[1]), hash, now, now);
}

export async function upsertTopics(topics: TopicInput[]) {
  const client = await d1();
  const now = Date.now();
  const res = await client.batch(topics.map(t => topicUpsert(client, t, now)));
  const upserted = res.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
  await touchSync(client, now);
  return { upserted, skipped: topics.length - upserted };
}

/** Entries may arrive before their topic: create a 立项中 placeholder that the topic push fills in. */
function placeholderTopic(client: D1Like, slug: string, now: number): D1Stmt {
  return client.prepare(`INSERT OR IGNORE INTO specialTopics (slug, name, status, createdAt, updatedAt) VALUES (?, ?, 'setting_up', ?, ?)`)
    .bind(slug, slug, now, now);
}

export async function upsertEntries(slug: string, entries: EntryInput[]) {
  const client = await d1();
  const now = Date.now();
  const seqs = new Set<number>();
  for (const e of entries) {
    if (seqs.has(e.seq)) throw new SyncValidationError([{ index: null, field: "seq", message: `同一批内序号 ${e.seq} 重复` }]);
    seqs.add(e.seq);
  }
  const stmts = [placeholderTopic(client, slug, now), ...entries.map(e => client.prepare(
    `INSERT INTO specialEntries (topicSlug, seq, title, platform, url, publishedAt, author, readCount, sentiment, summary, firstSeenDate,
       linkStatus, deadFoundAt, complained, complaintCount, evidenced, screenshotFile, screenshotUrl, note, hash, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(topicSlug, seq) DO UPDATE SET title = excluded.title, platform = excluded.platform, url = excluded.url,
       publishedAt = excluded.publishedAt, author = excluded.author, readCount = excluded.readCount, sentiment = excluded.sentiment,
       summary = excluded.summary, firstSeenDate = excluded.firstSeenDate, linkStatus = excluded.linkStatus, deadFoundAt = excluded.deadFoundAt,
       complained = excluded.complained, complaintCount = excluded.complaintCount, evidenced = excluded.evidenced,
       screenshotFile = excluded.screenshotFile, screenshotUrl = excluded.screenshotUrl, note = excluded.note,
       hash = excluded.hash, updatedAt = excluded.updatedAt
     WHERE specialEntries.hash IS NOT excluded.hash`,
  ).bind(
    slug, e.seq, e.title, e.platform, e.url ?? null, e.published_at ?? null, e.author ?? null, e.read_count ?? null, e.sentiment ?? null,
    e.summary ?? null, e.first_seen_date ?? null, e.link_status, e.dead_found_at ?? null, e.complained ? 1 : 0,
    e.complaint_count ?? (e.complained ? 1 : 0), e.evidenced ? 1 : 0, e.screenshot_file ?? null, e.screenshot_drive_url ?? null,
    e.note ?? null, digest(e), now,
  ))];
  const res = await client.batch(stmts);
  const upserted = res.slice(1).reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
  await touchSync(client, now);
  return { upserted, skipped: entries.length - upserted };
}

export async function addReviews(slug: string, reviews: ReviewInput[]) {
  const client = await d1();
  const now = Date.now();
  const res = await client.batch([placeholderTopic(client, slug, now), ...reviews.map(r => client.prepare(
    `INSERT INTO specialReviews (topicSlug, reviewedAt, added, newlyDead, total, note) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(topicSlug, reviewedAt) DO UPDATE SET added = excluded.added, newlyDead = excluded.newlyDead, total = excluded.total, note = excluded.note
     WHERE specialReviews.added IS NOT excluded.added OR specialReviews.newlyDead IS NOT excluded.newlyDead
       OR specialReviews.total IS NOT excluded.total OR specialReviews.note IS NOT excluded.note`,
  ).bind(slug, r.reviewed_at, r.added ?? null, r.newly_dead ?? null, r.total ?? null, r.note ?? null))]);
  const upserted = res.slice(1).reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
  await touchSync(client, now);
  return { upserted, skipped: reviews.length - upserted };
}

export async function deleteEntry(slug: string, seq: number) {
  const client = await d1();
  const r = await client.prepare("DELETE FROM specialEntries WHERE topicSlug = ? AND seq = ?").bind(slug, seq).run();
  await touchSync(client, Date.now());
  return { deleted: r.meta?.changes ?? 0 };
}

async function touchSync(_client: D1Like, now: number) {
  await setSysConfig("special_last_sync_at", String(now));
}

// ─── Reads ───

export type SpecialEntry = {
  seq: number; title: string; platform: string; url: string | null; publishedAt: number | null; author: string | null;
  readCount: number | null; summary: string | null; linkStatus: "valid" | "dead"; complained: boolean; complaintCount: number;
  evidenced: boolean; screenshotUrl: string | null; note: string | null;
};

export type SpecialTopic = {
  slug: string; name: string; keywords: string | null; establishedAt: number | null; status: "active" | "archived" | "setting_up";
  sheetUrl: string | null; driveUrl: string | null; screenshotsUrl: string | null;
  recomplaintRounds: number; recomplaintPending: boolean; eventKeys: string[]; createdAt: number;
  counts: { total: number; valid: number; dead: number; evidenced: number; complained: number };
  peak7d: { day: string; count: number } | null;
};

type TopicRow = {
  slug: string; name: string; keywords: string | null; establishedAt: number | null; status: string; sheetUrl: string | null;
  driveUrl: string | null; screenshotsUrl: string | null; complainedTotal: number | null; recomplaintRounds: number | null;
  recomplaintPending: number | null; eventKeys: string | null; createdAt: number;
};

/** 近7日峰值: busiest Beijing publish day among the last 7 days (today included). */
export function peakDay(publishedAts: (number | null)[], now = Date.now()): { day: string; count: number } | null {
  const from = bjDayStart(now) - 6 * DAY;
  const byDay = new Map<string, number>();
  for (const t of publishedAts) if (t !== null && t >= from && t <= now + DAY) byDay.set(bjDay(t), (byDay.get(bjDay(t)) ?? 0) + 1);
  let best: { day: string; count: number } | null = null;
  for (const [day, n] of Array.from(byDay.entries())) if (!best || n > best.count || (n === best.count && day > best.day)) best = { day, count: n };
  return best;
}

/** Newest first: 立项 date, then first arrival. */
export function orderTopics<T extends { establishedAt: number | null; createdAt: number }>(topics: T[]): T[] {
  return [...topics].sort((a, b) => (b.establishedAt ?? b.createdAt) - (a.establishedAt ?? a.createdAt) || b.createdAt - a.createdAt);
}

export async function listSpecialTopics() {
  const client = await d1();
  const [topics, entries, sync] = await Promise.all([
    client.prepare(`SELECT slug, name, keywords, establishedAt, status, sheetUrl, driveUrl, screenshotsUrl, complainedTotal,
      recomplaintRounds, recomplaintPending, eventKeys, createdAt FROM specialTopics`).all<TopicRow>(),
    client.prepare(`SELECT topicSlug, publishedAt, linkStatus, evidenced, complained FROM specialEntries`)
      .all<{ topicSlug: string; publishedAt: number | null; linkStatus: string; evidenced: number; complained: number }>(),
    getSysConfig("special_last_sync_at"),
  ]);
  const bySlug = new Map<string, typeof entries.results>();
  for (const e of entries.results) bySlug.set(e.topicSlug, [...(bySlug.get(e.topicSlug) ?? []), e]);
  const list: SpecialTopic[] = topics.results.map(t => {
    const es = bySlug.get(t.slug) ?? [];
    const dead = es.filter(e => e.linkStatus === "dead").length;
    return {
      slug: t.slug, name: t.name, keywords: t.keywords, establishedAt: t.establishedAt, status: (t.status as SpecialTopic["status"]) || "active",
      sheetUrl: t.sheetUrl, driveUrl: t.driveUrl, screenshotsUrl: t.screenshotsUrl,
      recomplaintRounds: Number(t.recomplaintRounds ?? 0), recomplaintPending: !!t.recomplaintPending,
      eventKeys: t.eventKeys ? (JSON.parse(t.eventKeys) as string[]) : [], createdAt: Number(t.createdAt),
      counts: {
        total: es.length, valid: es.length - dead, dead,
        evidenced: es.filter(e => e.evidenced).length,
        // 已投诉为累计口径（含再投诉）；Muse 没给累计值时退回已投诉条目数。
        complained: t.complainedTotal ?? es.filter(e => e.complained).length,
      },
      peak7d: peakDay(es.map(e => (e.publishedAt === null ? null : Number(e.publishedAt)))),
    };
  });
  return { topics: orderTopics(list), lastSyncAt: sync ? Number(sync) || null : null };
}

export async function listSpecialEntries(slug: string): Promise<SpecialEntry[]> {
  const client = await d1();
  const rows = await client.prepare(`SELECT seq, title, platform, url, publishedAt, author, readCount, summary, linkStatus, complained,
      complaintCount, evidenced, screenshotUrl, note FROM specialEntries WHERE topicSlug = ? ORDER BY publishedAt DESC, seq DESC`)
    .bind(slug).all<Record<string, any>>();
  return rows.results.map(r => ({
    seq: Number(r.seq), title: r.title, platform: r.platform, url: r.url, publishedAt: r.publishedAt === null ? null : Number(r.publishedAt),
    author: r.author, readCount: r.readCount === null ? null : Number(r.readCount), summary: r.summary,
    linkStatus: r.linkStatus === "dead" ? "dead" : "valid", complained: !!r.complained, complaintCount: Number(r.complaintCount ?? 0),
    evidenced: !!r.evidenced, screenshotUrl: r.screenshotUrl, note: r.note,
  }));
}

// ─── 全局看板（TRONGEO 自有数据） ───
// 口径同舆情列表（按发布时间）：近7天/24h 新增 = 全部相关性；新发表 = 今日（北京时间）发布；
// 相关 = 今日 + 重点(高+中)；正面/负面 = 今日情感 4–5 / 1–2 分；中/高威胁 = 今日对应威胁。上期取最新一期早晚报。

export type SpecialDashboard = {
  verdict: { level: string; change: string } | null;
  kpis: { key: string; label: string; value: number; prev: number | null; badWhenUp: boolean }[];
  trend: { day: string; published: number; threat: number }[];
  negativeShare: number | null;
  events: { key: string; level: string; name: string; count: number; prevCount: number | null; trend: string }[];
  briefId: string | null;
};

export async function specialDashboard(now = Date.now()): Promise<SpecialDashboard> {
  const client = await d1();
  const today = bjDayStart(now);
  const trendFrom = today - 14 * DAY;
  const upper = now + DAY;
  const [counts, todayRow, trendRows, brief] = await Promise.all([
    client.prepare(`SELECT SUM(publishedAt >= ?) week, SUM(publishedAt >= ?) day FROM monitor_articles WHERE publishedAt >= ? AND publishedAt <= ?`)
      .bind(now - 7 * DAY, now - DAY, now - 7 * DAY, upper).first<{ week: number | null; day: number | null }>(),
    client.prepare(`SELECT COUNT(*) published, SUM(relevance IN ('high','medium')) relevant, SUM(sentimentScore >= 4) positive,
        SUM(sentimentScore IN (1, 2)) negative, SUM(threatLevel = 'medium') medium, SUM(threatLevel = 'high') high
      FROM monitor_articles WHERE publishedAt >= ? AND publishedAt <= ?`).bind(Math.max(today, now - DAY), upper)
      .first<Record<string, number | null>>(),
    client.prepare(`SELECT date(publishedAt / 1000, 'unixepoch', '+8 hours') d, COUNT(*) n, SUM(threatLevel IN ('medium','high')) t
      FROM monitor_articles WHERE publishedAt >= ? AND publishedAt <= ? GROUP BY d`).bind(trendFrom, upper)
      .all<{ d: string; n: number; t: number | null }>(),
    client.prepare(`SELECT id, json_extract(data, '$.verdict.level') level, json_extract(data, '$.verdict.change') change,
        json_extract(data, '$.kpis') kpis, json_extract(data, '$.events') events FROM dailyBriefs ORDER BY generatedAt DESC LIMIT 1`)
      .first<{ id: string; level: string | null; change: string | null; kpis: string | null; events: string | null }>(),
  ]);
  const n = (v: number | null | undefined) => Number(v ?? 0);
  const prev = brief?.kpis ? (JSON.parse(brief.kpis) as Record<string, number>) : null;
  const p = (k: string) => (prev && typeof prev[k] === "number" ? prev[k] : null);
  const byDay = new Map(trendRows.results.map(r => [r.d, r]));
  const trend = Array.from({ length: 15 }, (_, i) => {
    const day = bjDay(trendFrom + i * DAY);
    const r = byDay.get(day);
    return { day, published: n(r?.n), threat: n(r?.t) };
  });
  const published = n(todayRow?.published);
  const events = brief?.events ? (JSON.parse(brief.events) as Record<string, any>[]) : [];
  return {
    verdict: brief?.level ? { level: brief.level, change: brief.change || "" } : null,
    kpis: [
      { key: "week", label: "近7天新增", value: n(counts?.week), prev: null, badWhenUp: false },
      { key: "day", label: "24h新增", value: n(counts?.day), prev: null, badWhenUp: false },
      { key: "published", label: "新发表", value: published, prev: p("publishedPrev"), badWhenUp: true },
      { key: "relevant", label: "相关", value: n(todayRow?.relevant), prev: null, badWhenUp: false },
      { key: "positive", label: "正面", value: n(todayRow?.positive), prev: p("positivePrev"), badWhenUp: false },
      { key: "negative", label: "负面", value: n(todayRow?.negative), prev: p("negativePrev"), badWhenUp: true },
      { key: "medium", label: "中威胁", value: n(todayRow?.medium), prev: p("mediumPrev"), badWhenUp: true },
      { key: "high", label: "高威胁", value: n(todayRow?.high), prev: p("highPrev"), badWhenUp: true },
    ],
    trend,
    negativeShare: published ? Math.round((n(todayRow?.negative) / published) * 1000) / 10 : null,
    events: events.slice(0, 7).map(e => ({
      key: String(e.key ?? ""), level: String(e.level ?? ""), name: String(e.short || e.title || ""),
      count: n(e.count), prevCount: typeof e.prevCount === "number" ? e.prevCount : null, trend: String(e.trend ?? "flat"),
    })),
    briefId: brief?.id ?? null,
  };
}
