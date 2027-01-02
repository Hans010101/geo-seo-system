import { createHash, timingSafeEqual } from "node:crypto";
import { withCloudflareEnv } from "../server/_core/cloudflare-env";
import { withHyperdriveDatabase } from "../server/db";
import { runMonitorCycle } from "../server/monitor/pipeline";
import { normalizeUrl, sha256 } from "../server/monitor/util";
import type { DiscoveredPost } from "../server/monitor/sources/types";
import { sanitizeMetrics } from "../server/monitor/signals";
import type { WorkersAiBinding } from "../server/_core/cloudflare-env";
import { parseMarketRows } from "../server/market-calc";
import { storeMarketRows, type D1Like } from "../server/market";
import { parseIndustryBatch } from "../server/industry-calc";
import { parseIndustryMetrics, parseIndustrySnapshot } from "../server/industry-metrics";
import { storeIndustryItems, type D1Like as IndustryD1 } from "../server/industry";
import { listMissingShots, listSpecialTasks, parseSpecialResult, saveSpecialResult, SHOT_NAME, shotFile, type SpecialD1 } from "../server/special-auto";
import { ledgerEntries, ledgerTopics, parseDriveLinks, saveDriveLinks } from "../server/special-ledger";
import { ACCOUNTS_KEY, claimComplaints, complaintQueue, parseAccounts, parseComplaintResult, saveComplaintResult, savePostText } from "../server/special-complaints";
import { rushWork, startMessages } from "../server/special-rush";
import { fileTopicPosts, intakePost, listTopicQueries, listTopicRules, namesSubject, type IntakePost } from "../server/special-intake";
import { withD1Retry } from "./d1-retry";

type IngestEnv = Omit<AgentReachEnv, "AI"> & {
  INGEST_TOKEN: string; AI: WorkersAiBinding;
  /** Producer on the cron worker's queue: new 行业动态 items trigger a triage right away. */
  MONITOR_QUEUE?: { send(body: unknown, options?: { delaySeconds?: number }): Promise<void> };
  /** 专项处置取证截图。 */
  EVIDENCE?: { get(key: string): Promise<{ body: ReadableStream } | null>; put(key: string, value: ReadableStream | null, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown> };
};

const MAX_BODY_BYTES = 48_000;
const MAX_SHOT_BYTES = 4_000_000;
/** External-GEO batches carry full AI answers (≈1.5 KB each, up to 100 per request). */
const MAX_BATCH_BYTES = 1_000_000;
export const DAILY_CAP = 20;
/** A claim still "processing" after this long belongs to a request that died; it may be claimed again. */
export const STALE_CLAIM_MS = 10 * 60_000;
/** Tries per post (first one included), so a post that always fails can't spend AI tokens forever. */
export const MAX_ATTEMPTS = 3;
/** Per-platform daily caps; the Mac browser collector feeds these platforms at higher volume. */
export const PLATFORM_DAILY_CAPS: Record<string, number> = { weibo: 300, tieba: 40, bilibili: 80, xiaohongshu: 80, percent: 800 };
const CHANNELS = new Set(["web", "reddit", "youtube", "xiaohongshu", "weibo", "tieba", "bilibili", "percent"]);
/** 百分点 Mediaforce sensitive posts keep their original platform for display and stats. */
const PERCENT_PLATFORMS = new Set(["douyin", "kuaishou", "zhihu", "xiaohongshu", "weibo", "wechat", "bilibili", "tieba", "web"]);
/** Platforms only the Mac's logged-in browser collector sends (never Agent-Reach public routes). */
const LOCAL_ONLY = new Set(["weibo", "tieba", "bilibili"]);
/** Platforms the Mac collector reports heartbeats for (Xiaohongshu is shared with Agent-Reach). */
const LOCAL_BROWSER = new Set([...LOCAL_ONLY, "xiaohongshu"]);
/** Heartbeat names: local platforms plus the two vendor systems read through the Mac browser. */
const REPORT_SOURCES = new Set([...LOCAL_BROWSER, "percent", "genoptima", "market", "industry", "special"]);
export const LOCAL_HEALTH_KEY = "cf_local_source_health";

export function dailyCap(platform: string): number {
  return PLATFORM_DAILY_CAPS[platform] ?? DAILY_CAP;
}

/** Receipt/cap bucket: 百分点 posts share one cap whatever their original platform. */
export function capKey(post: DiscoveredPost): string {
  return post.sourceName === "percent" ? "percent" : post.sourcePlatform;
}

export function authorized(header: string | null, token: string | undefined): boolean {
  if (!token || token.length < 32 || !header?.startsWith("Bearer ")) return false;
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(header.slice(7)), hash(token));
}

