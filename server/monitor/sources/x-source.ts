// X (Twitter) via GetXAPI (twitterapi.io shut down on 2026-12-19) — the ONLY paid source. Two streams, pulled ONCE per cycle (cached,
// like RSS/telegram), then search(keyword) filters the pool locally:
//   (1) @justinsuntron 本人时间线 (user/tweets) — first-party, clean, always kept (attributed to the person).
//   (2) 关键词提及 (advanced_search_v2) — Latest lanes page back to the previous successful pull, so the
//       hours between two cycles are covered; Top lanes catch posts that gained attention since.
//       Before 2026-12-24 one Latest page covered only the last few minutes and was mostly campaign posts.
// Cost: $0.001 (timeline) or $0.0015 (search) per call of ~20 tweets; 4–7 calls a cycle, about $2–3 a month,
// budget-gated via budget.hasXBudget()/addXUsage() (monitor_x_monthly_limit).
import * as db from "../../db";
import * as budget from "../budget";
import { log, keywordMatchesText, fetchWithTimeout } from "../util";
import { sanitizeMetrics, type PostMetrics } from "../signals";
import type { SocialSource, DiscoveredPost, SearchOpts } from "./types";

/** globalApiKeys row name; the retired "TwitterAPI" row is never read, so its key goes nowhere. */
export const X_KEY_NAME = "GetXAPI";
const BASE_DEFAULT = "https://api.getxapi.com";
// v2 takes the same parameters and returns the same tweets. On 2026-12-24 the provider's status page
// (getxapi.com/status) showed v1 serving 6% of requests over 24 h and v2 100%.
const SEARCH_PATH = "/twitter/tweet/advanced_search_v2";
export const OWN_HANDLE = "justinsuntron"; // 孙宇晨本人主账号
// Chinese and English stay separate: in one Top-ranked query English crypto-Twitter buries the Chinese 舆情
// (validated 2026-07-04: combined → 13en/0zh). Bare "TRON" is searched by Top only: its Latest stream is
// almost entirely paid campaign posts. Order = priority when the queue has fewer slots than posts.
const SEARCH_LANES = [
  { name: "Latest zh", query: '("孙宇晨" OR "波场" OR "孙割")', product: "Latest", pages: 3, minEngagement: false },
  { name: "Top zh", query: '("孙宇晨" OR "波场" OR "孙哥" OR "孙割" OR "火币")', product: "Top", pages: 1, minEngagement: true },
  { name: "Top en", query: '("Justin Sun" OR TRON OR $TRX OR HTX OR USDD)', product: "Top", pages: 1, minEngagement: true },
  { name: "Latest en", query: '"Justin Sun"', product: "Latest", pages: 2, minEngagement: false },
] as const;
// A founder tweet is inherently "by 孙宇晨" even when its text names no entity (e.g. a product launch),
// so all timeline tweets are attributed to any person-keyword rather than dropped by the entity filter.
const PERSON_KW_RE = /孙宇晨|孙哥|justin\s*sun/i;
const CACHE_TTL_MS = 8 * 60 * 1000; // one cycle shares one pull
const OWN_MAX = 20;      // most-recent founder tweets to ingest (one full page)
const LAST_PULL_KEY = "monitor_x_last_success_at";
const HOUR = 3_600_000;
const MAX_WINDOW_MS = 7 * 24 * HOUR; // older posts are rejected as stale anyway
const TOP_WINDOW_MS = 48 * HOUR; // a 7-day window kept returning the same stored posts
const LATEST_OVERLAP_MS = 10 * 60_000;
const FIRST_WINDOW_MS = 24 * HOUR;
const MAX_PER_AUTHOR = 2; // one campaign account posted 53 times in 18 days
const DEFAULT_MIN_ENGAGEMENT = 2; // mentions only; founder timeline is exempt
// Cap X's share of the per-cycle analysis budget, founder timeline first.
const MAX_KEEP_PER_CYCLE = 90;

// Threads set in "math" letters (𝗧𝗥𝗢𝗡) are paid campaign posts: 159 in 18 days, one of them negative.
const STYLED_LETTERS = /[\u{1D400}-\u{1D7FF}]/gu;
export function isCampaignPost(text: string, engagement: number): boolean {
  return engagement < 50 && (text.match(STYLED_LETTERS)?.length ?? 0) >= 15;
}

type Tw = { url: string; text: string; author: string | null; publishedAt: number | null; own: boolean; metrics?: PostMetrics };
let cache: { at: number; tweets: Tw[]; errors: string[]; failed: boolean } | null = null;

async function getCfg(): Promise<{ apiKey: string | null; base: string; minEng: number }> {
  const key = await db.getGlobalApiKeyByName(X_KEY_NAME);
  const raw = await db.getSysConfig("monitor_x_min_engagement");
  const minEng = raw == null || raw === "" ? DEFAULT_MIN_ENGAGEMENT : parseInt(raw, 10);
  return {
    apiKey: key?.apiKey || null,
    base: (key?.baseUrl || BASE_DEFAULT).replace(/\/$/, ""),
    minEng: Number.isNaN(minEng) ? DEFAULT_MIN_ENGAGEMENT : minEng,
  };
}

