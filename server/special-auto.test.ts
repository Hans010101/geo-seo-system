import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  authorLabel, collectSpecialEntries, establishTopic, listSpecialTasks, matchesRule, parseRuleText, parseSpecialResult, platformLabel, postKey,
  listMissingShots, runSpecialRound, saveSpecialResult, setTopicStatus, shotFile, SHOT_NAME, topicsFor, updateTopicWords, type SpecialD1,
} from "./special-auto";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");

const NOW = Date.UTC(2026, 11, 31, 4);
const H = 3_600_000;

function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("scripts/special-topics.sql", "utf8"));
  db.exec(`CREATE TABLE monitor_articles (id INTEGER PRIMARY KEY, url TEXT, domain TEXT, title TEXT, contentMd TEXT, analysisSummary TEXT, sourcePlatform TEXT,
    publishedAt INTEGER, relevance TEXT, sentimentScore INTEGER, authorName TEXT, authorFollowers INTEGER, viewCount INTEGER, createdAt INTEGER)`);
  db.exec(readFileSync("scripts/special-topics-auto.sql", "utf8"));
  db.exec(readFileSync("scripts/special-complaints.sql", "utf8"));
  db.exec(readFileSync("scripts/special-post-texts.sql", "utf8"));
  type Bound = { sql: string; args: unknown[] };
  const exec = ({ sql, args }: Bound) => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } });
  const stmt = (sql: string, args: unknown[] = []): any => ({
    sql, args,
    bind: (...values: unknown[]) => stmt(sql, values),
    all: async () => ({ results: db.prepare(sql).all(...(args as never[])).map((r: object) => ({ ...r })) }),
    first: async () => db.prepare(sql).get(...(args as never[])) ?? null,
    run: async () => exec({ sql, args }),
  });
  const client = { prepare: (sql: string) => stmt(sql), batch: async (s: Bound[]) => s.map(exec) } as unknown as SpecialD1;
  const topic = (slug: string, rule: unknown, status = "active", last = 0) =>
    db.prepare(`INSERT INTO specialTopics (slug, name, establishedAt, status, rule, lastArticleId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, 1, 1)`)
      .run(slug, slug, NOW - 24 * H, status, JSON.stringify(rule), last);
  let id = 0;
  const article = (title: string, extra: Record<string, unknown> = {}) => {
    const a = { url: `https://x.com/a/status/${100 + ++id}`, sourcePlatform: "x", sentiment: 2, relevance: "high", publishedAt: NOW - H, createdAt: (NOW - H) / 1000, ...extra } as any;
    db.prepare(`INSERT INTO monitor_articles (id, url, title, sourcePlatform, publishedAt, relevance, sentimentScore, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, a.url, title, a.sourcePlatform, a.publishedAt, a.relevance, a.sentiment, a.createdAt);
    return a.url as string;
  };
  const rows = (sql: string) => db.prepare(sql).all().map((r: object) => ({ ...r })) as any[];
  return { db, client, topic, article, rows };
}

describe("topic rules", () => {
  const post = (title: string, sentiment: number | null = 2, relevance = "high") => ({ title, content: null, sentiment, relevance });
  it("needs a word from every line", () => {
    const rule = { all: parseRuleText("孙宇晨、孙割\n微信，腾讯") };
    expect(matchesRule(rule, post("孙割炮轰微信"))).toBe(true);
    expect(matchesRule(rule, post("孙割又上热搜"))).toBe(false);
  });
  it("drops one-letter words and empty lines", () => {
    expect(parseRuleText(" 孙、WLFI \n\n、")).toEqual([["wlfi"]]);
  });
  it("gives the catch-all only what no other topic takes", () => {
    const topics = [
      { slug: "wx", rule: { all: [["孙割"], ["微信"]] } },
      { slug: "image", rule: { all: [["孙割"]], sentimentMax: 2, residual: true } },
    ];
    const names = (a: ReturnType<typeof post>) => topicsFor(topics, a).map(t => t.slug);
    expect(names(post("孙割骂微信"))).toEqual(["wx"]);
    expect(names(post("孙割真丢人"))).toEqual(["image"]);
    expect(names(post("孙割真厉害", 4))).toEqual([]);
    expect(names(post("孙割", null))).toEqual([]);
    expect(names(post("孙割哈哈", 2, "low"))).toEqual([]);
  });
});

describe("links and labels", () => {
  it("recognises one post behind different links", () => {
    expect(postKey("https://m.weibo.cn/detail/5381471764482906")).toBe(postKey("https://weibo.com/123/5381471764482906"));
    expect(postKey("https://weibo.com/1610658835/RysHCy9tD")).toBe(postKey("https://m.weibo.cn/detail/5382134888139585"));
    expect(postKey("https://weibo.com/2570732715/Rsk6Ia8ho")).toBe(postKey("https://m.weibo.cn/detail/5367504802415110"));
    expect(postKey("https://toutiao.com/w/1885429886562315")).toBe(postKey("https://www.toutiao.com/w/1885429886562315/?share=1"));
  });
  it("keeps different Baidu posts apart", () => {
    const u = (n: string) => `https://mbd.baidu.com/newspage/data/landingshare?nid=news_${n}&x=1`;
    expect(postKey(u("9689266599921111"))).not.toBe(postKey(u("9689266599922222")));
  });
  it("names platforms as the ledger does", () => {
    expect(platformLabel("web", "https://www.toutiao.com/w/1", "www.toutiao.com")).toBe("头条");
    expect(platformLabel("web", "https://haokan.baidu.com/v", "haokan.baidu.com")).toBe("好看视频");
    expect(platformLabel("wechat", "https://mp.weixin.qq.com/s?x", null)).toBe("微信公众号");
    expect(authorLabel("某人", 125_000)).toBe("某人 · 粉丝12.5万");
  });
});

