// 专项处置的自动运行：按专项规则从自有舆情库收录、记复查、给本机采集器派发截图与失效复查任务。
import { createHash } from "node:crypto";

type D1Result<T = unknown> = { results?: T[]; meta?: { changes?: number } };
type D1Stmt = { bind(...v: unknown[]): D1Stmt; all<T = unknown>(): Promise<{ results: T[] }>; first<T = unknown>(): Promise<T | null>; run(): Promise<D1Result> };
export type SpecialD1 = { prepare(sql: string): D1Stmt; batch(s: D1Stmt[]): Promise<D1Result[]> };

const DAY = 86_400_000;
const BJ = 8 * 3_600_000;
const day = (ms: number) => new Date(ms + BJ).toISOString().slice(0, 10);

// ─── 规则 ───

/** Every group must match; a group matches when any of its words appears. */
export type SpecialRule = {
  all: string[][];
  /** Only posts scored at or below this sentiment (1–5). */
  sentimentMax?: number;
  /** Only posts that no other active topic takes (the catch-all 个人形象 topic). */
  residual?: boolean;
};

export type RuleArticle = { title: string; content: string | null; sentiment: number | null; relevance: string | null };

/** One line per group, words separated by 、 or commas. Two-character minimum keeps a stray letter from matching everything. */
export function parseRuleText(text: string): string[][] {
  return text.split(/\n/).map(line => Array.from(new Set(line.split(/[、,，;；|]/).map(w => w.trim().toLowerCase()).filter(w => w.length >= 2))).slice(0, 40))
    .filter(g => g.length > 0).slice(0, 5);
}
export const ruleText = (rule: SpecialRule) => rule.all.map(g => g.join("、")).join("\n");

export function parseRule(raw: string | null): SpecialRule | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as SpecialRule;
    return Array.isArray(r.all) && r.all.length > 0 && r.all.every(g => Array.isArray(g) && g.length > 0) ? r : null;
  } catch { return null; }
}

export function matchesRule(rule: SpecialRule, a: RuleArticle): boolean {
  // 百分点 posts start with their platform and account (【网页】@腾讯视频：), which is not something the author wrote.
  const text = `${a.title} ${(a.content ?? "").slice(0, 300).replace(/^(?:【[^】]{1,12}】)?(?:@(?:腾讯|微信)[^：]{0,10}：)?/, "")}`.toLowerCase();
  if (!rule.all.every(group => group.some(word => text.includes(word)))) return false;
  if (rule.sentimentMax !== undefined && (a.sentiment === null || a.sentiment > rule.sentimentMax)) return false;
  // The catch-all skips weakly related chatter (mostly replies that only use the name as a joke).
  return !(rule.residual && a.relevance !== "high" && a.relevance !== "medium");
}

/** Topics an article belongs to; residual topics only take what nobody else took. */
export function topicsFor<T extends { rule: SpecialRule }>(topics: T[], a: RuleArticle): T[] {
  const own = topics.filter(t => !t.rule.residual && matchesRule(t.rule, a));
  return own.length ? own : topics.filter(t => t.rule.residual && matchesRule(t.rule, a));
}

// ─── 链接与平台 ───

const BASE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** One 微博 post has two spellings: weibo.com/<uid>/RysHCy9tD and m.weibo.cn/detail/5382134888139585. */
export function weiboMid(id: string): string {
  if (/^\d{12,}$/.test(id)) return id;
  let mid = "";
  for (let end = id.length; end > 0; end -= 4) {
    const part = [...id.slice(Math.max(0, end - 4), end)].reduce((n, c) => n * 62 + BASE62.indexOf(c), 0);
    mid = (end > 4 ? String(part).padStart(7, "0") : String(part)) + mid;
  }
  return mid;
}