export function parsePost(value: unknown, now = Date.now()): DiscoveredPost {
  if (!value || typeof value !== "object") throw new Error("Expected one post");
  const p = value as Record<string, unknown>;
  if (typeof p.channel !== "string" || !CHANNELS.has(p.channel)) throw new Error("Unsupported channel");
  if (typeof p.url !== "string" || p.url.length > 768) throw new Error("Invalid URL");
  const url = new URL(p.url);
  if (url.protocol !== "https:" || url.username || url.password || url.port) throw new Error("HTTPS public URL required");
  const host = url.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) || !/[a-z]{2,}$/.test(host) ||
      /(?:^|\.)(localhost|local|internal|test|example|invalid)$/.test(host)) throw new Error("Public host required");
  const belongs = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  if (p.channel === "percent") return parsePercentPost(p, url, now);
  const platform = belongs("reddit.com") ? "reddit"
    : belongs("youtube.com") || host === "youtu.be" ? "youtube"
    : belongs("xiaohongshu.com") || host === "xhslink.com" ? "xiaohongshu"
    : belongs("weibo.com") || belongs("weibo.cn") ? "weibo"
    : host === "tieba.baidu.com" ? "tieba"
    : belongs("bilibili.com") ? "bilibili" : "web";
  if (platform !== p.channel) throw new Error("Channel/host mismatch");
  if (platform === "reddit" && !/^\/r\/[^/]+\/comments\/[a-z0-9]+\//i.test(url.pathname)) throw new Error("Reddit post permalink required");
  if (platform === "xiaohongshu" && host !== "xhslink.com" && !/^\/(?:explore|discovery\/item)\/[a-z0-9]+/i.test(url.pathname)) throw new Error("Xiaohongshu note permalink required");
  if (platform === "youtube" && !(
    (url.pathname === "/watch" && /^[\w-]{11}$/.test(url.searchParams.get("v") || "")) ||
    /^\/(?:shorts|live)\/[\w-]{11}\/?$/.test(url.pathname) ||
    (host === "youtu.be" && /^\/[\w-]{11}\/?$/.test(url.pathname))
  )) throw new Error("YouTube video permalink required");
  if (platform === "weibo" && !(
    (host === "m.weibo.cn" && /^\/(?:detail|status)\/[A-Za-z0-9]+\/?$/.test(url.pathname)) ||
    (host === "weibo.com" && /^\/\d+\/[A-Za-z0-9]+\/?$/.test(url.pathname))
  )) throw new Error("Weibo post permalink required");
  if (platform === "tieba" && !/^\/p\/\d+\/?$/.test(url.pathname)) throw new Error("Tieba thread permalink required");
  if (platform === "bilibili" && !(host === "www.bilibili.com" && /^\/video\/BV[0-9A-Za-z]{10}\/?$/.test(url.pathname))) throw new Error("Bilibili video permalink required");
  const local = LOCAL_ONLY.has(platform) || (LOCAL_BROWSER.has(platform) && p.collector === "local_browser");
  // Local posts (Weibo, Tieba threads, video titles, note titles) are often short; others keep 40.
  const minText = local ? 8 : 40;
  const body = checkPostBody(p, minText, now);
  const metrics = sanitizeMetrics(p.metrics);
  return {
    url: normalizeUrl(url.href), title: body.title, contentSnippet: body.text,
    publishedAt: body.publishedAt, sourcePlatform: platform,
    sourceName: local ? "local_browser" : "agent_reach",
    fetchEngineHint: local ? "local_browser" : "agent_reach_public", fetchCostUsdHint: 0,
    ...(metrics ? { metrics, author: metrics.authorName ?? null } : {}),
  };
}

