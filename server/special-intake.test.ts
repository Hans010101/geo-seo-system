import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { collectSpecialEntries, type SpecialD1 } from "./special-auto";

const h = vi.hoisted(() => ({ client: null as unknown }));
const budget = vi.hoisted(() => ({ used: 0, limit: 1000 }));
vi.mock("./db", () => ({ getDb: async () => (h.client ? { $client: h.client } : null) }));
vi.mock("./monitor/budget", async original => ({ ...(await original<object>()), readBudget: async () => ({ x: budget }), addQueuedXUsage: async (n: number) => { budget.used += n; } }));
import { filePassedOver, fileTopicPosts, findXLinks, intakePost, listTopicQueries, listTopicRules, namesSubject, searchTopicsOnX, topicQueries, topicXQuery } from "./special-intake";
import { parseTopicPosts } from "../workers/agent-reach-ingest";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const NOW = Date.UTC(2027, 0, 1, 7);
const HOUR = 3_600_000;
const RULES: Record<string, object> = {
  repost: { all: [["孙割", "孙哥"], ["讨好人格"]] },
  zeng: { all: [["曾颖", "曾穎"]] },
  rest: { all: [["孙割", "孙哥"]], residual: true },
};

function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("scripts/special-topics.sql", "utf8"));
  db.exec(`CREATE TABLE monitor_articles (id INTEGER PRIMARY KEY, url TEXT, domain TEXT, title TEXT, contentMd TEXT, analysisSummary TEXT, sourcePlatform TEXT,
    publishedAt INTEGER, relevance TEXT, sentimentScore INTEGER, authorName TEXT, authorFollowers INTEGER, viewCount INTEGER, createdAt INTEGER)`);
  db.exec(readFileSync("scripts/special-topics-auto.sql", "utf8"));
  for (const [slug, rule] of Object.entries({ ...RULES, closed: RULES.repost })) {
    db.prepare("INSERT INTO specialTopics (slug, name, establishedAt, status, rule, lastArticleId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 0, 1, 1)")
      .run(slug, slug, NOW, slug === "closed" ? "archived" : "active", JSON.stringify(rule));
  }
  const stmt = (sql: string, args: unknown[] = []): any => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  const client = { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => { for (const s of list) await s.run(); return []; } } as unknown as SpecialD1;
  h.client = client;
  return { db, client, entries: () => db.prepare("SELECT topicSlug slug, seq, url, platform, author FROM specialEntries ORDER BY topicSlug, seq").all() };
}

const post = (id: string, text: string, hoursAgo = 2) => ({
  url: `https://m.weibo.cn/detail/${id}`, title: text.slice(0, 40), contentSnippet: text, publishedAt: NOW - hoursAgo * HOUR,
  sourceName: "local_browser", sourcePlatform: "weibo", metrics: { authorName: "某人" },
}) as Parameters<typeof intakePost>[0];
const entry = (id: string, text: string, hoursAgo = 2) => intakePost(post(id, text, hoursAgo), text, text, NOW - hoursAgo * HOUR);

describe("posts filed straight into the topics", () => {
  it("takes every post with the topic's words once, within 7 days, in open topics only", async () => {
    const { client, entries } = makeDb();
    const posts = [entry("5382356143967053", "孙哥有点可爱了//学习孙割，不做讨好人格"), entry("5381605447172443", "合理。//学习孙割，不做讨好人格", 60),
      entry("5370000000000001", "学习孙割，不做讨好人格", 9 * 24), entry("5370000000000002", "不做讨好人格")];
    expect(await fileTopicPosts(client, posts, NOW)).toEqual({ repost: 2 });
    expect(await fileTopicPosts(client, posts, NOW)).toEqual({});
    expect(entries()).toEqual([
      { slug: "repost", seq: 1, url: "https://m.weibo.cn/detail/5381605447172443", platform: "微博", author: "某人" },
      { slug: "repost", seq: 2, url: "https://m.weibo.cn/detail/5382356143967053", platform: "微博", author: "某人" },
    ]);
  });

  it("does not file a post again when the monitor stores it later under its other address", async () => {
    const { db, client, entries } = makeDb();
    await fileTopicPosts(client, [entry("5382134888139585", "学习孙割，不做讨好人格")], NOW);
    db.prepare("INSERT INTO monitor_articles (id, url, title, sourcePlatform, publishedAt, relevance, createdAt) VALUES (1, 'https://weibo.com/1610658835/RysHCy9tD', '学习孙割，不做讨好人格', 'weibo', ?, 'high', 1)").run(NOW - HOUR);
    await collectSpecialEntries(client, NOW);
    expect(entries().filter((e: { slug: string }) => e.slug === "repost")).toHaveLength(1);
  });

  it("keeps what the monitor passes over, but not other people of the same name", async () => {
    const { entries } = makeDb();
    const pass = (id: string, text: string, analysis?: { sentimentScore: number; summary: string }) =>
      filePassedOver(post(id, text), { normUrl: `https://m.weibo.cn/detail/${id}`, publishedAt: NOW - HOUR }, text, text, analysis);
    const irrelevant = { sentimentScore: 3, summary: "无关" };
    await pass("5382000000000001", "什么时候能有孙哥这精神状态，不做讨好人格", irrelevant);
    await pass("5382000000000002", "排球运动员曾颖今天复出", irrelevant);
    await pass("5382000000000003", "曾颖回应孙宇晨", irrelevant);
    await pass("5382000000000004", "曾颖的长文，转一份"); // a copy of a stored post
    expect(entries().map((e: { slug: string; url: string }) => `${e.slug} ${e.url.slice(-1)}`)).toEqual(["repost 1", "zeng 3", "zeng 4"]);
  });

  it("never fails the collection", async () => {
    h.client = { prepare: () => { throw new Error("down"); } };
    await expect(filePassedOver(post("1", "孙割 讨好人格"), { normUrl: "https://m.weibo.cn/detail/1", publishedAt: NOW }, "t", "孙割 讨好人格")).resolves.toBeUndefined();
  });
});