/** Same post, same key: share links of one post differ in host (m. / www.), path style and tracking parameters. */
export function postKey(raw: string | null): string | null {
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return raw; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|mobile)\./, "");
  const weibo = /weibo\.c(?:n|om)\/(?:detail|status|\d+)\/([A-Za-z0-9]+)/.exec(raw);
  if (weibo) return `weibo:${weiboMid(weibo[1])}`;
  const x = /(?:x|twitter)\.com\/[^/]+\/status\/(\d+)/.exec(raw);
  if (x) return `x:${x[1]}`;
  const site = host.split(".").slice(-2).join(".");
  const id = /[?&]nid=(?:news_|dt_|sv_)?(\d{12,})/.exec(raw) || /[?&]vid=(\d{12,})/.exec(raw) || /\/(\d{12,})(?:[/?#]|$)/.exec(raw);
  if (id) return `${site}:${id[1]}`;
  return `${host}${u.pathname.replace(/\/+$/, "")}${u.search}`;
}

const PLATFORM_LABELS: Record<string, string> = {
  x: "X", weibo: "微博", douyin: "抖音", kuaishou: "快手", bilibili: "B站", xiaohongshu: "小红书", zhihu: "知乎", tieba: "百度贴吧",
  binance_square: "币安广场", gate_square: "Gate 广场", telegram: "Telegram", youtube: "YouTube", reddit: "Reddit",
};
const DOMAIN_LABELS: [string, string][] = [
  ["toutiao.com", "头条"], ["haokan.baidu.com", "好看视频"], ["yoojia.baidu.com", "百度有驾"], ["yoojia.com", "百度有驾"], ["baidu.com", "百度动态"],
  ["163.com", "网易"], ["uczzd.cn", "UC"], ["sohu.com", "搜狐"], ["sina.cn", "新浪"], ["sina.com.cn", "新浪"], ["weishi.qq.com", "腾讯微视"],
  ["kandianshare.html5.qq.com", "腾讯看点"], ["v.qq.com", "腾讯视频"], ["new.qq.com", "腾讯新闻"], ["xueqiu.com", "雪球"],
  ["panewslab.com", "PANews"], ["chaincatcher.com", "ChainCatcher"], ["theblockbeats.info", "BlockBeats"], ["techflowpost.com", "TechFlow"],
  ["marsbit.co", "火星财经"], ["odaily.news", "Odaily"], ["cointelegraph.com", "Cointelegraph"], ["theblock.co", "The Block"],
];
export function platformLabel(sourcePlatform: string, url: string | null, domain: string | null): string {
  if (sourcePlatform === "wechat") return url && /channels|finder/i.test(url) ? "微信视频号" : "微信公众号";
  if (PLATFORM_LABELS[sourcePlatform]) return PLATFORM_LABELS[sourcePlatform];
  const host = (domain || "").toLowerCase();
  return DOMAIN_LABELS.find(([d]) => host === d || host.endsWith(`.${d}`))?.[1] ?? (host || "网页");
}

export function authorLabel(name: string | null, followers: number | null): string | null {
  if (!name) return null;
  if (!followers) return name.slice(0, 200);
  const fans = followers >= 10_000 ? `${(followers / 10_000).toFixed(1).replace(/\.0$/, "")}万` : String(followers);
  return `${name.slice(0, 160)} · 粉丝${fans}`;
}

// ─── 收录 ───

type ArticleRow = {
  id: number; url: string; domain: string | null; title: string; content: string | null; summary: string | null; sourcePlatform: string;
  publishedAt: number | null; relevance: string | null; sentiment: number | null; authorName: string | null; authorFollowers: number | null; viewCount: number | null;
};
const ARTICLE_SQL = `SELECT id, url, domain, title, substr(contentMd, 1, 300) content, substr(analysisSummary, 1, 200) summary, sourcePlatform,
  publishedAt, relevance, sentimentScore sentiment, authorName, authorFollowers, viewCount FROM monitor_articles`;
const PAGE = 500;
/** Rows younger than this may still be waiting for their analysis; the next round takes them. */
export const SETTLE_MS = 10 * 60_000;
export const LOOKBACK_MS = 7 * DAY;

/** What a ledger line needs of a post, wherever it came from. */
export type EntrySource = Pick<ArticleRow, "url" | "domain" | "title" | "summary" | "sourcePlatform" | "publishedAt" | "sentiment" | "authorName" | "authorFollowers" | "viewCount">;
/** Numbered inside the statement: two rounds at once can neither share a number nor file a post twice. */
export function entryInsert(client: SpecialD1, slug: string, a: EntrySource, now: number): D1Stmt {
  return client.prepare(`INSERT INTO specialEntries (topicSlug, seq, title, platform, url, publishedAt, author, readCount, sentiment, summary,
      firstSeenDate, linkStatus, complained, complaintCount, evidenced, updatedAt)
    SELECT ?1, (SELECT COALESCE(MAX(seq), 0) + 1 FROM specialEntries WHERE topicSlug = ?1), ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'valid', 0, 0, 0, ?11
    WHERE NOT EXISTS (SELECT 1 FROM specialEntries WHERE topicSlug = ?1 AND url = ?4)`).bind(
    slug, a.title.slice(0, 1000), platformLabel(a.sourcePlatform, a.url, a.domain), a.url, a.publishedAt === null ? null : Number(a.publishedAt),
    authorLabel(a.authorName, a.authorFollowers), a.viewCount, a.sentiment, a.summary, day(now), now);
}

export type ActiveTopic = { slug: string; rule: SpecialRule; lastArticleId: number; establishedAt: number | null };

export async function activeTopics(client: SpecialD1): Promise<ActiveTopic[]> {
  const rows = await client.prepare(`SELECT slug, rule, lastArticleId, establishedAt FROM specialTopics WHERE status = 'active' AND rule IS NOT NULL`)
    .all<{ slug: string; rule: string | null; lastArticleId: number | null; establishedAt: number | null }>();
  return rows.results.flatMap(r => {
    const rule = parseRule(r.rule);
    return rule && r.lastArticleId !== null ? [{ slug: r.slug, rule, lastArticleId: Number(r.lastArticleId), establishedAt: r.establishedAt }] : [];
  });
}

/** "slug|post" of everything these topics hold already. */
export async function filedKeys(client: SpecialD1, topics: ActiveTopic[]): Promise<Set<string>> {
  const rows = await client.prepare(`SELECT topicSlug, url FROM specialEntries WHERE topicSlug IN (${topics.map(() => "?").join(", ")})`)
    .bind(...topics.map(t => t.slug)).all<{ topicSlug: string; url: string | null }>();
  return new Set(rows.results.flatMap(e => (postKey(e.url) ? [`${e.topicSlug}|${postKey(e.url)}`] : [])));
}

/** Adds every new matching article to its topics. Each topic keeps its own position, so a failed round is simply repeated. */
export async function collectSpecialEntries(client: SpecialD1, now = Date.now()): Promise<Record<string, number>> {
  const topics = await activeTopics(client);
  const added: Record<string, number> = {};
  if (!topics.length) return added;
  const marks = topics.map(() => "?").join(", ");
  const seen = await filedKeys(client, topics);
  let from = Math.min(...topics.map(t => t.lastArticleId));
  const settled = Math.floor((now - SETTLE_MS) / 1000);
  for (;;) {
    const page = (await client.prepare(`${ARTICLE_SQL} WHERE id > ? AND createdAt <= ? ORDER BY id LIMIT ${PAGE}`).bind(from, settled).all<ArticleRow>()).results;
    if (!page.length) break;
    const last = Number(page[page.length - 1].id);
    const stmts: D1Stmt[] = [];
    for (const a of [...page].sort((x, y) => Number(x.publishedAt ?? 0) - Number(y.publishedAt ?? 0))) {
      const published = a.publishedAt === null ? null : Number(a.publishedAt);
      for (const t of topicsFor(topics, a)) {
        if (Number(a.id) <= t.lastArticleId) continue;
        if (published !== null && published < (t.establishedAt ?? now) - LOOKBACK_MS) continue;
        const key = `${t.slug}|${postKey(a.url)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        added[t.slug] = (added[t.slug] ?? 0) + 1;
        stmts.push(entryInsert(client, t.slug, a, now));
      }
    }
    // Entries and the new position are written together: a round that dies halfway is redone, never skipped.
    stmts.push(client.prepare(`UPDATE specialTopics SET lastArticleId = ?, updatedAt = ? WHERE slug IN (${marks}) AND lastArticleId < ?`)
      .bind(last, now, ...topics.map(t => t.slug), last));
    await client.batch(stmts);
    for (const t of topics) t.lastArticleId = Math.max(t.lastArticleId, last);
    from = last;
    if (page.length < PAGE) break;
  }
  return added;
}

/** One round: collect, then log a review for every topic where something changed since its previous review. */
export async function runSpecialRound(client: SpecialD1, now = Date.now()) {
  const added = await collectSpecialEntries(client, now);
  const rows = await client.prepare(`SELECT t.slug, COUNT(e.seq) total,
      SUM(CASE WHEN e.deadAt > COALESCE((SELECT MAX(reviewedAt) FROM specialReviews r WHERE r.topicSlug = t.slug), 0) THEN 1 ELSE 0 END) dead
    FROM specialTopics t LEFT JOIN specialEntries e ON e.topicSlug = t.slug WHERE t.status = 'active' GROUP BY t.slug`)
    .all<{ slug: string; total: number; dead: number | null }>();
  const changed = rows.results.filter(r => (added[r.slug] ?? 0) > 0 || Number(r.dead ?? 0) > 0);
  if (changed.length) {
    await client.batch(changed.map(r => client.prepare(
      `INSERT INTO specialReviews (topicSlug, reviewedAt, added, newlyDead, total) VALUES (?, ?, ?, ?, ?) ON CONFLICT(topicSlug, reviewedAt) DO NOTHING`,
    ).bind(r.slug, now, added[r.slug] ?? 0, Number(r.dead ?? 0), Number(r.total))));
  }
  return { added, topics: rows.results.length };
}

/** How many stored posts of the last 7 days a rule would take (shown before a topic is opened). */
export async function previewRule(client: SpecialD1, rule: SpecialRule, now = Date.now()): Promise<{ count: number; samples: string[] }> {
  const samples: string[] = [];
  const keys = new Set<string>();
  let from = 0;
  for (;;) {
    const page = (await client.prepare(`${ARTICLE_SQL} WHERE publishedAt >= ? AND id > ? ORDER BY id LIMIT ${PAGE}`)
      .bind(now - LOOKBACK_MS, from).all<ArticleRow>()).results;
    for (const a of page) {
      const key = postKey(a.url) ?? String(a.id);
      if (!matchesRule(rule, a) || keys.has(key)) continue;
      keys.add(key);
      if (samples.length < 6) samples.push(a.title.slice(0, 80));
    }
    if (page.length < PAGE) return { count: keys.size, samples };
    from = Number(page[page.length - 1].id);
  }
}

// ─── 立项、归档、改关键词 ───

export async function establishTopic(client: SpecialD1, input: { name: string; rule: SpecialRule; eventKey?: string | null }, now = Date.now()) {
  if (input.eventKey) {
    const rows = await client.prepare(`SELECT slug, eventKeys FROM specialTopics WHERE eventKeys IS NOT NULL`).all<{ slug: string; eventKeys: string }>();
    const taken = rows.results.find(r => { try { return (JSON.parse(r.eventKeys) as string[]).includes(input.eventKey!); } catch { return false; } });
    if (taken) return { slug: taken.slug, created: false, added: 0 };
  }
  const slug = `t-${now.toString(36)}`;
  // Start just before the last 7 days of stored posts.
  const start = await client.prepare(`SELECT MIN(id) id FROM monitor_articles WHERE createdAt >= ?`).bind(Math.floor((now - LOOKBACK_MS) / 1000)).first<{ id: number | null }>();
  await client.prepare(`INSERT INTO specialTopics (slug, name, establishedAt, status, eventKeys, rule, lastArticleId, createdAt, updatedAt)
    VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`)
    .bind(slug, input.name, now, JSON.stringify(input.eventKey ? [input.eventKey] : []), JSON.stringify(input.rule), Math.max(0, Number(start?.id ?? 1) - 1), now, now).run();
  const { added } = await runSpecialRound(client, now);
  return { slug, created: true, added: added[slug] ?? 0 };
}

export async function setTopicStatus(client: SpecialD1, slug: string, status: "active" | "archived", now = Date.now()) {
  // A reopened topic continues where it stopped, at most 7 days back: a short pause leaves no gap, archived weeks are not pulled in.
  const r = status === "archived"
    ? await client.prepare(`UPDATE specialTopics SET status = 'archived', updatedAt = ? WHERE slug = ?`).bind(now, slug).run()
    : await client.prepare(`UPDATE specialTopics SET status = 'active', lastArticleId = MAX(COALESCE(lastArticleId, 0),
        COALESCE((SELECT MIN(id) - 1 FROM monitor_articles WHERE createdAt >= ?), (SELECT MAX(id) FROM monitor_articles), 0)), updatedAt = ? WHERE slug = ? AND status != 'active'`)
      .bind(Math.floor((now - LOOKBACK_MS) / 1000), now, slug).run();
  return { changed: (r.meta?.changes ?? 0) > 0 };
}

/** Changes only the words; sentiment and catch-all settings stay as they are. */
export async function updateTopicWords(client: SpecialD1, slug: string, all: string[][], now = Date.now()) {
  const row = await client.prepare(`SELECT rule, lastArticleId FROM specialTopics WHERE slug = ?`).bind(slug).first<{ rule: string | null; lastArticleId: number | null }>();
  if (!row) return { changed: false };
  const rule: SpecialRule = { ...(parseRule(row.rule) ?? {}), all };
  await client.prepare(`UPDATE specialTopics SET rule = ?, lastArticleId = COALESCE(lastArticleId, (SELECT MAX(id) FROM monitor_articles)), updatedAt = ? WHERE slug = ?`)
    .bind(JSON.stringify(rule), now, slug).run();
  return { changed: true };
}

// ─── 本机任务：截图取证与失效复查 ───

export const MAX_SHOT_TRIES = 3;
const RECENT_CHECK_MS = 20 * 3_600_000;
const OLD_CHECK_MS = 7 * DAY;

export type SpecialTask = { url: string; platform: string; shot: boolean; /** Also send the post's full text. */ text?: boolean };
const TEXT_PLATFORMS = "'微博', '头条'";
const MAX_TEXT_TRIES = 3;

/** New posts to photograph first, then the links that have waited longest for a check (still without a picture: try again). */
export async function listSpecialTasks(client: SpecialD1, limit: number, now = Date.now(), /** Only what these topics still miss, no re-checks. */ rush?: string[]): Promise<SpecialTask[]> {
  const within = rush ? ` AND t.slug IN (${rush.map(s => `'${s.replace(/[^\w-]/g, "")}'`).join(", ")})` : "";
  const base = `FROM specialEntries e JOIN specialTopics t ON t.slug = e.topicSlug AND t.status = 'active'
    WHERE e.url IS NOT NULL AND e.url != '' AND e.linkStatus = 'valid'${within}`;
  const shots = await client.prepare(`SELECT e.url, MIN(e.platform) platform ${base} AND (e.evidenced = 0 OR e.screenshotFile LIKE '%-r.jpg') AND COALESCE(e.shotTries, 0) < ?
      AND COALESCE(e.checkedAt, 0) < ? GROUP BY e.url ORDER BY MAX(COALESCE(e.publishedAt, 0)) DESC LIMIT ?`)
    .bind(MAX_SHOT_TRIES, now - 3_600_000, limit).all<{ url: string; platform: string }>();
  // 微博/头条 posts whose full text the complaint review still needs.
  const [posts, read] = await Promise.all([
    client.prepare(`SELECT e.url, MIN(e.platform) platform, MAX(e.evidenced) evidenced ${base} AND e.platform IN (${TEXT_PLATFORMS}) GROUP BY e.url ORDER BY MAX(COALESCE(e.publishedAt, 0)) DESC`)
      .all<{ url: string; platform: string; evidenced: number }>(),
    client.prepare(`SELECT postKey FROM specialPostTexts WHERE text != '' OR tries >= ? OR readAt > ?`).bind(MAX_TEXT_TRIES, now - 3_600_000).all<{ postKey: string }>(),
  ]);
  const done = new Set(read.results.map(r => r.postKey));
  const unread = posts.results.filter(p => !done.has(postKey(p.url)!) && done.add(postKey(p.url)!));
  const wanted = new Set(unread.map(p => p.url));
  const tasks: SpecialTask[] = shots.results.map(r => ({ url: r.url, platform: r.platform, shot: true, ...(wanted.has(r.url) ? { text: true } : {}) }));
  const listed = new Set(tasks.map(t => t.url));
  for (const p of unread) if (tasks.length < limit && !listed.has(p.url)) tasks.push({ url: p.url, platform: p.platform, shot: !p.evidenced, text: true });
  if (!rush && tasks.length < limit) {
    const checks = await client.prepare(`SELECT e.url, MIN(e.platform) platform, MAX(e.evidenced) evidenced ${base} AND (e.evidenced = 1 OR COALESCE(e.shotTries, 0) >= ?)
        AND COALESCE(e.checkedAt, 0) < CASE WHEN e.publishedAt >= ? THEN ? ELSE ? END
        GROUP BY e.url ORDER BY MIN(COALESCE(e.checkedAt, 0)), MAX(COALESCE(e.publishedAt, 0)) DESC LIMIT ?`)
      .bind(MAX_SHOT_TRIES, now - 7 * DAY, now - RECENT_CHECK_MS, now - OLD_CHECK_MS, limit - tasks.length).all<{ url: string; platform: string; evidenced: number }>();
    const have = new Set(tasks.map(t => t.url));
    for (const r of checks.results) if (!have.has(r.url)) tasks.push({ url: r.url, platform: r.platform, shot: !r.evidenced });
  }
  return tasks;
}

/**
 * ok: the post is there. gone: the page itself says it was deleted. missing: a bare 404 (believed the second time).
 * wall: login or verification page. error: did not load. A wall or an error never marks a post dead.
 * record: a picture of 百分点's record of the post; says nothing about the link.
 */
export type SpecialResult = { url: string; status: "ok" | "gone" | "missing" | "wall" | "error" | "record"; shot: boolean };

export function parseSpecialResult(header: string | null): SpecialResult {
  const v = JSON.parse(decodeURIComponent(header || "")) as Record<string, unknown>;
  if (typeof v.url !== "string" || !/^https?:\/\//.test(v.url) || v.url.length > 2048) throw new Error("Invalid url");
  if (typeof v.status !== "string" || !["ok", "gone", "missing", "wall", "error", "record"].includes(v.status)) throw new Error("Invalid status");
  return { url: v.url, status: v.status as SpecialResult["status"], shot: v.shot === true };
}

/** -r marks a picture of 百分点's own record of the post, taken where the site itself asks for a human. */
export const shotFile = (url: string, now: number, record = false) =>
  `${new Date(now + BJ).toISOString().slice(0, 16).replace(/[-:T]/g, "")}-${createHash("sha256").update(url).digest("hex").slice(0, 24)}${record ? "-r" : ""}.jpg`;
export const SHOT_NAME = /^\d{12}-[0-9a-f]{24}(-r)?\.jpg$/;
const ORIGINAL = "evidenced = 1 AND COALESCE(screenshotFile, '') NOT LIKE '%-r.jpg'";

export type MissingShot = { url: string; platform: string; title: string; author: string | null; publishedAt: number };

/** Posts the signed-out browser could not photograph: the Mac takes 百分点's record of them instead. 微博/头条/X usually open on a later try. */
export async function listMissingShots(client: SpecialD1, limit = 200): Promise<MissingShot[]> {
  const rows = await client.prepare(`SELECT e.url, MIN(e.platform) platform, MIN(e.title) title, MAX(e.author) author, MAX(e.publishedAt) publishedAt
      FROM specialEntries e JOIN specialTopics t ON t.slug = e.topicSlug AND t.status = 'active'
      WHERE e.url IS NOT NULL AND e.url != '' AND e.linkStatus = 'valid' AND e.evidenced = 0 AND e.publishedAt > 0
        AND COALESCE(e.shotTries, 0) >= CASE WHEN e.platform IN ('微博', '头条', 'X') THEN ${MAX_SHOT_TRIES} ELSE 1 END
      GROUP BY e.url ORDER BY MAX(e.publishedAt) DESC LIMIT ?`).bind(limit).all<MissingShot>();
  return rows.results;
}

/** Applies one result to every entry of that post, in all topics. `file` is the stored screenshot, if one came along. */
export async function saveSpecialResult(client: SpecialD1, r: SpecialResult, file: string | null, now = Date.now()) {
  if (r.status === "record") {
    const res = file ? await client.prepare(`UPDATE specialEntries SET screenshotUrl = ?, screenshotFile = ?, evidenced = 1, updatedAt = ? WHERE url = ? AND evidenced = 0`)
      .bind(`/api/special/shot/${file}`, file, now, r.url).run() : null;
    return { updated: res?.meta?.changes ?? 0 };
  }
  const sets = ["checkedAt = ?", "updatedAt = ?"];
  const args: unknown[] = [now, now];
  if (r.status === "ok") sets.push("deadHits = 0");
  if (r.status === "gone" || r.status === "missing") {
    const dead = r.status === "gone" ? "1" : "COALESCE(deadHits, 0) >= 1";
    sets.push(`linkStatus = CASE WHEN ${dead} THEN 'dead' ELSE linkStatus END`, `deadFoundAt = CASE WHEN ${dead} THEN ? ELSE deadFoundAt END`,
      `deadAt = CASE WHEN ${dead} THEN ? ELSE deadAt END`, "deadHits = COALESCE(deadHits, 0) + 1");
    args.push(day(now), now);
  }
  // The deleted-post page counts as evidence too, but never replaces a picture of the post; the post itself replaces 百分点's record.
  if (file && (r.status === "ok" || r.status === "gone")) {
    const keep = r.status === "ok" ? ORIGINAL : "evidenced = 1";
    sets.push(`screenshotUrl = CASE WHEN ${keep} THEN screenshotUrl ELSE ? END`, `screenshotFile = CASE WHEN ${keep} THEN screenshotFile ELSE ? END`, "evidenced = 1");
    args.push(`/api/special/shot/${file}`, file);
  } else {
    sets.push(`shotTries = CASE WHEN ${ORIGINAL} THEN shotTries ELSE COALESCE(shotTries, 0) + 1 END`);
  }
  const res = await client.prepare(`UPDATE specialEntries SET ${sets.join(", ")} WHERE url = ? AND linkStatus = 'valid'`).bind(...args, r.url).run();
  return { updated: res.meta?.changes ?? 0 };
}
