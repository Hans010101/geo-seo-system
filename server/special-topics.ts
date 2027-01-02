// 专项处置：台账由系统自己收录（server/special-auto.ts），截图与失效复查由本机 evidence.py 完成。
// 投诉由管理员在页面确认后交给本机提交（server/special-complaints.ts）。
// 2026-12-31 以前的条目由 Muse 推送而来，当时的投诉记录和 Google 链接作历史保留。
import { getDb, getSysConfig, setSysConfig } from "./db";
import { invokeOpenRouter } from "./openrouter-accounts";
import {
  ACCOUNTS_KEY, confirmComplaints, dismissComplaints, draftComplaints, fileComplaints, latestComplaints, MANUAL_PLATFORM, markFiled, parseReviews, reviewNewPosts, reviewPrompt,
  type ComplaintAccounts, type ComplaintItem, type ComplaintView, type Reviewer,
} from "./special-complaints";
import {
  establishTopic, matchesRule, parseRule, parseRuleText, previewRule, ruleText, runSpecialRound, setTopicStatus, updateTopicWords, type RuleArticle, type SpecialD1, postKey,
} from "./special-auto";

import { findXLinks, searchTopicsOnX } from "./special-intake";
import { markRush } from "./special-rush";
import { findNewEvents, NEW_EVENTS_KEY, parseNewEvents, type BriefEventRef } from "./special-events";

type D1Like = SpecialD1;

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

async function touchRound(now: number) {
  await setSysConfig("special_last_sync_at", String(now));
}

/** Queue entry point: one collection round over all open topics, then a first reading of the new posts. */
export async function runScheduledSpecialRound(now = Date.now()) {
  const client = await d1();
  const x = await searchTopicsOnX(client, now);
  const xLinks = await findXLinks(client, now).catch(error => String((error as Error).message).slice(0, 160));
  const result = await runSpecialRound(client, now);
  await touchRound(now);
  const complaints = await reviewNewPosts(client, await modelReviewer(), 96, now)
    .catch(error => ({ error: String((error as Error).message).slice(0, 200) }));
  const events = await refreshNewEvents(client, now).catch(error => ({ error: String((error as Error).message).slice(0, 200) }));
  return { ...result, x, xLinks, complaints, events };
}

/** 事件追踪 between two 早晚报: numbers of the known new events, and whatever turned up since. */
async function refreshNewEvents(client: D1Like, now: number) {
  const [stored, brief, model] = await Promise.all([
    getSysConfig(NEW_EVENTS_KEY),
    client.prepare("SELECT json_extract(data, '$.events') events FROM dailyBriefs ORDER BY generatedAt DESC LIMIT 1").first<{ events: string | null }>(),
    getSysConfig("special_event_model"),
  ]);
  const refs: BriefEventRef[] = ((brief?.events ? JSON.parse(brief.events) : []) as Record<string, any>[])
    .map(e => ({ key: String(e.key ?? ""), name: String(e.title || e.short || ""), ids: Array.isArray(e.ids) ? e.ids.map(Number) : [] }));
  const next = await findNewEvents(client, parseNewEvents(stored), refs, async prompt => modelText(await invokeOpenRouter({
    model: model?.trim() || COMPLAINT_MODEL, maxTokens: 3000, timeoutMs: 80_000,
    messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }],
  }, "专项新事件")), now);
  await setSysConfig(NEW_EVENTS_KEY, JSON.stringify(next));
  return next.events.length;
}

type ModelResult = Awaited<ReturnType<typeof invokeOpenRouter>>;
function modelText(result: ModelResult): string {
  const content = result.choices?.[0]?.message?.content;
  return typeof content === "string" ? content : Array.isArray(content) ? content.map(c => ("text" in c ? c.text : "")).join("") : "";
}

const COMPLAINT_MODEL = "anthropic/claude-sonnet-5.5";
async function modelReviewer(): Promise<Reviewer> {
  const model = (await getSysConfig("special_complaint_model"))?.trim() || COMPLAINT_MODEL;
  return async posts => {
    const prompt = reviewPrompt(posts);
    const result = await invokeOpenRouter({
      model, maxTokens: 4000, timeoutMs: 80_000,
      messages: [{ role: "system", content: prompt.system }, { role: "user", content: prompt.user }],
    }, "专项投诉核对");
    return parseReviews(modelText(result), posts);
  };
}