describe("the topics' own searches", () => {
  it("combines one word of every group and always names the subject", () => {
    expect(topicQueries({ all: [["孙割", "孙哥"], ["讨好人格", "学术状态帝"]] })).toEqual(["孙割 讨好人格", "讨好人格", "孙割 学术状态帝", "孙哥 讨好人格", "学术状态帝", "孙哥 学术状态帝"]);
    expect(topicQueries({ all: [["曾颖", "曾穎"]] })).toEqual(["孙宇晨 曾颖", "孙割 曾颖"]);
    expect(topicQueries({ all: [["景甜"], ["孙宇晨", "孫宇晨", "曾颖"]] })).toEqual(["景甜 孙宇晨"]);
    expect(topicQueries({ all: [Array.from({ length: 9 }, (_, i) => `孙割${i}`), Array.from({ length: 9 }, (_, i) => `词${i}`)] })).toHaveLength(12);
  });

  it("lists every open topic's best search first", async () => {
    expect(await listTopicQueries(makeDb().client)).toEqual(["孙割 讨好人格", "孙宇晨 曾颖", "讨好人格", "孙割 曾颖", "孙哥 讨好人格"]);
  });

  it("gives the Mac the word groups for picking posts out of 百分点", async () => {
    expect(await listTopicRules(makeDb().client)).toEqual([RULES.repost, RULES.zeng].map(r => (r as { all: string[][] }).all));
  });

  it("takes the other platforms' posts as well, without reading 百分点's platform label as a word", async () => {
    const { client, entries } = makeDb();
    const raw = (channel: string, url: string, text: string, more = {}) => ({ channel, url, title: "一条帖子", text, publishedAt: NOW - 50 * HOUR, access: "public", completenessVerified: false, collector: "local_browser", ...more });
    const posts = parseTopicPosts({ posts: [
      raw("tieba", "https://tieba.baidu.com/p/9123456789", "孙割不做讨好人格"), raw("bilibili", "https://www.bilibili.com/video/BV1xx411c7mD", "孙割不做讨好人格"),
      raw("xiaohongshu", "https://www.xiaohongshu.com/explore/6b372c330000000028023218", "孙割不做讨好人格"),
      raw("percent", "https://www.douyin.com/share/video/7725747756224228069", "孙割不做讨好人格", { platform: "douyin" }),
      raw("percent", "https://mp.weixin.qq.com/s/abc", "【讨好人格】孙割的新年计划", { platform: "wechat" }), raw("reddit", "https://www.reddit.com/r/a/comments/abc/", "孙割不做讨好人格".repeat(8)),
    ] }, NOW);
    expect(posts.map(p => p.sourcePlatform)).toEqual(["tieba", "bilibili", "xiaohongshu", "douyin", "wechat"]);
    expect(await fileTopicPosts(client, posts, NOW)).toEqual({ repost: 4 });
    expect(entries().map((e: { platform: string }) => e.platform).sort()).toEqual(["B站", "小红书", "抖音", "百度贴吧"].sort());
  });

  it("accepts older 微博 posts and skips broken ones", () => {
    const raw = (url: string, hoursAgo: number) => ({ channel: "weibo", url, title: "t", text: "学习孙割，不做讨好人格", publishedAt: NOW - hoursAgo * HOUR, access: "public", completenessVerified: false, collector: "local_browser" });
    const posts = parseTopicPosts({ posts: [raw("https://m.weibo.cn/detail/5381605447172443", 90), raw("https://evil.example.org/1", 1), null] }, NOW);
    expect(posts.map(p => p.url)).toEqual(["https://m.weibo.cn/detail/5381605447172443"]);
    expect(namesSubject(posts[0])).toBe(true);
    expect(() => parseTopicPosts({ posts: [] }, NOW)).toThrow();
  });
});