describe("collection rounds", () => {
  it("files each post once and carries on from its position", async () => {
    const t = makeDb();
    t.topic("wx", { all: [["孙割"], ["微信"]] });
    t.article("孙割骂微信");
    t.article("孙割骂微信", { url: "https://twitter.com/a/status/101?s=20" });
    t.article("孙割吃饭");
    expect(await collectSpecialEntries(t.client, NOW)).toEqual({ wx: 1 });
    expect(await collectSpecialEntries(t.client, NOW)).toEqual({});
    t.article("孙割再骂微信");
    expect(await collectSpecialEntries(t.client, NOW)).toEqual({ wx: 1 });
    expect(t.rows("SELECT seq, platform, linkStatus FROM specialEntries")).toEqual([
      { seq: 1, platform: "X", linkStatus: "valid" }, { seq: 2, platform: "X", linkStatus: "valid" }]);
  });
  it("leaves posts that may still be waiting for analysis to the next round", async () => {
    const t = makeDb();
    t.topic("wx", { all: [["微信"]] });
    t.article("微信", { createdAt: (NOW - 60_000) / 1000 });
    expect(await collectSpecialEntries(t.client, NOW)).toEqual({});
    expect(await collectSpecialEntries(t.client, NOW + H)).toEqual({ wx: 1 });
  });
  it("skips archived topics and posts from long before the topic", async () => {
    const t = makeDb();
    t.topic("old", { all: [["微信"]] }, "archived");
    t.topic("wx", { all: [["微信"]] });
    t.article("微信", { publishedAt: NOW - 30 * 24 * H });
    expect(await collectSpecialEntries(t.client, NOW)).toEqual({});
  });
  it("logs a review only when something changed", async () => {
    const t = makeDb();
    t.topic("wx", { all: [["微信"]] });
    const url = t.article("微信");
    await runSpecialRound(t.client, NOW);
    await runSpecialRound(t.client, NOW + H);
    await saveSpecialResult(t.client, { url, status: "gone", shot: false }, null, NOW + 2 * H);
    await runSpecialRound(t.client, NOW + 3 * H);
    await runSpecialRound(t.client, NOW + 4 * H);
    expect(t.rows("SELECT added, newlyDead, total FROM specialReviews ORDER BY reviewedAt")).toEqual([
      { added: 1, newlyDead: 0, total: 1 }, { added: 0, newlyDead: 1, total: 1 }]);
  });
});

describe("opening and closing topics", () => {
  it("opens an event once, with the last 7 days filed, without disturbing other topics", async () => {
    const t = makeDb();
    t.topic("wx", { all: [["微信"]] }, "active", 1);
    t.article("微信旧帖");
    t.article("招行回应");
    const input = { name: "招行", rule: { all: [["招行"]] }, eventKey: "k1" };
    const first = await establishTopic(t.client, input, NOW);
    expect(first).toMatchObject({ created: true, added: 1 });
    expect(await establishTopic(t.client, input, NOW + H)).toMatchObject({ slug: first.slug, created: false });
    expect(t.rows("SELECT COUNT(*) n FROM specialEntries WHERE topicSlug = 'wx'")[0].n).toBe(0);
  });
  it("reopens without a gap but does not pull in the archived weeks, and keeps limits when words change", async () => {
    const t = makeDb();
    t.topic("image", { all: [["孙割"]], sentimentMax: 2, residual: true });
    await setTopicStatus(t.client, "image", "archived", NOW);
    t.article("孙割 一月前", { createdAt: (NOW - 30 * 24 * H) / 1000 });
    t.article("孙割 停用期间");
    await setTopicStatus(t.client, "image", "active", NOW);
    expect(await collectSpecialEntries(t.client, NOW)).toEqual({ image: 1 });
    expect(t.rows("SELECT title FROM specialEntries").map((r: any) => r.title)).toEqual(["孙割 停用期间"]);
    await updateTopicWords(t.client, "image", [["孙哥"]], NOW);
    expect(JSON.parse(t.rows("SELECT rule FROM specialTopics")[0].rule)).toEqual({ all: [["孙哥"]], sentimentMax: 2, residual: true });
  });
});

