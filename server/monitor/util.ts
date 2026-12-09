// Shared helpers for the sentiment-monitor engine.
import { createHash } from "crypto";

export function createMonitorLogger(module = "MONITOR") {
  const fmt = (level: string, msg: string, meta?: Record<string, any>) => {
    const ts = new Date().toISOString();
    const metaStr = meta ? " " + JSON.stringify(meta) : "";
    return `[${ts}] [${level}] [${module}] ${msg}${metaStr}`;
  };
  return {
    info: (msg: string, meta?: Record<string, any>) => console.log(fmt("INFO", msg, meta)),
    warn: (msg: string, meta?: Record<string, any>) => console.warn(fmt("WARN", msg, meta)),
    error: (msg: string, meta?: Record<string, any>) => console.error(fmt("ERROR", msg, meta)),
  };
}

export const log = createMonitorLogger();

// fetch with a HARD client-side timeout. node's fetch has no default total timeout, so a hung/slow
// upstream (Serper/Firecrawl/binance/LLM) would otherwise stall the ENTIRE monitor cycle indefinitely.
// AbortController.abort() actually destroys the socket (unlike a body-level "timeout" field, which is
// only the upstream's own deadline). On timeout the fetch rejects → the caller's try/catch skips that
// one request and the cycle continues.
export async function fetchWithTimeout(url: string, init: RequestInit = {}, ms = 20000): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`request timeout after ${ms}ms`)), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export const MONITOR_COLLECT_MAX_AGE_DAYS = 7;
export const MONITOR_RETENTION_DAYS = 100;
const MONITOR_MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

export type MonitorFreshnessReason = "fresh" | "missing" | "stale" | "future";

export function monitorPublishedAtFreshness(
  publishedAt: number | null | undefined,
  now = Date.now(),
  maxAgeDays = MONITOR_COLLECT_MAX_AGE_DAYS,
): MonitorFreshnessReason {
  if (!Number.isFinite(publishedAt) || Number(publishedAt) <= 0) return "missing";
  const timestamp = Number(publishedAt);
  if (timestamp > now + MONITOR_MAX_FUTURE_SKEW_MS) return "future";
  if (timestamp < now - Math.max(1, maxAgeDays) * 86_400_000) return "stale";
  return "fresh";
}

