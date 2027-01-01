import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { establishTopic, saveSpecialResult, type SpecialD1 } from "./special-auto";
import { markRush, RUSH_MS, rushWork, startMessages } from "./special-rush";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const NOW = Date.UTC(2027, 0, 1, 3, 4);
const MIN = 60_000;

async function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("scripts/special-topics.sql", "utf8"));
  db.exec("CREATE TABLE IF NOT EXISTS sysConfigs (configKey TEXT PRIMARY KEY, configValue TEXT, updatedAt INTEGER)");
  db.exec(`CREATE TABLE monitor_articles (id INTEGER PRIMARY KEY, url TEXT, domain TEXT, title TEXT, contentMd TEXT, analysisSummary TEXT, sourcePlatform TEXT,
    publishedAt INTEGER, relevance TEXT, sentimentScore INTEGER, authorName TEXT, authorFollowers INTEGER, viewCount INTEGER, createdAt INTEGER)`);
  db.exec(readFileSync("scripts/special-topics-auto.sql", "utf8"));
  db.exec(readFileSync("scripts/special-complaints.sql", "utf8"));
  db.exec(readFileSync("scripts/special-post-texts.sql", "utf8"));
  const stmt = (sql: string, args: unknown[] = []): any => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
  });
  const client = { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => { for (const s of list) await s.run(); return []; } } as unknown as SpecialD1;
  const article = (id: number, title: string) => db.prepare(`INSERT INTO monitor_articles (id, url, title, sourcePlatform, publishedAt, relevance, sentimentScore, createdAt) VALUES (?, ?, ?, 'x', ?, 'high', 2, ?)`)
    .run(id, `https://x.com/a/status/${id}`, title, NOW - 3_600_000, (NOW - 3_600_000) / 1000);
  article(101, "孙割 讨好人格");
  article(102, "孙割 微信");
  const old = await establishTopic(client, { name: "旧专项", rule: { all: [["微信"]] } }, NOW - 1);
  const { slug } = await establishTopic(client, { name: "新专项", rule: { all: [["讨好人格"]] } }, NOW);
  return { client, slug, old: old.slug };
}

describe("a topic opened by hand", () => {
  it("starts at once, with its own posts only, and only once", async () => {
    const { client, slug } = await makeDb();
    expect(await rushWork(client, false, 200, NOW)).toEqual({ start: false, tasks: [] });
    await markRush(client, slug, NOW);
    const work = { start: true, tasks: [{ url: "https://x.com/a/status/101", platform: "X", shot: true }] };
    expect(await rushWork(client, false, 200, NOW)).toEqual(work); // looking takes nothing
    expect(await rushWork(client, true, 200, NOW)).toEqual(work);
    expect(await rushWork(client, true, 200, NOW + MIN)).toEqual({ start: false, tasks: [] });
  });

  it("comes back for untaken posts a few times, then leaves them to the schedule", async () => {
    const { client, slug } = await makeDb();
    await markRush(client, slug, NOW);
    let runs = 0;
    for (let m = 0; m < 70; m++) if ((await rushWork(client, true, 200, NOW + m * MIN)).tasks.length) runs++;
    expect(runs).toBe(4);
  });

  it("has nothing left once the picture is in, and ends after an hour", async () => {
    const { client, slug, old } = await makeDb();
    await markRush(client, slug, NOW);
    await rushWork(client, true, 200, NOW);
    await saveSpecialResult(client, { url: "https://x.com/a/status/101", status: "ok", shot: true }, "202701011104-aaaaaaaaaaaaaaaaaaaaaaaa.jpg", NOW + MIN);
    expect(await rushWork(client, false, 200, NOW + 10 * MIN)).toEqual({ start: false, tasks: [] });
    await markRush(client, old, NOW);
    expect((await rushWork(client, false, 200, NOW + RUSH_MS)).start).toBe(false);
  });

  it("searches X as well unless a round is about to run", () => {
    const kinds = (now: number) => startMessages(now).map(m => m.body.kind);
    expect(kinds(NOW)).toEqual(["special_collect", "bootstrap", "special_collect"]);
    expect(kinds(NOW + 34 * MIN)).toEqual(["special_collect", "special_collect"]);
  });
});