export const specialAdmin = {
  /** With a slug, the topic's own sentiment limit applies to the count as well. */
  preview: async (words: string, slug?: string) => {
    const client = await d1();
    const row = slug ? await client.prepare("SELECT rule FROM specialTopics WHERE slug = ?").bind(slug).first<{ rule: string | null }>() : null;
    return previewRule(client, { ...(parseRule(row?.rule ?? null) ?? {}), all: parseRuleText(words) });
  },
  // What an admin does by hand starts at once; everything else follows the schedule.
  establish: async (input: { name: string; words: string; eventKey?: string | null }) => {
    const client = await d1();
    const result = await establishTopic(client, { name: input.name, rule: { all: parseRuleText(input.words) }, eventKey: input.eventKey });
    if (result.created) await markRush(client, result.slug);
    return result;
  },
  setStatus: async (slug: string, status: "active" | "archived") => {
    const client = await d1();
    const result = await setTopicStatus(client, slug, status);
    if (result.changed && status === "active") await markRush(client, slug);
    return result;
  },
  updateWords: async (slug: string, words: string) => {
    const client = await d1();
    const result = await updateTopicWords(client, slug, parseRuleText(words));
    if (result.changed) await markRush(client, slug);
    return result;
  },
  draftComplaints: async (slug: string, seqs: number[]) => draftComplaints(await d1(), slug, seqs, await modelReviewer()),
  fileComplaints: async (slug: string, by: string, seqs?: number[]) => fileComplaints(await d1(), slug, by, await modelReviewer(), seqs),
  confirmComplaints: async (slug: string, items: ComplaintItem[], by: string) => confirmComplaints(await d1(), slug, items, by),
  dismissComplaints: async (slug: string, seqs: number[]) => dismissComplaints(await d1(), slug, seqs),
  markFiled: async (slug: string, seq: number, by: string) => markFiled(await d1(), slug, seq, by),
};

// ─── Reads ───

export type SpecialEntry = {
  seq: number; title: string; platform: string; url: string | null; publishedAt: number | null; author: string | null;
  readCount: number | null; summary: string | null; linkStatus: "valid" | "dead"; complained: boolean; complaintCount: number;
  evidenced: boolean; screenshotUrl: string | null; note: string | null; complaint: ComplaintView | null;
};

export type SpecialTopic = {
  slug: string; name: string; keywords: string | null; establishedAt: number | null; status: "active" | "archived" | "setting_up";
  sheetUrl: string | null; driveUrl: string | null; screenshotsUrl: string | null;
  words: string; eventKeys: string[]; createdAt: number;
  counts: { total: number; valid: number; dead: number; evidenced: number; complained: number; toConfirm: number; byHand: number; queued: number };
  peak7d: { day: string; count: number } | null;
};

type TopicRow = {
  slug: string; name: string; keywords: string | null; establishedAt: number | null; status: string; sheetUrl: string | null;
  driveUrl: string | null; screenshotsUrl: string | null; complainedTotal: number | null; rule: string | null;
  eventKeys: string | null; createdAt: number;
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
  const [topics, entries, sync, complaints, accounts] = await Promise.all([
    client.prepare(`SELECT slug, name, keywords, establishedAt, status, sheetUrl, driveUrl, screenshotsUrl, complainedTotal,
      rule, eventKeys, createdAt FROM specialTopics`).all<TopicRow>(),
    client.prepare(`SELECT topicSlug, platform, url, publishedAt, linkStatus, evidenced, complained FROM specialEntries`)
      .all<{ topicSlug: string; platform: string; url: string | null; publishedAt: number | null; linkStatus: string; evidenced: number; complained: number }>(),
    getSysConfig("special_last_sync_at"),
    latestComplaints(client),
    getSysConfig(ACCOUNTS_KEY),
  ]);
  const bySlug = new Map<string, typeof entries.results>();
  for (const e of entries.results) bySlug.set(e.topicSlug, [...(bySlug.get(e.topicSlug) ?? []), e]);
  const list: SpecialTopic[] = topics.results.map(t => {
    const es = bySlug.get(t.slug) ?? [];
    const dead = es.filter(e => e.linkStatus === "dead").length;
    const suggested = es.filter(e => e.linkStatus !== "dead" && complaints.get(postKey(e.url) ?? "")?.state === "suggested");
    return {
      slug: t.slug, name: t.name, keywords: t.keywords, establishedAt: t.establishedAt, status: (t.status as SpecialTopic["status"]) || "active",
      sheetUrl: t.sheetUrl, driveUrl: t.driveUrl, screenshotsUrl: t.screenshotsUrl,
      words: (rule => (rule ? ruleText(rule) : ""))(parseRule(t.rule)),
      eventKeys: t.eventKeys ? (JSON.parse(t.eventKeys) as string[]) : [], createdAt: Number(t.createdAt),
      counts: {
        total: es.length, valid: es.length - dead, dead,
        evidenced: es.filter(e => e.evidenced).length,
        // 已投诉为累计口径（含再投诉）；没有累计值时退回已投诉条目数。
        complained: t.complainedTotal ?? es.filter(e => e.complained).length,
        toConfirm: suggested.filter(e => e.platform !== MANUAL_PLATFORM).length,
        byHand: suggested.filter(e => e.platform === MANUAL_PLATFORM).length,
        queued: es.filter(e => ["queued", "running"].includes(complaints.get(postKey(e.url) ?? "")?.state ?? "")).length,
      },
      peak7d: peakDay(es.map(e => (e.publishedAt === null ? null : Number(e.publishedAt)))),
    };
  });
  return { topics: orderTopics(list), lastSyncAt: sync ? Number(sync) || null : null, accounts: (accounts ? JSON.parse(accounts) : {}) as ComplaintAccounts };
}