function checkPostBody(p: Record<string, unknown>, minText: number, now: number): { title: string; text: string; publishedAt: number } {
  if (typeof p.title !== "string" || !p.title.trim() || p.title.length > 512) throw new Error("Invalid title");
  if (typeof p.text !== "string" || p.text.trim().length < minText || p.text.length > 12_000) throw new Error("Invalid text");
  if (typeof p.publishedAt !== "number" || !Number.isFinite(p.publishedAt) ||
      p.publishedAt > now + 60 * 60_000 || p.publishedAt < now - 48 * 60 * 60_000) throw new Error("Verified publication within 48 hours required");
  if (p.access !== "public" || p.completenessVerified !== false) throw new Error("Public partial provenance required");
  return { title: p.title.trim(), text: p.text.trim(), publishedAt: p.publishedAt };
}

/** Posts from a topic search (微博, 贴吧, B站, 小红书) or picked out of 百分点 with a topic's words. Same checks as /ingest, but older posts count too: a topic looks back 7 days. */
export function parseTopicPosts(value: unknown, now = Date.now()): IntakePost[] {
  const posts = (value as { posts?: unknown } | null)?.posts;
  if (!Array.isArray(posts) || posts.length === 0 || posts.length > 50) throw new Error("Expected 1-50 posts");
  return posts.flatMap(raw => {
    // One malformed post must not hold back the others of its search.
    try {
      const post = parsePost(raw, Math.min(now, Number((raw as { publishedAt?: unknown } | null)?.publishedAt) || now));
      return LOCAL_BROWSER.has(post.sourcePlatform) || post.sourceName === "percent" ? [intakePost(post, post.title, post.contentSnippet ?? "", Number(post.publishedAt))] : [];
    } catch { return []; }
  });
}

/** A 百分点 Mediaforce item: any public article URL, labelled with the platform 百分点 reported. */
function parsePercentPost(p: Record<string, unknown>, url: URL, now: number): DiscoveredPost {
  const body = checkPostBody(p, 8, now);
  const platform = typeof p.platform === "string" && PERCENT_PLATFORMS.has(p.platform) ? p.platform : "web";
  const metrics = sanitizeMetrics(p.metrics);
  return {
    url: normalizeUrl(url.href), title: body.title, contentSnippet: body.text,
    publishedAt: body.publishedAt, sourcePlatform: platform,
    sourceName: "percent", fetchEngineHint: "percent", fetchCostUsdHint: 0,
    ...(metrics ? { metrics, author: metrics.authorName ?? null } : {}),
  };
}

export type ExternalGeoRecord = {
  id: string; platform: string; question: string; answer: string; sentiment: string | null;
  brandMentioned: number | null; brandRank: number | null; intentType: number | null;
  references: string[]; referenceCount: number; competitors: string[]; queryTime: number;
};

const GEO_PLATFORMS = new Set(["wenxin", "kimi", "yuanbao", "doubao", "deepseek", "qianwen"]);
const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const names = (v: unknown, max: number) =>
  (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, max).map(x => x.slice(0, 120));