/** GetXAPI answers 429/503 (unbilled) when its pool is briefly full; its docs ask for a retry with backoff. */
const BUSY_RETRY_MS = [5_000, 15_000];

async function apiGet(base: string, path: string, params: Record<string, string>, apiKey: string): Promise<any> {
  const qs = new URLSearchParams(params).toString();
  const request = () => fetchWithTimeout(`${base}${path}?${qs}`, { headers: { Authorization: `Bearer ${apiKey}` } }, 20000);
  let resp = await request();
  for (const delay of BUSY_RETRY_MS) {
    if (resp.status !== 429 && resp.status !== 503) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    resp = await request();
  }
  const body = (await resp.json().catch(() => null)) as Record<string, any> | null;
  if (!resp.ok || body?.error) {
    // Judge by status only: twitterapi.io's shutdown notice mentioned balances and was misread as "no credit".
    const reason = resp.status === 402 ? "余额不足，请到 GetXAPI 后台充值"
      : resp.status === 401 || resp.status === 403 ? "鉴权失败，请检查 GetXAPI 密钥"
      : resp.status === 410 ? "接口已停用，请到 GetXAPI 官网确认服务状态"
      : resp.status === 429 ? "接口限流" : "接口返回错误";
    // Do not put upstream bodies (which may contain credentials) in logs or alerts.
    throw new Error(`GetXAPI ${reason} (${path}, HTTP ${resp.status})`);
  }
  if (!Array.isArray(body?.tweets)) {
    throw new Error(`GetXAPI 响应缺少 tweets 数组 (${path})`);
  }
  return body;
}

const engagement = (t: any) => (t.likeCount || 0) + (t.retweetCount || 0) + (t.replyCount || 0);
const toTw = (t: any, own: boolean): Tw => ({
  url: (t.url || (t.id ? `https://x.com/i/status/${t.id}` : "")).split("?")[0],
  text: String(t.text || "").trim(),
  author: t.author?.userName ? `@${t.author.userName}` : null,
  publishedAt: t.createdAt ? Date.parse(t.createdAt) || null : null,
  own,
  metrics: sanitizeMetrics({
    authorName: t.author?.userName ? `@${t.author.userName}` : undefined,
    authorFollowers: t.author?.followers,
    // Business / government accounts count as organisations; a paid blue check alone does not.
    authorVerified: t.author?.verifiedType === "Business" || t.author?.verifiedType === "Government" ? "org" : undefined,
    likeCount: t.likeCount,
    commentCount: t.replyCount,
    shareCount: (t.retweetCount || 0) + (t.quoteCount || 0),
    viewCount: t.viewCount,
  }),
});

const toPost = (tw: Tw): DiscoveredPost => ({
  url: tw.url,
  // monitor_articles has no author column → surface the handle in the title (his own tweets get 本人).
  title: (tw.author ? `${tw.author}${tw.own ? "(本人)" : ""}: ` : "") + tw.text.replace(/\s+/g, " ").slice(0, 80),
  fullContent: tw.text,
  author: tw.author,
  publishedAt: tw.publishedAt,
  metrics: tw.metrics,
  ...(tw.own && !/^RT @/.test(tw.text) ? { firstParty: true } : {}),
  sourceName: "x",
  sourcePlatform: "x",
  fetchEngineHint: "x_api",
  fetchCostUsdHint: 0, // per-tweet cost is tracked in the monthly X budget counter, not per-article
});

/** The newest posts for one query of a 专项处置 topic, paging back to `sinceMs`. Nothing is left out: a topic keeps every post with its words. */
export async function searchX(query: string, sinceMs: number, pages: number): Promise<{ posts: DiscoveredPost[]; pulled: number }> {
  const { apiKey, base } = await getCfg();
  if (!apiKey) throw new Error("GetXAPI 未配置 API Key");
  const posts = new Map<string, DiscoveredPost>();
  let cursor = "";
  let pulled = 0;
  for (let page = 0; page < pages; page++) {
    const j = await apiGet(base, SEARCH_PATH, { q: `${query} since_time:${Math.floor(sinceMs / 1000)}`, product: "Latest", ...(cursor ? { cursor } : {}) }, apiKey);
    pulled += j.tweets.length;
    for (const t of j.tweets) {
      const w = toTw(t, String(t.author?.userName ?? "").toLowerCase() === OWN_HANDLE);
      if (w.url && w.text && w.publishedAt && w.publishedAt >= sinceMs) posts.set(w.url, toPost(w));
    }
    cursor = typeof j.next_cursor === "string" ? j.next_cursor : "";
    if (!cursor || j.has_more === false || j.tweets.length === 0) break;
  }
  return { posts: Array.from(posts.values()), pulled };
}

