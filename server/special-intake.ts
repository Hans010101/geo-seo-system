// 专项处置的直接收录：总库会丢掉“与孙宇晨无关”的帖子，并把相近的转发合并成一条；专项里只要含有关键词，每条都要留。
// 另外给本机采集器提供各专项自己的搜索词（微博、贴吧、B站、小红书）和筛选词（百分点），并用专项关键词直接搜 X。
import { getDb } from "./db";
import { domainOf, log } from "./monitor/util";
import { metricsColumns } from "./monitor/signals";
import { addQueuedXUsage, readBudget } from "./monitor/budget";
import { searchX } from "./monitor/sources/x-source";
import type { DiscoveredPost } from "./monitor/sources/types";
import { activeTopics, entryInsert, filedKeys, LOOKBACK_MS, matchesRule, postKey, type EntrySource, type SpecialD1, type SpecialRule } from "./special-auto";

export type IntakePost = EntrySource & { content: string };

export function intakePost(
  post: DiscoveredPost, title: string, content: string, publishedAt: number, analysis?: { sentimentScore: number; summary: string } | null,
): IntakePost {
  const m = metricsColumns(post.metrics, post.author);
  return {
    url: post.url, domain: domainOf(post.url) || null, title: title || content.slice(0, 80), content: content.slice(0, 300), sourcePlatform: post.sourcePlatform, publishedAt,
    sentiment: analysis?.sentimentScore ?? null, summary: analysis?.summary?.slice(0, 200) ?? null,
    authorName: m.authorName ?? null, authorFollowers: m.authorFollowers ?? null, viewCount: m.viewCount ?? null,
  };
}

/** Others share a name like 曾颖: without the analysis, a post must also name the monitored person or brand itself. */
const NAMED = /孙宇晨|孫宇晨|孙割|孫割|孙哥|孫哥|孙学|justin\s?sun|sunyuchen|波场|波場|火币|火幣|\b(?:tron|trx|htx)\b/i;
export const namesSubject = (post: { title: string; content: string }) => NAMED.test(`${post.title} ${post.content}`);