// Stable duplicate fingerprint across harmless casing/spacing/Unicode differences.
export function monitorContentHash(content: string): string {
  return sha256(
    content
      .normalize("NFKC")
      .toLocaleLowerCase("en-US")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

// Normalize a URL for dedup: drop protocol-insignificant bits, tracking params, fragment, trailing slash.
export function normalizeUrl(raw: string): string {
  try {
    let u = new URL(raw.trim());
    // 百度有驾的图文页只展示汽车内容，其余文章一律显示「已删除」；同一 nid 改用百度信息流落地页。
    const yoojiaNid = /^(www\.)?yoojia\.baidu\.com$/i.test(u.hostname) && u.pathname.startsWith("/app/tuwen/")
      ? u.searchParams.get("nid") : null;
    if (yoojiaNid && /^\d+$/.test(yoojiaNid)) {
      u = new URL(`https://mbd.baidu.com/newspage/data/landingshare?nid=news_${yoojiaNid}`);
    }
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    const dropParam = (k: string) =>
      /^(utm_|spm|from$|ref$|ref_|src$|source$|fbclid$|gclid$|scm$)/.test(k);
    const kept: [string, string][] = [];
    u.searchParams.forEach((v, k) => {
      if (!dropParam(k)) kept.push([k, v]);
    });
    kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    // rebuild search deterministically
    const usp = new URLSearchParams();
    for (const [k, v] of kept) usp.append(k, v);
    u.search = usp.toString() ? `?${usp.toString()}` : "";
    let s = `${u.protocol}//${u.hostname}${u.port ? ":" + u.port : ""}${u.pathname}${u.search}`;
    if (s.endsWith("/") && u.pathname !== "/") s = s.slice(0, -1);
    return s;
  } catch {
    return raw.trim();
  }
}

export function urlHash(normalizedUrl: string): string {
  return sha256(normalizeUrl(normalizedUrl));
}

export function hasCJK(s: string): boolean {
  return /[一-鿿]/.test(s || "");
}

// Entity-aware keyword match for feed/broadcast sources (Gate/RSS/Telegram) whose items aren't
// keyword-searched at the API — we pull the whole feed then filter locally. A text is relevant to a
// monitor keyword only if it names one of our CORE entities that the keyword also references. Latin
// tickers/names use word boundaries ("TRON" ≠ "electron"); CJK uses substring; generic qualifiers in
// the keyword (SEC/lawsuit/起诉/Trump…) are ignored (they'd match unrelated items).
const PRIMARY_CJK_ENTITIES = ["孙宇晨", "波场链", "波场", "孙哥", "孙割"];
const PRIMARY_LATIN_ENTITIES = ["justin sun", "tron", "trx"];
const RELATED_CJK_ENTITIES = ["火币"];
const RELATED_LATIN_ENTITIES = ["usdd", "wlfi", "htx"];
const TRON_BRAND_CONTEXT = /(?:[#\$]\s*tron\b|孙宇晨|波场|trx|usdd|trondao|tronscan|tronlink|sunpump|justlend|tvm|区块链|公链|主网|链上|加密|代币|稳定币|钱包|生态|协议|币价|行情|defi|web3|blockchain|crypto|token|stablecoin|wallet|network|protocol|ecosystem|foundation|price)/i;
const SUN_IDENTITY_CONTEXT = /(?:孙宇晨|justin sun|孙哥|孙割)/i;
const SUN_NICKNAME_CONTEXT = /(?:孙宇晨|justin sun|孙割|波场|\btron\b|\btrx\b|火币|\bhtx\b|\busdd\b|sunpump|justlend)/i;
function latinWordHit(lowText: string, e: string): boolean {
  const pat = e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![a-z0-9])\\$?${pat}(?![a-z0-9])`, "i").test(lowText);
}
export function keywordMatchesText(keyword: string, text: string): boolean {
  if (!keyword || !text) return false;
  const kwLow = keyword.toLowerCase();
  const low = text.toLowerCase();
  const primaryCjk = PRIMARY_CJK_ENTITIES.filter(e => keyword.includes(e));
  const primaryLatin = PRIMARY_LATIN_ENTITIES.filter(e => latinWordHit(kwLow, e));
  const relatedCjk = RELATED_CJK_ENTITIES.filter(e => keyword.includes(e));
  const relatedLatin = RELATED_LATIN_ENTITIES.filter(e => latinWordHit(kwLow, e));
  const relatedHit = relatedCjk.some(e => text.includes(e)) || relatedLatin.some(e => latinWordHit(low, e));
  if (primaryCjk.length || primaryLatin.length) {
    const primaryHit = primaryCjk.some(e => text.includes(e)) || primaryLatin.some(e => latinWordHit(low, e));
    if (!primaryHit || ((relatedCjk.length || relatedLatin.length) && !relatedHit)) return false;
    return !primaryCjk.includes("孙哥") || SUN_NICKNAME_CONTEXT.test(text.replaceAll("孙哥", ""));
  }
  return relatedHit && SUN_IDENTITY_CONTEXT.test(text);
}

export function monitorArticleMatchesKeywords(
  keywords: string[],
  title: string,
  content: string,
): boolean {
  const body = content
    .split(/(?:^|[\n。.!！?？])\s*(?:相关推荐|相关(?:内容|推荐)|猜你喜欢|热门推荐|推荐阅读|你可能感兴趣)\s*[:：.。]?/i, 1)[0]
    .slice(0, 8_000);
  const text = `${title} ${body}`;
  return keywords.some(keyword =>
    keywordMatchesText(keyword, text) &&
    (keyword.trim().toLowerCase() !== "tron" || TRON_BRAND_CONTEXT.test(text))
  );
}

// Language gate for the monitor: keep 中文 + English, drop foreign-dominant posts (币安/Gate 广场是
//多语言平台,会返回阿拉伯语/日语/韩语等无关内容). Script-share heuristic — no external dep.
// Conservative: only rejects when a non-CJK/Latin script clearly DOMINATES and there is little
// zh/en; ambiguous/short text is KEPT (don't over-filter). Known limit: Japanese written mostly in
// kanji can read as zh (kanji∩hanzi overlap) — acceptable, our domain rarely sees it; kana-heavy JP is caught.
export function detectContentLang(text: string | null | undefined): { lang: string; allowed: boolean } {
  const t = text || "";
  let han = 0, latin = 0, arabic = 0, kana = 0, hangul = 0, thai = 0, cyr = 0, deva = 0, letters = 0;
  for (const ch of t) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x4e00 && cp <= 0x9fff) { han++; letters++; }
    else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) { latin++; letters++; }
    else if (cp >= 0x600 && cp <= 0x6ff) { arabic++; letters++; }
    else if (cp >= 0x3040 && cp <= 0x30ff) { kana++; letters++; } // hiragana + katakana
    else if (cp >= 0xac00 && cp <= 0xd7af) { hangul++; letters++; }
    else if (cp >= 0xe00 && cp <= 0xe7f) { thai++; letters++; }
    else if (cp >= 0x400 && cp <= 0x4ff) { cyr++; letters++; }
    else if (cp >= 0x900 && cp <= 0x97f) { deva++; letters++; }
  }
  if (letters < 3) return { lang: "unknown", allowed: true }; // too short to judge → keep
  // Dominant-script wins. kana/hangul are Japanese/Korean-exclusive (Chinese never uses them), so
  // han-presence must NOT rescue a kana-heavy post — dominance handles that uniformly.
  const scripts: [string, number][] = [
    ["zh", han], ["en", latin], ["arabic", arabic], ["japanese", kana],
    ["korean", hangul], ["thai", thai], ["cyrillic", cyr], ["devanagari", deva],
  ];
  let domName = "unknown", domCnt = 0;
  for (const [n, cnt] of scripts) if (cnt > domCnt) { domCnt = cnt; domName = n; }
  const domShare = domCnt / letters;
  if (domName === "zh" || domName === "en") return { lang: domName, allowed: true };
  if (domShare > 0.15) return { lang: domName, allowed: false }; // foreign script dominates → drop
  // no clear dominant foreign script → fall back to any zh/en presence, else keep as unknown
  if (han / letters >= 0.1) return { lang: "zh", allowed: true };
  if (latin / letters >= 0.3) return { lang: "en", allowed: true };
  return { lang: "unknown", allowed: true };
}

export function domainOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

// Canonical domain key used to JOIN the two sides of the GEO-penetration analysis:
// monitor_articles.domain (already clean via domainOf) and citations.domain (DIRTY — a mix of
// real hostnames from explicit URLs and descriptive source names from implicit LLM citations).
// Rules: lowercase, strip scheme, keep only the host (drop path/query), strip port, strip leading "www.".
//   "https://www.Bloomberg.com/news/x" / "BLOOMBERG.COM:443" / "www.bloomberg.com" -> "bloomberg.com"
//   descriptive source names ("彭博社", "Reuters") normalize to lowercase text and simply won't match a hostname.
// IMPORTANT: the SQL side (server/monitor/penetration.ts NORM_SQL) MUST stay byte-for-byte equivalent to this.
export function normalizeDomain(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = String(raw).trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // strip scheme (http://, https://, implicit://, ...)
  s = s.split("/")[0]; // host only — drop path/query/fragment
  s = s.split(":")[0]; // drop port
  s = s.replace(/^www\./, ""); // drop leading www.
  return s.trim();
}

// Hosts where one domain carries huge numbers of unrelated user posts. An AI citing *some* post on
// x.com says nothing about *this* post, so penetration on these hosts is matched per URL, not per domain.
export const SHARED_PLATFORM_DOMAINS = [
  "x.com", "twitter.com", "t.me", "telegram.me", "binance.com", "gate.com", "gate.io",
  "bilibili.com", "b23.tv", "weibo.com", "weibo.cn", "m.weibo.cn", "xiaohongshu.com", "xhslink.com",
  "douyin.com", "kuaishou.com", "tieba.baidu.com", "zhihu.com", "mp.weixin.qq.com",
  "youtube.com", "youtu.be", "reddit.com", "medium.com", "facebook.com", "instagram.com", "tiktok.com",
] as const;
const SHARED_PLATFORM_SET = new Set<string>(SHARED_PLATFORM_DOMAINS);

export function isSharedPlatformDomain(raw: string | null | undefined): boolean {
  return SHARED_PLATFORM_SET.has(normalizeDomain(raw));
}

// Canonical URL key for matching one post across datasets. SQL twin: urlKeySql() in penetration.ts.
//   "https://www.Twitter.com/a/status/1?s=20#x" -> "x.com/a/status/1"
export function urlKey(raw: string | null | undefined): string {
  if (!raw) return "";
  let s = String(raw).trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "");
  s = s.split("?")[0].split("#")[0];
  s = s.replace(/^www\./, "");
  if (s.startsWith("twitter.com/")) s = "x.com/" + s.slice("twitter.com/".length);
  return s.replace(/\/+$/, "");
}

// Best-effort parse of a Serper date string ("3 hours ago", "Mar 6, 2026", "2 days ago") → epoch ms.
export function parseSerperDate(s: string | null | undefined, now = Date.now()): number | null {
  if (!s) return null;
  if (/^(just now|now|刚刚)$/i.test(s.trim())) return now;
  const rel = s.match(/(\d+)\s*(minute|hour|day|week|month|year)s?\s*ago/i);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const unitMs: Record<string, number> = {
      minute: 60_000,
      hour: 3_600_000,
      day: 86_400_000,
      week: 604_800_000,
      month: 2_592_000_000,
      year: 31_536_000_000,
    };
    const ms = unitMs[rel[2].toLowerCase()] || 0;
    return now - n * ms;
  }
  const zhRel = s.match(/(\d+)\s*(分钟|小时|天|周|个月|月|年)\s*前/);
  if (zhRel) {
    const n = parseInt(zhRel[1], 10);
    const unitMs: Record<string, number> = {
      分钟: 60_000,
      小时: 3_600_000,
      天: 86_400_000,
      周: 604_800_000,
      个月: 2_592_000_000,
      月: 2_592_000_000,
      年: 31_536_000_000,
    };
    return now - n * (unitMs[zhRel[2]] || 0);
  }
  const abs = Date.parse(s);
  return Number.isNaN(abs) ? null : abs;
}