async function ensureTweets(opts?: SearchOpts): Promise<Tw[]> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) {
    if (cache.failed) throw new Error(cache.errors.join("; "));
    return cache.tweets;
  }
  const { apiKey, base, minEng } = await getCfg();
  if (!apiKey) throw new Error("GetXAPI 未配置 API Key");
  if (!opts?.budgetReserved && !budget.hasXBudget()) throw new Error("X 本月采集额度已用完");

  const startedAt = Date.now();
  const stored = Number(await db.getSysConfig(LAST_PULL_KEY));
  const lastPull = Number.isFinite(stored) && stored > 0 && stored <= startedAt ? stored : startedAt - FIRST_WINDOW_MS;
  const oldest = startedAt - MAX_WINDOW_MS;
  const sinceMs = {
    Latest: Math.max(oldest, lastPull - LATEST_OVERLAP_MS),
    Top: Math.max(oldest, Math.min(startedAt - TOP_WINDOW_MS, lastPull)), // reaches further back after an outage
  };
  const out: Tw[] = [];
  const seen = new Set<string>();
  let pulled = 0;
  let succeeded = 0;
  const errors: string[] = [];

  // (1) 本人时间线 — kept in full (first-party).
  try {
    const j = await apiGet(base, "/twitter/user/tweets", { userName: OWN_HANDLE }, apiKey);
    const tws: any[] = j.tweets;
    succeeded++;
    pulled += tws.length;
    for (const t of tws.slice(0, OWN_MAX)) {
      const w = toTw(t, true);
      if (w.url && w.text && !seen.has(w.url)) { seen.add(w.url); out.push(w); }
    }
  } catch (e: any) { errors.push(`timeline: ${String(e?.message || e).replaceAll(apiKey, "[redacted]").slice(0, 180)}`); }

  // (2) 关键词提及
  const perAuthor = new Map<string, number>();
  let searchesOk = true;
  // Top reads the same 48 hours every time, so the hourly rounds in between skip it: it would only spend quota.
  const skipTop = new Date(startedAt + 8 * HOUR).getUTCHours() % 2 === 0;
  for (const lane of SEARCH_LANES) {
    if (skipTop && lane.product === "Top") continue;
    try {
      let cursor = "";
      for (let page = 0; page < lane.pages; page++) {
        const j = await apiGet(base, SEARCH_PATH, {
          q: `${lane.query} since_time:${Math.floor(sinceMs[lane.product] / 1000)}`, product: lane.product, ...(cursor ? { cursor } : {}),
        }, apiKey);
        const tws: any[] = j.tweets;
        if (page === 0) succeeded++;
        pulled += tws.length;
        for (const t of tws) {
          if (lane.minEngagement && engagement(t) < minEng) continue;
          const w = toTw(t, false);
          if (!w.url || w.text.length < 10 || seen.has(w.url) || isCampaignPost(w.text, engagement(t))) continue;
          seen.add(w.url);
          const author = w.author || w.url;
          const count = (perAuthor.get(author) ?? 0) + 1;
          perAuthor.set(author, count);
          if (count <= MAX_PER_AUTHOR) out.push(w);
        }
        cursor = typeof j.next_cursor === "string" ? j.next_cursor : "";
        if (!cursor || j.has_more === false || tws.length === 0) break;
      }
    } catch (e: any) {
      searchesOk = false;
      errors.push(`${lane.name}: ${String(e?.message || e).replaceAll(apiKey, "[redacted]").slice(0, 180)}`);
    }
  }
  // Not moved after a failed lane, so the next cycle searches this window again.
  if (searchesOk) await db.setSysConfig(LAST_PULL_KEY, String(startedAt));

  if (opts?.budgetReserved) await budget.addQueuedXUsage(pulled);
  else budget.addXUsage(pulled); // record tweets returned (whole pages)
  // Founder timeline was pushed first, so the cap keeps @justinsuntron before trimming mentions.
  const kept = out.slice(0, MAX_KEEP_PER_CYCLE);
  cache = { at: Date.now(), tweets: kept, errors, failed: succeeded === 0 };
  for (const error of errors) log.warn(`x: ${error}`);
  if (cache.failed) throw new Error(errors.join("; "));
  log.info(`x: pulled ${pulled} tweets → kept ${kept.length}/${out.length} (own ${kept.filter((w) => w.own).length} + mentions ${kept.filter((w) => !w.own).length}), cost ~$${(pulled * budget.X_USD_PER_TWEET).toFixed(4)}`);
  return kept;
}

export const xSource: SocialSource = {
  name: "x",
  platform: "x",
  enabled: true,
  async search(keyword: string, opts?: SearchOpts): Promise<DiscoveredPost[]> {
    const tweets = await ensureTweets(opts);
    if (!keyword.trim()) return [];
    const isPersonKw = PERSON_KW_RE.test(keyword);
    const matched = tweets.filter((tw) =>
      tw.own ? isPersonKw : keywordMatchesText(keyword, tw.text)
    );
    return matched.map((tw): DiscoveredPost => ({ ...toPost(tw), rank: tweets.indexOf(tw) }));
  },
};

export function __resetXCache() { cache = null; }

export function getXErrors(): string[] {
  return cache && Date.now() - cache.at < CACHE_TTL_MS ? [...cache.errors] : [];
}