describe("searching X with the topics' words", () => {
  const tweet = (id: string, text: string) => ({ ...post(id, text), url: `https://x.com/someone/status/${id}`, fullContent: text, sourcePlatform: "x" });

  it("names the subject where the topic does not, and stays within X's length limit", () => {
    expect(topicXQuery(RULES.repost as never)).toBe('("孙割" OR "孙哥") ("讨好人格")');
    expect(topicXQuery(RULES.zeng as never)).toBe('("曾颖" OR "曾穎") ("孙宇晨" OR "孙割" OR "孙哥" OR "justin sun")');
    expect(topicXQuery({ all: [["孙割"], Array.from({ length: 90 }, (_, i) => `关键词${i}`)] }).length).toBeLessThanOrEqual(470);
  });

  it("looks back 7 days for a new topic, then searches all topics in one call", async () => {
    budget.used = 0;
    const { db, client, entries } = makeDb();
    db.exec("CREATE TABLE sysConfigs (configKey TEXT PRIMARY KEY, configValue TEXT, updatedAt INTEGER)");
    const calls: [string, number][] = [];
    const search = async (query: string, since: number) => {
      calls.push([query, since]);
      return { posts: query.startsWith('("孙割"') ? [tweet("2061000000000000001", "学习孙割，不做讨好人格"), tweet("2061000000000000002", "孙割今天又来了")] : [], pulled: 20 };
    };
    expect(await searchTopicsOnX(client, NOW, search as never)).toEqual({ searches: 2, found: 2, added: 1 });
    expect(calls.map(c => c[1])).toEqual([NOW - 7 * 24 * HOUR, NOW - 7 * 24 * HOUR]);
    expect(entries().map((e: { platform: string }) => e.platform)).toEqual(["X"]);
    calls.length = 0;
    await searchTopicsOnX(client, NOW + HOUR, search as never);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toContain(") OR (");
    expect(calls[0][1]).toBe(NOW - 20 * 60_000);
    expect(budget.used).toBe(60);
  });

  it("searches a failed window again and stops at the monthly limit", async () => {
    budget.used = 0;
    const { db, client } = makeDb();
    db.exec("CREATE TABLE sysConfigs (configKey TEXT PRIMARY KEY, configValue TEXT, updatedAt INTEGER)");
    expect((await searchTopicsOnX(client, NOW, (async () => { throw new Error("down"); }) as never)).error).toBe("down");
    const calls: number[] = [];
    await searchTopicsOnX(client, NOW + HOUR, (async (_q: string, since: number) => { calls.push(since); return { posts: [], pulled: 0 }; }) as never);
    expect(calls).toEqual([NOW + HOUR - 7 * 24 * HOUR, NOW + HOUR - 7 * 24 * HOUR]);
    budget.used = 1000;
    expect(await searchTopicsOnX(client, NOW + 2 * HOUR, search0 as never)).toMatchObject({ searches: 0, error: "X 本月采集额度已用完" });
  });
});

describe("X posts without a link", () => {
  it("finds the link by account and wording, and gives up after one look", async () => {
    budget.used = 0;
    const { db, client } = makeDb();
    const add = db.prepare("INSERT INTO specialEntries (topicSlug, seq, title, platform, publishedAt, updatedAt) VALUES ('zeng', ?, ?, 'X', ?, 1)");
    add.run(1, "@colin199: @zengying1107 那你当孙割是煞笔，曾颖想上去捞好处？", NOW - HOUR);
    add.run(2, "@nobody_x: 曾颖说的这一条已经找不到了", NOW - HOUR);
    const asked: string[] = [];
    const search = async (query: string) => {
      asked.push(query);
      return { posts: [{ url: "https://x.com/colin199/status/1", title: "别的", fullContent: "别的帖子" },
        { url: "https://x.com/colin199/status/2", title: "", fullContent: "@zengying1107 那你当孙割是煞笔，曾颖想上去捞好处？孙找" }], pulled: 2 };
    };
    expect(await findXLinks(client, NOW, search as never)).toBe(1);
    expect(asked[0]).toMatch(/^from:colin199 until_time:\d+$/);
    expect(db.prepare("SELECT seq, url, COALESCE(shotTries, 0) tries FROM specialEntries ORDER BY seq").all().map((r: object) => ({ ...r }))).toEqual([
      { seq: 1, url: "https://x.com/colin199/status/2", tries: 0 }, { seq: 2, url: null, tries: 1 }]);
    await findXLinks(client, NOW, search as never);
    expect(asked).toHaveLength(2);
  });
});

const search0 = async () => { throw new Error("must not be called"); };