describe("evidence and dead links", () => {
  async function one() {
    const t = makeDb();
    t.topic("wx", { all: [["微信"]] });
    t.topic("wx2", { all: [["微信"]] });
    const url = t.article("微信");
    await collectSpecialEntries(t.client, NOW);
    return { ...t, url, entry: () => t.rows("SELECT linkStatus, evidenced, screenshotUrl, shotTries, deadFoundAt FROM specialEntries ORDER BY topicSlug") };
  }
  it("photographs a new post once for all topics, then only rechecks it a day later", async () => {
    const t = await one();
    expect(await listSpecialTasks(t.client, 10, NOW)).toEqual([{ url: t.url, platform: "X", shot: true }]);
    const file = shotFile(t.url, NOW);
    expect(file).toMatch(SHOT_NAME);
    expect(await saveSpecialResult(t.client, { url: t.url, status: "ok", shot: true }, file, NOW)).toEqual({ updated: 2 });
    expect(t.entry().every(e => e.evidenced === 1 && e.screenshotUrl === `/api/special/shot/${file}`)).toBe(true);
    expect(await listSpecialTasks(t.client, 10, NOW + 2 * H)).toEqual([]);
    expect(await listSpecialTasks(t.client, 10, NOW + 21 * H)).toEqual([{ url: t.url, platform: "X", shot: false }]);
  });
  it("never calls a login wall dead, and after three walls tries the picture only once a day", async () => {
    const t = await one();
    for (let i = 0; i < 3; i++) await saveSpecialResult(t.client, { url: t.url, status: "wall", shot: false }, null, NOW + i * 2 * H);
    expect(t.entry()[0]).toMatchObject({ linkStatus: "valid", evidenced: 0, shotTries: 3 });
    expect(await listSpecialTasks(t.client, 10, NOW + 6 * H)).toEqual([]);
    expect(await listSpecialTasks(t.client, 10, NOW + 25 * H)).toEqual([{ url: t.url, platform: "X", shot: true }]);
  });
  it("takes 百分点's record where the site asks for a human, and the post itself replaces it later", async () => {
    const t = await one();
    expect(await listMissingShots(t.client)).toEqual([]);
    for (let i = 0; i < 2; i++) await saveSpecialResult(t.client, { url: t.url, status: "wall", shot: false }, null, NOW + i * 2 * H);
    expect(await listMissingShots(t.client)).toEqual([]); // X opens on a later try more often than not
    t.rows("UPDATE specialEntries SET platform = '微信公众号' RETURNING seq");
    expect(await listMissingShots(t.client)).toMatchObject([{ url: t.url, platform: "微信公众号" }]);
    const record = shotFile(t.url, NOW, true);
    expect(record).toMatch(/-r\.jpg$/);
    expect(record).toMatch(SHOT_NAME);
    expect(await saveSpecialResult(t.client, parseSpecialResult(encodeURIComponent(JSON.stringify({ url: t.url, status: "record", shot: true }))), record, NOW + 3 * H)).toEqual({ updated: 2 });
    expect(t.entry()[0]).toMatchObject({ linkStatus: "valid", evidenced: 1, screenshotUrl: `/api/special/shot/${record}`, shotTries: 2 });
    expect(await listMissingShots(t.client)).toEqual([]);
    expect(await listSpecialTasks(t.client, 10, NOW + 4 * H)).toEqual([{ url: t.url, platform: "微信公众号", shot: true }]);
    const own = shotFile(t.url, NOW + 4 * H);
    await saveSpecialResult(t.client, { url: t.url, status: "ok", shot: true }, own, NOW + 4 * H);
    expect(t.entry()[0].screenshotUrl).toBe(`/api/special/shot/${own}`);
    await saveSpecialResult(t.client, { url: t.url, status: "record", shot: true }, record, NOW + 5 * H);
    expect(t.entry()[0].screenshotUrl).toBe(`/api/special/shot/${own}`);
  });
  it("believes a deletion notice at once, a bare 404 only the second time in a row", async () => {
    const t = await one();
    const miss = { url: t.url, status: "missing" as const, shot: false };
    await saveSpecialResult(t.client, miss, null, NOW);
    await saveSpecialResult(t.client, { ...miss, status: "ok" }, null, NOW + H);
    await saveSpecialResult(t.client, miss, null, NOW + 2 * H);
    expect(t.entry()[0].linkStatus).toBe("valid");
    await saveSpecialResult(t.client, miss, null, NOW + 3 * H);
    expect(t.entry()[0]).toMatchObject({ linkStatus: "dead", deadFoundAt: "2026-12-31" });
    const u = await one();
    await saveSpecialResult(u.client, { url: u.url, status: "gone", shot: true }, shotFile(u.url, NOW), NOW);
    expect(u.entry()[0]).toMatchObject({ linkStatus: "dead", evidenced: 1 });
    expect(await listSpecialTasks(u.client, 10, NOW + 999 * H)).toEqual([]);
  });
  it("rejects malformed results", () => {
    expect(() => parseSpecialResult(null)).toThrow();
    expect(() => parseSpecialResult(encodeURIComponent('{"url":"javascript:1","status":"ok"}'))).toThrow();
    expect(() => parseSpecialResult(encodeURIComponent('{"url":"https://a.b/c","status":"dead"}'))).toThrow();
  });
});