/** One 智推时代 GenOptima AI-answer batch: { source: "genoptima", records: [...] }. */
export function parseExternalGeo(value: unknown, now = Date.now()): ExternalGeoRecord[] {
  const body = value as { source?: unknown; records?: unknown } | null;
  if (body?.source !== "genoptima" || !Array.isArray(body.records) || body.records.length === 0 || body.records.length > 100) {
    throw new Error("Expected 1-100 genoptima records");
  }
  return body.records.map((raw) => {
    const r = (raw || {}) as Record<string, unknown>;
    if (typeof r.id !== "string" || !/^[\w-]{8,64}$/.test(r.id)) throw new Error("Invalid record id");
    if (typeof r.platform !== "string" || !GEO_PLATFORMS.has(r.platform)) throw new Error("Unsupported AI platform");
    if (typeof r.question !== "string" || !r.question.trim()) throw new Error("Invalid question");
    if (typeof r.queryTime !== "number" || !Number.isFinite(r.queryTime) || r.queryTime > now + 3600_000 ||
        r.queryTime < now - 60 * 86400_000) throw new Error("Invalid queryTime");
    const sentiment = r.sentiment === "positive" || r.sentiment === "negative" || r.sentiment === "neutral" ? r.sentiment : null;
    const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null);
    const mentioned = typeof r.brandMentioned === "boolean" ? Number(r.brandMentioned) : null;
    return {
      id: r.id, platform: r.platform, question: r.question.trim().slice(0, 500), answer: text(r.answer, 20_000),
      sentiment, brandMentioned: mentioned, brandRank: int(r.brandRank), intentType: int(r.intentType),
      references: names(r.references, 50), referenceCount: Math.max(0, int(r.referenceCount) ?? 0),
      competitors: names(r.competitors, 20), queryTime: r.queryTime,
    };
  });
}

/** A vendor's daily summary snapshot, e.g. 百分点 totals and sensitive counts per platform. */
export function parseExternalStats(value: unknown): { source: string; day: string; stats: string } {
  const body = value as { source?: unknown; day?: unknown; stats?: unknown } | null;
  if (body?.source !== "percent") throw new Error("Unsupported source");
  if (typeof body.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.day)) throw new Error("Invalid day");
  if (!body.stats || typeof body.stats !== "object" || Array.isArray(body.stats)) throw new Error("Invalid stats");
  const stats = JSON.stringify(body.stats);
  if (stats.length > 8000) throw new Error("Stats too large");
  return { source: body.source, day: body.day, stats };
}

export type LocalHealthEntry = { lastRunAt: number; lastDiscoveredAt?: number; lastError?: string };

export function parseReport(value: unknown): Record<string, { discovered: number; error?: string }> {
  const platforms = (value as { platforms?: unknown } | null)?.platforms;
  if (!platforms || typeof platforms !== "object") throw new Error("Expected platforms");
  const out: Record<string, { discovered: number; error?: string }> = {};
  for (const [name, raw] of Object.entries(platforms as Record<string, unknown>)) {
    if (!REPORT_SOURCES.has(name) || !raw || typeof raw !== "object") throw new Error("Unsupported platform");
    const r = raw as { discovered?: unknown; error?: unknown };
    if (typeof r.discovered !== "number" || !Number.isFinite(r.discovered) || r.discovered < 0) throw new Error("Invalid discovered");
    out[name] = { discovered: Math.floor(r.discovered), ...(typeof r.error === "string" && r.error ? { error: r.error.slice(0, 300) } : {}) };
  }
  return out;
}

export function mergeLocalHealth(
  raw: string | null,
  report: Record<string, { discovered: number; error?: string }>,
  now: number,
): Record<string, LocalHealthEntry> {
  let health: Record<string, LocalHealthEntry> = {};
  try { health = raw ? JSON.parse(raw) : {}; } catch { health = {}; }
  for (const [name, item] of Object.entries(report)) {
    const entry: LocalHealthEntry = { ...(health[name] || {}), lastRunAt: now };
    if (item.discovered > 0) { entry.lastDiscoveredAt = now; delete entry.lastError; }
    if (item.error) entry.lastError = item.error;
    health[name] = entry;
  }
  return health;
}

async function readJson(request: Request, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  if (!request.body) throw new Error("Missing body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("Body too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder().decode(bytes));
}

type Receipt = { status: string; result: string | null; createdAt: number };

function receiptAttempts(result: string | null): number {
  try { return Number(JSON.parse(result ?? "{}")?.attempts) || 1; } catch { return 1; }
}