/** Files each post into every open topic whose words it contains. The catch-all topic takes only what the analysis kept. */
export async function fileTopicPosts(client: SpecialD1, posts: IntakePost[], now = Date.now()): Promise<Record<string, number>> {
  const topics = (await activeTopics(client)).filter(t => !t.rule.residual);
  const hits = posts.flatMap(a => topics
    .filter(t => matchesRule(t.rule, { title: a.title, content: a.content, sentiment: a.sentiment, relevance: null })
      && Number(a.publishedAt) >= (t.establishedAt ?? now) - LOOKBACK_MS)
    .map(t => ({ a, t })));
  const added: Record<string, number> = {};
  if (!hits.length) return added;
  const seen = await filedKeys(client, Array.from(new Set(hits.map(h => h.t))));
  const stmts = [];
  for (const { a, t } of hits.sort((x, y) => Number(x.a.publishedAt) - Number(y.a.publishedAt))) {
    const key = `${t.slug}|${postKey(a.url)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    added[t.slug] = (added[t.slug] ?? 0) + 1;
    stmts.push(entryInsert(client, t.slug, a, now));
  }
  if (stmts.length) await client.batch(stmts);
  return added;
}

/** A post the monitor does not store itself. A failure here must never fail the collection. */
export async function filePassedOver(
  post: DiscoveredPost, item: { normUrl: string; publishedAt: number }, title: string, content: string, analysis?: { sentimentScore: number; summary: string } | null,
) {
  try {
    const database = await getDb();
    if (!database) return;
    const client = (database as unknown as { $client: SpecialD1 }).$client;
    const entry = intakePost({ ...post, url: item.normUrl.slice(0, 768) }, title, content, item.publishedAt, analysis);
    // A copy repeats a stored post; one judged irrelevant has to name the subject.
    if (!analysis || namesSubject(entry)) await fileTopicPosts(client, [entry]);
  } catch (e) {
    log.warn(`special intake failed ${post.url}: ${String((e as Error)?.message || e).slice(0, 160)}`);
  }
}

// ─── 搜索词 ───

const MAX_QUERIES = 12;
const simplified = (word: string) => word.replace(/孫/g, "孙").replace(/穎/g, "颖");

/**
 * One word of every group, the topic's first words first. 微博 finds simplified and traditional alike, so one spelling is enough.
 * A search that does not name the subject brings other people of the same name, so 孙宇晨 or 孙割 is added where a topic has no such word.
 * 微博 misses some reposts when a phrase is combined with a name, so up to three distinctive phrases are searched alone as well.
 */
export function topicQueries(rule: SpecialRule): string[] {
  const combos = rule.all.map(group => Array.from(new Set(group.map(simplified))))
    .reduce<{ words: string[]; rank: number }[]>((all, group) => all.flatMap(c => group.map((w, i) => ({ words: [...c.words, w], rank: c.rank + i }))), [{ words: [], rank: 0 }]);
  const named = combos.filter(c => NAMED.test(c.words.join(" ")));
  const list = named.length ? named : combos.flatMap(c => ["孙宇晨", "孙割"].map((w, i) => ({ words: [w, ...c.words], rank: c.rank + i })));
  const phrases = (rule.all.length > 1 ? rule.all.flat() : []).filter(w => /^\p{Script=Han}{4,}$/u.test(w) && !NAMED.test(w)).slice(0, 3)
    .map((w, i) => ({ words: [w], rank: i + 0.5 }));
  return Array.from(new Set([...list, ...phrases].sort((a, b) => a.rank - b.rank).map(c => c.words.join(" ")))).slice(0, MAX_QUERIES);
}

/** Every open topic's searches, each topic's best ones first. The Mac takes those it has not searched for the longest time. */
export async function listTopicQueries(client: SpecialD1): Promise<string[]> {
  const lists = (await activeTopics(client)).filter(t => !t.rule.residual).map(t => topicQueries(t.rule));
  return Array.from(new Set(Array.from({ length: MAX_QUERIES }, (_, i) => lists.flatMap(l => (l[i] ? [l[i]] : []))).flat()));
}

/** Every open topic's word groups. 百分点 already holds the posts, so the Mac only has to pick out the matching ones. */
export async function listTopicRules(client: SpecialD1): Promise<string[][][]> {
  return (await activeTopics(client)).filter(t => !t.rule.residual).map(t => t.rule.all);
}

// ─── X ───

const X_STATE_KEY = "special_x_searched";
/** X refuses longer queries at 512 characters; since_time takes about 25. */
const X_QUERY_MAX = 470;
const X_OVERLAP_MS = 20 * 60_000;
const X_PAGES = 5;
const X_NAMES = ["孙宇晨", "孙割", "孙哥", "justin sun"];

/** One topic as an X query: a word of every group, and the subject's name where no group has it. */
export function topicXQuery(rule: SpecialRule): string {
  const groups = (rule.all.some(g => g.every(w => NAMED.test(w))) ? rule.all : [...rule.all, X_NAMES]).map(g => g.map(w => `"${w.replace(/"/g, "")}"`));
  const query = () => groups.map(g => `(${g.join(" OR ")})`).join(" ");
  while (query().length > X_QUERY_MAX && groups.some(g => g.length > 1)) groups.reduce((a, b) => (b.length > a.length ? b : a)).pop();
  return query();
}

/**
 * Searches X with the topics' own words and files what it finds. Each call costs the same whatever it returns, so topics
 * share one; a topic not searched before looks back 7 days on its own. Never throws: the round goes on without it.
 */