export type SpecialReview = { at: number; added: number; dead: number; total: number };
/** 每日复查记录，最近的在前。 */
export async function listSpecialReviews(slug: string): Promise<SpecialReview[]> {
  const rows = await (await d1()).prepare("SELECT reviewedAt, added, newlyDead, total FROM specialReviews WHERE topicSlug = ? ORDER BY reviewedAt DESC LIMIT 30")
    .bind(slug).all<Record<string, number | null>>();
  return rows.results.map(r => ({ at: Number(r.reviewedAt), added: Number(r.added ?? 0), dead: Number(r.newlyDead ?? 0), total: Number(r.total ?? 0) }));
}

export async function listSpecialEntries(slug: string): Promise<SpecialEntry[]> {
  const client = await d1();
  const [rows, complaints] = await Promise.all([
    client.prepare(`SELECT seq, title, platform, url, publishedAt, author, readCount, summary, linkStatus, complained,
      complaintCount, evidenced, screenshotUrl, note FROM specialEntries WHERE topicSlug = ? ORDER BY publishedAt DESC, seq DESC`)
      .bind(slug).all<Record<string, any>>(),
    latestComplaints(client),
  ]);
  return rows.results.map(r => ({
    seq: Number(r.seq), title: r.title, platform: r.platform, url: r.url, publishedAt: r.publishedAt === null ? null : Number(r.publishedAt),
    author: r.author, readCount: r.readCount === null ? null : Number(r.readCount), summary: r.summary,
    linkStatus: r.linkStatus === "dead" ? "dead" : "valid", complained: !!r.complained, complaintCount: Number(r.complaintCount ?? 0),
    evidenced: !!r.evidenced, screenshotUrl: r.screenshotUrl, note: r.note,
    complaint: complaints.get(postKey(r.url) ?? "") ?? null,
  }));
}

// ─── 全局看板（TRONGEO 自有数据） ───
// 口径同舆情列表（按发布时间）：近7天/24h 新增 = 全部相关性；新发表 = 今日（北京时间）发布；
// 相关 = 今日 + 重点(高+中)；正面/负面 = 今日情感 4–5 / 1–2 分；中/高威胁 = 今日对应威胁。上期取最新一期早晚报。

type EventCard = SpecialDashboard["events"][number];
/** days: posts of the last three days, newest first; on: the event has a running topic. */
export type BoardEvent = EventCard & { days?: number[]; on?: boolean };
type RunningTopic = { name: string; eventKeys: string | null; n: number | null; prev: number | null; older: number | null };

const topicKeys = (t: RunningTopic): string[] => (t.eventKeys ? JSON.parse(t.eventKeys) : []);

/** An event that was taken up competes for a place also when the briefs stop mentioning it. */
export function withRunningTopics(cards: BoardEvent[], topics: RunningTopic[]): BoardEvent[] {
  const shown = new Set(cards.map(c => c.key));
  const running = new Set(topics.flatMap(topicKeys));
  return [...cards.map(c => ({ ...c, on: running.has(c.key) })), ...topics.flatMap(t => {
    const keys = topicKeys(t);
    if (!keys.length || keys.some(k => shown.has(k))) return [];
    const count = Number(t.n ?? 0), prevCount = Number(t.prev ?? 0);
    return [{ key: keys[0], level: "", name: t.name, count, prevCount, trend: count > prevCount ? "up" : count < prevCount ? "down" : "flat", words: "",
      days: [count, prevCount, Number(t.older ?? 0)], on: true }];
  })];
}

const BOARD_MAX = 6;
const BOARD_MIN = 3;

