// 专项处置的直接收录：总库会丢掉“与孙宇晨无关”的帖子，并把相近的转发合并成一条；专项里只要含有关键词，每条都要留。
// 另外给本机采集器提供各专项自己的微博搜索词。
import { getDb } from "./db";
import { domainOf, log } from "./monitor/util";
import { metricsColumns } from "./monitor/signals";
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

// ─── 微博搜索词 ───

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