export async function searchTopicsOnX(client: SpecialD1, now = Date.now(), search = searchX): Promise<{ searches: number; found: number; added: number; error?: string }> {
  const stats: { searches: number; found: number; added: number; error?: string } = { searches: 0, found: 0, added: 0 };
  try {
    const topics = (await activeTopics(client)).filter(t => !t.rule.residual).map(t => topicXQuery(t.rule)).filter(q => q.length <= X_QUERY_MAX);
    if (!topics.length) return stats;
    const row = await client.prepare("SELECT configValue FROM sysConfigs WHERE configKey = ?").bind(X_STATE_KEY).first<{ configValue: string }>();
    let stored: Record<string, number> = {};
    try { stored = JSON.parse(row?.configValue || "{}") as Record<string, number>; } catch { /* start afresh */ }
    const searched = Object.fromEntries(Object.entries(stored).filter(([q]) => topics.includes(q)));
    const batches: string[][] = topics.filter(q => !searched[q]).map(q => [q]);
    let shared: string[] = [];
    for (const q of topics.filter(t => searched[t])) {
      if (shared.length && `(${[...shared, q].join(") OR (")})`.length > X_QUERY_MAX) { batches.push(shared); shared = []; }
      shared.push(q);
    }
    if (shared.length) batches.push(shared);
    for (const batch of batches) {
      const { x } = await readBudget();
      if (x.used >= x.limit) { stats.error = "X 本月采集额度已用完"; break; }
      const since = Math.max(now - LOOKBACK_MS, Math.min(...batch.map(q => (searched[q] ?? 0) - X_OVERLAP_MS)));
      try {
        const { posts, pulled } = await search(batch.length > 1 ? `(${batch.join(") OR (")})` : batch[0], since, X_PAGES);
        stats.searches++;
        stats.found += posts.length;
        await addQueuedXUsage(pulled);
        const added = await fileTopicPosts(client, posts.map(p => intakePost(p, p.title, p.fullContent ?? "", Number(p.publishedAt))).filter(namesSubject), now);
        stats.added += Object.values(added).reduce((a, b) => a + b, 0);
        for (const q of batch) searched[q] = now;
      } catch (e) { stats.error = String((e as Error)?.message || e).slice(0, 160); } // not marked: the next round covers this window too
    }
    await client.prepare(`INSERT INTO sysConfigs (configKey, configValue, updatedAt) VALUES (?, ?, ?)
      ON CONFLICT(configKey) DO UPDATE SET configValue = excluded.configValue, updatedAt = excluded.updatedAt`)
      .bind(X_STATE_KEY, JSON.stringify(searched), Math.floor(now / 1000)).run();
  } catch (e) { stats.error = String((e as Error)?.message || e).slice(0, 160); }
  return stats;
}

const wordsOf = (text: string) => text.replace(/@\w+|https?:\/\/\S+|[^\p{L}\p{N}]/gu, "").toLowerCase();

/** X posts that were put in the ledger without a link cannot be photographed: looks the link up once by account, day and wording. */
export async function findXLinks(client: SpecialD1, now = Date.now(), search = searchX, limit = 5): Promise<number> {
  const rows = (await client.prepare(`SELECT e.topicSlug, e.seq, e.title, e.author, e.publishedAt FROM specialEntries e
      JOIN specialTopics t ON t.slug = e.topicSlug AND t.status = 'active'
      WHERE e.platform = 'X' AND COALESCE(e.url, '') = '' AND e.linkStatus = 'valid' AND e.evidenced = 0 AND COALESCE(e.shotTries, 0) = 0 AND e.publishedAt > 0
      LIMIT ?`).bind(limit).all<{ topicSlug: string; seq: number; title: string; author: string | null; publishedAt: number }>()).results;
  let found = 0;
  for (const r of rows) {
    const { x } = await readBudget();
    if (x.used >= x.limit) break;
    const handle = /@(\w{2,15})/.exec(`${r.author ?? ""} ${r.title}`)?.[1] ?? /^\w{2,15}$/.exec(r.author ?? "")?.[0];
    const words = wordsOf(r.title).replace(handle ? handle.toLowerCase() : "", "").slice(0, 12);
    let url: string | undefined;
    if (handle && words.length >= 6) {
      const { posts, pulled } = await search(`from:${handle} until_time:${Math.floor((r.publishedAt + 36 * 3_600_000) / 1000)}`, r.publishedAt - 36 * 3_600_000, 2);
      await addQueuedXUsage(pulled);
      url = posts.find(p => wordsOf(`${p.title} ${p.fullContent ?? ""}`).includes(words))?.url;
    }
    const taken = url ? await client.prepare("SELECT 1 FROM specialEntries WHERE topicSlug = ? AND url = ?").bind(r.topicSlug, url).first() : null;
    const set = url && !taken;
    await client.prepare(`UPDATE specialEntries SET ${set ? "url = ?" : "shotTries = COALESCE(?, 1)"}, updatedAt = ? WHERE topicSlug = ? AND seq = ?`)
      .bind(set ? url : null, now, r.topicSlug, r.seq).run();
    if (set) found++;
  }
  return found;
}