/** 事件追踪 shows the 6 that matter most. Ended events go; so do those falling two days in a row, unless P1 or needed to fill 3 places. Topics keep being monitored either way. */
export function pickBoardEvents(cards: BoardEvent[]): EventCard[] {
  const rank = (a: BoardEvent, b: BoardEvent) =>
    (a.level || "P3").localeCompare(b.level || "P3") || Number(!!b.on) - Number(!!a.on) || b.count - a.count;
  const live = cards.filter(c => c.count > 0 && c.trend !== "closed").sort(rank);
  const falling = (c: BoardEvent) => {
    const [today, yesterday, before] = c.days ?? [];
    return c.level !== "P1" && c.count <= (c.prevCount ?? 0) && before !== undefined && today < yesterday && yesterday < before;
  };
  const steady = live.filter(c => !falling(c));
  const chosen = [...steady, ...live.filter(falling).slice(0, Math.max(0, BOARD_MIN - steady.length))].slice(0, BOARD_MAX);
  return chosen.map(({ days: _days, on: _on, ...card }) => card);
}

/** Two briefs make a day; without six of them there is no two-day comparison. */
export function briefDays(briefs: { key?: string; count?: number }[][], key: string): number[] | undefined {
  if (briefs.length < 6) return undefined;
  const count = (i: number) => Number(briefs[i].find(e => e.key === key)?.count ?? 0);
  return [0, 2, 4].map(i => count(i) + count(i + 1));
}

export type SpecialDashboard = {
  verdict: { level: string; change: string } | null;
  kpis: { key: string; label: string; value: number; prev: number | null; badWhenUp: boolean }[];
  trend: { day: string; published: number; threat: number }[];
  negativeShare: number | null;
  events: { key: string; level: string; name: string; count: number; prevCount: number | null; trend: string; words: string }[];
  briefId: string | null;
};

export async function specialDashboard(now = Date.now()): Promise<SpecialDashboard> {
  const client = await d1();
  const today = bjDayStart(now);
  const trendFrom = today - 14 * DAY;
  const upper = now + DAY;
  const [counts, todayRow, trendRows, briefs, fresh, running] = await Promise.all([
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
        json_extract(data, '$.kpis') kpis, json_extract(data, '$.events') events FROM dailyBriefs ORDER BY generatedAt DESC LIMIT 6`)
      .all<{ id: string; level: string | null; change: string | null; kpis: string | null; events: string | null }>(),
    getSysConfig(NEW_EVENTS_KEY).then(parseNewEvents),
    client.prepare(`SELECT t.name, t.eventKeys, SUM(e.publishedAt > ?1) n, SUM(e.publishedAt > ?2 AND e.publishedAt <= ?1) prev,
        SUM(e.publishedAt > ?3 AND e.publishedAt <= ?2) older FROM specialTopics t
      LEFT JOIN specialEntries e ON e.topicSlug = t.slug WHERE t.status = 'active' GROUP BY t.slug ORDER BY COALESCE(t.establishedAt, t.createdAt) DESC`)
      .bind(now - DAY, now - 2 * DAY, now - 3 * DAY).all<RunningTopic>(),
  ]);
  // The new events carry two days; the third is only needed to see whether a falling one keeps falling.
  const older = fresh.events.some(e => e.count < e.prevCount)
    ? (await client.prepare(`SELECT title, substr(contentMd, 1, 300) content, relevance, sentimentScore sentiment FROM monitor_articles
        WHERE publishedAt > ? AND publishedAt <= ? AND relevance IN ('high', 'medium', 'low')`).bind(now - 3 * DAY, now - 2 * DAY).all<RuleArticle>()).results
    : null;
  const brief = briefs.results[0] ?? null;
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
  const history = briefs.results.map(b => (b.events ? (JSON.parse(b.events) as Record<string, any>[]) : []));
  const events = history[0] ?? [];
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
    events: pickBoardEvents(withRunningTopics([
      ...events.map(e => ({
        key: String(e.key ?? ""), level: String(e.level ?? ""), name: String(e.short || e.title || ""),
        count: n(e.count), prevCount: typeof e.prevCount === "number" ? e.prevCount : null, trend: String(e.trend ?? "flat"),
        words: ruleText({ all: fresh.words[String(e.key ?? "")] ?? [] }), days: e.key ? briefDays(history, String(e.key)) : undefined,
      })),
      ...fresh.events.map(e => ({
        key: e.key, level: e.level, name: e.name, count: e.count, prevCount: e.prevCount,
        trend: e.count > e.prevCount ? "up" : e.count < e.prevCount ? "down" : "flat", words: ruleText({ all: e.all }),
        days: older ? [e.count, e.prevCount, older.filter(a => matchesRule({ all: e.all }, a)).length] : undefined,
      })),
    ], running.results)),
    briefId: brief?.id ?? null,
  };
}