export default {
  async fetch(request: Request, bindings: IngestEnv): Promise<Response> {
    const env: IngestEnv = { ...bindings, HYPERDRIVE: withD1Retry(bindings.HYPERDRIVE) };
    const path = new URL(request.url).pathname;
    if (path === "/health" && request.method === "GET") return Response.json({ service: "agent-reach-pilot", expires: env.PILOT_END });
    if (!authorized(request.headers.get("authorization"), env.INGEST_TOKEN)) return Response.json({ error: "Unauthorized" }, { status: 401 });
    if (path === "/status" && request.method === "GET") {
      const rows = await env.HYPERDRIVE.prepare("SELECT day, platform, status, COUNT(*) AS count FROM agentReachReceipts GROUP BY day, platform, status ORDER BY day DESC").all();
      return Response.json({ expires: env.PILOT_END, dailyCap: DAILY_CAP, platformDailyCaps: PLATFORM_DAILY_CAPS, receipts: rows.results });
    }
    if (path === "/report" && request.method === "POST") {
      // Per-run collector heartbeat: the cron worker turns stale entries into outage alerts.
      let report: Record<string, { discovered: number; error?: string }>;
      try { report = parseReport(await readJson(request)); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      const row = await env.HYPERDRIVE.prepare("SELECT configValue FROM sysConfigs WHERE configKey = ?").bind(LOCAL_HEALTH_KEY).first<{ configValue: string }>();
      const health = mergeLocalHealth(row?.configValue ?? null, report, Date.now());
      await env.HYPERDRIVE.prepare(`INSERT INTO sysConfigs (configKey, configValue, updatedAt) VALUES (?, ?, ?)
        ON CONFLICT(configKey) DO UPDATE SET configValue = excluded.configValue, updatedAt = excluded.updatedAt`)
        .bind(LOCAL_HEALTH_KEY, JSON.stringify(health), Math.floor(Date.now() / 1000)).run();
      return Response.json({ ok: true, health });
    }
    if (path === "/special/tasks" && request.method === "GET") {
      const limit = Math.min(250, Math.max(1, Number(new URL(request.url).searchParams.get("limit")) || 40));
      return Response.json({ tasks: await listSpecialTasks(env.HYPERDRIVE as unknown as SpecialD1, limit) });
    }
    if (path === "/special/missing" && request.method === "GET") {
      return Response.json({ posts: await listMissingShots(env.HYPERDRIVE as unknown as SpecialD1) });
    }
    if (path === "/special/rush" && (request.method === "GET" || request.method === "POST")) {
      // A topic opened by hand: the Mac looks every minute, takes the work with a POST, and says when its pictures are in.
      const client = env.HYPERDRIVE as unknown as SpecialD1;
      if (request.method === "GET") {
        const work = await rushWork(client, false);
        return Response.json({ start: work.start, tasks: work.tasks.length });
      }
      const body = (await readJson(request, 1_000).catch(() => ({}))) as { done?: unknown };
      const work = body.done === true ? null : await rushWork(client, true);
      const messages = work ? (work.start ? startMessages() : []) : [{ body: { kind: "special_collect", scheduledTime: Date.now() } }];
      for (const m of messages) {
        try { await env.MONITOR_QUEUE?.send(m.body, "delaySeconds" in m ? { delaySeconds: m.delaySeconds } : undefined); }
        catch (e) { console.log(JSON.stringify({ event: "special.rush_trigger_failed", error: String((e as Error).message).slice(0, 120) })); }
      }
      return Response.json(work ?? { ok: true });
    }
    if (path === "/special/queries" && request.method === "GET") {
      const client = env.HYPERDRIVE as unknown as SpecialD1;
      return Response.json({ queries: await listTopicQueries(client), rules: await listTopicRules(client) });
    }
    if (path === "/special/posts" && request.method === "POST") {
      // Found by searching a topic's own words: goes straight into the topics whose words it contains.
      let posts;
      try { posts = parseTopicPosts(await readJson(request, 200_000)); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      return Response.json({ added: await fileTopicPosts(env.HYPERDRIVE as unknown as SpecialD1, posts.filter(namesSubject)) });
    }
    if (path === "/special/ledger" && request.method === "GET") {
      // The Mac copies the ledger and its screenshots to Google Drive.
      const slug = new URL(request.url).searchParams.get("slug");
      const client = env.HYPERDRIVE as unknown as SpecialD1;
      return Response.json(slug ? { entries: await ledgerEntries(client, slug) } : { topics: await ledgerTopics(client) });
    }
    if (path === "/special/drive" && request.method === "POST") {
      let links;
      try { links = parseDriveLinks(await readJson(request, 4_000)); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      return Response.json(await saveDriveLinks(env.HYPERDRIVE as unknown as SpecialD1, links));
    }
    if (path.startsWith("/special/shot/") && request.method === "GET") {
      const file = path.slice("/special/shot/".length);
      const object = SHOT_NAME.test(file) ? await env.EVIDENCE?.get(`special/${file}`) : null;
      if (!object) return Response.json({ error: "Not found" }, { status: 404 });
      return new Response(object.body, { headers: { "content-type": "image/jpeg" } });
    }
    if (path === "/special/text" && request.method === "POST") {
      try { return Response.json(await savePostText(env.HYPERDRIVE as unknown as SpecialD1, await readJson(request, 20_000))); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
    }
    if (path === "/special/complaints" && request.method === "GET") {
      return Response.json(await complaintQueue(env.HYPERDRIVE as unknown as SpecialD1));
    }
    if (path === "/special/complaints" && request.method === "POST") {
      // The Mac reports which complaint accounts are signed in and takes queued complaints for those only.
      let body: { accounts?: unknown; limit?: unknown; manualOnly?: unknown };
      try { body = (await readJson(request, 4_000)) as typeof body; }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      const now = Date.now();
      const accounts = parseAccounts(body.accounts, now);
      await env.HYPERDRIVE.prepare(`INSERT INTO sysConfigs (configKey, configValue, updatedAt) VALUES (?, ?, ?)
        ON CONFLICT(configKey) DO UPDATE SET configValue = excluded.configValue, updatedAt = excluded.updatedAt`)
        .bind(ACCOUNTS_KEY, JSON.stringify(accounts), Math.floor(now / 1000)).run();
      const ready = Object.keys(accounts).filter(p => accounts[p].ok);
      const limit = Math.min(10, Math.max(0, Number(body.limit ?? 5) || 0));
      return Response.json({ tasks: await claimComplaints(env.HYPERDRIVE as unknown as SpecialD1, ready, limit, now, body.manualOnly === true) });
    }
    if (path === "/special/complaint-result" && request.method === "POST") {
      let result;
      try { result = parseComplaintResult(request.headers.get("x-special-result")); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      const now = Date.now();
      let file: string | null = null;
      if (result.shot) {
        const size = Number(request.headers.get("content-length") || 0);
        if (!env.EVIDENCE) return Response.json({ error: "Evidence storage missing" }, { status: 503 });
        if (request.headers.get("content-type") !== "image/jpeg" || size < 1000 || size > MAX_SHOT_BYTES) return Response.json({ error: "Invalid screenshot" }, { status: 400 });
        file = shotFile(`complaint:${result.id}:${now}`, now);
        await env.EVIDENCE.put(`special/${file}`, request.body, { httpMetadata: { contentType: "image/jpeg" } });
      }
      return Response.json(await saveComplaintResult(env.HYPERDRIVE as unknown as SpecialD1, result, file, now));
    }
    if (path === "/special/result" && request.method === "POST") {
      // One checked link; the body is its JPEG screenshot, the outcome travels in a header.
      let result;
      try { result = parseSpecialResult(request.headers.get("x-special-result")); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      const now = Date.now();
      let file: string | null = null;
      if (result.shot) {
        const size = Number(request.headers.get("content-length") || 0);
        if (!env.EVIDENCE) return Response.json({ error: "Evidence storage missing" }, { status: 503 });
        if (request.headers.get("content-type") !== "image/jpeg" || size < 1000 || size > MAX_SHOT_BYTES) return Response.json({ error: "Invalid screenshot" }, { status: 400 });
        file = shotFile(result.url, now, result.status === "record");
        await env.EVIDENCE.put(`special/${file}`, request.body, { httpMetadata: { contentType: "image/jpeg" } });
      }
      return Response.json(await saveSpecialResult(env.HYPERDRIVE as unknown as SpecialD1, result, file, now));
    }
    if (path === "/external-geo" && request.method === "POST") {
      let records: ExternalGeoRecord[];
      try { records = parseExternalGeo(await readJson(request, MAX_BATCH_BYTES)); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      const now = Date.now();
      const results = await env.HYPERDRIVE.batch(records.map(r => env.HYPERDRIVE.prepare(`INSERT OR IGNORE INTO externalGeoAnswers
        (id, source, platform, question, answer, sentiment, brandMentioned, brandRank, intentType, refs, referenceCount, competitors, queryTime, queryDay, createdAt)
        VALUES (?, 'genoptima', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
        r.id, r.platform, r.question, r.answer, r.sentiment, r.brandMentioned, r.brandRank, r.intentType,
        JSON.stringify(r.references), r.referenceCount, JSON.stringify(r.competitors), r.queryTime,
        new Date(r.queryTime + 8 * 3600_000).toISOString().slice(0, 10), now)));
      return Response.json({ received: records.length, inserted: results.reduce((n, x) => n + (x.meta.changes || 0), 0) });
    }
    if (path === "/market-prices" && request.method === "POST") {
      // Hourly token prices fetched by the Mac (Binance/CoinGecko refuse Cloudflare egress).
      let rows;
      try { rows = parseMarketRows(await readJson(request, MAX_BATCH_BYTES)); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      return Response.json(await storeMarketRows(env.HYPERDRIVE as unknown as D1Like, rows));
    }
    if (path === "/industry-news" && request.method === "POST") {
      // 行业动态 feeds fetched hourly by the Mac; the cron queue triages them.
      let body: unknown;
      let items;
      try { body = await readJson(request, MAX_BATCH_BYTES); items = parseIndustryBatch(body); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      const sources = (body as { sources?: unknown }).sources;
      const perSource = sources && typeof sources === "object" && !Array.isArray(sources) && JSON.stringify(sources).length < 4000
        ? sources as Record<string, unknown> : {};
      const stored = await storeIndustryItems(env.HYPERDRIVE as unknown as IndustryD1, items, perSource);
      if (stored.inserted > 0 && env.MONITOR_QUEUE) {
        try { await env.MONITOR_QUEUE.send({ kind: "industry_triage", scheduledTime: Date.now() }); }
        catch (e) { console.log(JSON.stringify({ event: "industry.trigger_failed", error: String((e as Error).message).slice(0, 120) })); }
      }
      return Response.json(stored);
    }
    if (path === "/industry-metrics" && request.method === "POST") {
      // Daily competitor / macro numbers (DefiLlama, Fear & Greed, Polymarket) from the Mac.
      let rows;
      try { rows = parseIndustryMetrics(await readJson(request, MAX_BATCH_BYTES)); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      const db = env.HYPERDRIVE as unknown as IndustryD1;
      const statements = rows.map(r => db.prepare(`INSERT INTO industryMetrics (day, entity, metric, value, updatedAt) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(day, entity, metric) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt`)
        .bind(r.day, r.entity, r.metric, r.value, Date.now()));
      for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
      return Response.json({ stored: rows.length });
    }
    if (path === "/industry-snapshot" && request.method === "POST") {
      let snap;
      try { snap = parseIndustrySnapshot(await readJson(request, 200_000)); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      await env.HYPERDRIVE.prepare(`INSERT INTO sysConfigs (configKey, configValue, updatedAt) VALUES (?, ?, ?)
        ON CONFLICT(configKey) DO UPDATE SET configValue = excluded.configValue, updatedAt = excluded.updatedAt`)
        .bind(`industry_snapshot_${snap.kind}`, snap.data, Math.floor(Date.now() / 1000)).run();
      return Response.json({ ok: true });
    }
    if (path === "/external-stats" && request.method === "POST") {
      let row: { source: string; day: string; stats: string };
      try { row = parseExternalStats(await readJson(request)); }
      catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
      await env.HYPERDRIVE.prepare(`INSERT INTO externalDailyStats (source, day, stats, updatedAt) VALUES (?, ?, ?, ?)
        ON CONFLICT(source, day) DO UPDATE SET stats = excluded.stats, updatedAt = excluded.updatedAt`)
        .bind(row.source, row.day, row.stats, Date.now()).run();
      return Response.json({ ok: true });
    }
    if (path !== "/ingest" || request.method !== "POST") return new Response(null, { status: 404 });
    if (!Number.isFinite(Date.parse(env.PILOT_END)) || Date.now() >= Date.parse(env.PILOT_END)) return Response.json({ error: "Pilot expired" }, { status: 410 });
    let post: DiscoveredPost;
    try { post = parsePost(await readJson(request)); }
    catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 160) }, { status: 400 }); }
    const hash = sha256(post.url);
    const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    // A durable unique claim prevents timeout retries from spending AI tokens twice.
    const claim = await env.HYPERDRIVE.prepare(`INSERT OR IGNORE INTO agentReachReceipts (urlHash, day, platform, status, createdAt)
      SELECT ?, ?, ?, 'processing', ? WHERE (SELECT COUNT(*) FROM agentReachReceipts WHERE day = ? AND platform = ?) < ?`)
      .bind(hash, day, capKey(post), Date.now(), day, capKey(post), dailyCap(capKey(post))).run();
    let attempt = 1;
    if (!claim.meta.changes) {
      const existing = await env.HYPERDRIVE.prepare("SELECT status, result, createdAt FROM agentReachReceipts WHERE urlHash = ?")
        .bind(hash).first<Receipt>();
      if (!existing) return Response.json({ error: "Daily pilot cap reached" }, { status: 429 });
      const stale = existing.status === "processing" && Date.now() - existing.createdAt > STALE_CLAIM_MS;
      if (existing.status !== "retry" && !stale) return Response.json({ replay: true, status: existing.status, result: existing.result });
      attempt = receiptAttempts(existing.result) + 1;
      const exhausted = attempt > MAX_ATTEMPTS;
      // Compare-and-swap on the old row: only one of two concurrent requests takes over the claim.
      const takeover = await env.HYPERDRIVE.prepare(
        "UPDATE agentReachReceipts SET status = ?, result = ?, createdAt = ? WHERE urlHash = ? AND status = ? AND createdAt = ?")
        .bind(exhausted ? "failed" : "processing", JSON.stringify({ attempts: Math.min(attempt, MAX_ATTEMPTS) }), Date.now(),
          hash, existing.status, existing.createdAt).run();
      if (exhausted || !takeover.meta.changes) return Response.json({ replay: true, status: exhausted ? "failed" : "processing" });
    }
    try {
      const result = await withCloudflareEnv(env, () => withHyperdriveDatabase(env.HYPERDRIVE, () =>
        runMonitorCycle({
          importPosts: [post],
          maxArticles: 1,
          // ~240 medium alerts a week arrive here: they stay in the alert center, high and critical are mailed.
          alertPushMinSeverity: "high",
        })));
      if (result.failed) throw new Error("Pipeline item failed before it was stored");
      const status = result.analysisFailed ? "failed" : result.inserted ? "inserted" : "filtered_or_duplicate";
      await env.HYPERDRIVE.prepare("UPDATE agentReachReceipts SET status = ?, result = ? WHERE urlHash = ?")
        .bind(status, JSON.stringify(result), hash).run();
      return Response.json({ status, result });
    } catch (e) {
      console.error("Agent-Reach ingestion failed", String((e as Error).message).slice(0, 200));
      // Nothing was stored: release the claim so the collector's next run can send the post again.
      const status = attempt < MAX_ATTEMPTS ? "retry" : "failed";
      await env.HYPERDRIVE.prepare("UPDATE agentReachReceipts SET status = ?, result = ? WHERE urlHash = ?")
        .bind(status, JSON.stringify({ attempts: attempt }), hash).run();
      return Response.json({ status, error: "Processing failed" }, { status: 500 });
    }
  },
} satisfies ExportedHandler<IngestEnv>;
