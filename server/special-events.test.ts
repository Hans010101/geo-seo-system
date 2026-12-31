import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SpecialD1 } from "./special-auto";
import { findNewEvents, parseNewEvents, parseProposal, type NewEventState } from "./special-events";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");

const NOW = Date.UTC(2026, 11, 31, 4);
const H = 3_600_000;
const NONE: NewEventState = { events: [], words: {} };

function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("scripts/special-topics.sql", "utf8"));
  db.exec(`CREATE TABLE monitor_articles (id INTEGER PRIMARY KEY, url TEXT, title TEXT, contentMd TEXT, publishedAt INTEGER, relevance TEXT, sentimentScore INTEGER, threatLevel TEXT, authorName TEXT)`);
  for (const line of readFileSync("scripts/special-topics-auto.sql", "utf8").split("\n")) if (/^ALTER TABLE specialTopics/i.test(line)) db.exec(line);
  const stmt = (sql: string, args: unknown[] = []): any => ({
    bind: (...v: unknown[]) => stmt(sql, v), all: async () => ({ results: db.prepare(sql).all(...(args as never[])).map((r: object) => ({ ...r })) }),
  });
  let id = 0;
  const post = (title: string, hoursAgo = 2, extra: Record<string, unknown> = {}) => {
    const p = { relevance: "medium", threat: "low", author: `u${id}`, ...extra } as any;
    db.prepare("INSERT INTO monitor_articles VALUES (?, ?, ?, '', ?, ?, 2, ?, ?)").run(++id, p.url ?? `https://x.com/a/status/${1000 + id}`, title, NOW - hoursAgo * H, p.relevance, p.threat, p.author);
    return id;
  };
  const topic = (name: string, all: string[][], extra: Record<string, unknown> = {}, eventKeys: string[] = []) =>
    db.prepare("INSERT INTO specialTopics (slug, name, status, rule, eventKeys, createdAt, updatedAt) VALUES (?, ?, 'active', ?, ?, 1, 1)").run(name, name, JSON.stringify({ all, ...extra }), JSON.stringify(eventKeys));
  return { client: { prepare: (sql: string) => stmt(sql) } as unknown as SpecialD1, post, topic };
}
const answer = (events: unknown[], words = {}) => async () => `好的\n${JSON.stringify({ events, words })}`;
const BAN = { name: "小红书封号", words: [["孙宇晨", "孙割"], ["小红书", "封号"]], ids: [] as number[] };

describe("new events between briefs", () => {
  it("counts by keyword, not by what the model says", async () => {
    const { client, post, topic } = makeDb();
    topic("个人形象", [["孙宇晨", "孙割"]], { residual: true });
    post("孙割小红书被封号"); post("孙宇晨封号了", 3, { threat: "high" }); post("孙割小红书没了", 30); post("天气不错");
    const res = await findNewEvents(client, NONE, [], answer([BAN]), NOW);
    expect(res.events).toMatchObject([{ name: "小红书封号", count: 2, prevCount: 1, level: "P1", firstSeen: NOW }]);
  });

  it("needs three posts by two people; one post under two links is one", async () => {
    const one = makeDb();
    one.post("孙割小红书封号"); one.post("孙割封号", 1);
    expect((await findNewEvents(one.client, NONE, [], answer([BAN]), NOW)).events).toEqual([]);
    const same = makeDb();
    for (let i = 0; i < 4; i++) same.post(`孙割封号 ${i}`, 1, { author: "一个人" });
    expect((await findNewEvents(same.client, NONE, [], answer([BAN]), NOW)).events).toEqual([]);
    const twin = makeDb();
    twin.post("孙割封号"); twin.post("孙割封号 a", 1, { url: "https://weibo.com/1610658835/RysHCy9tD" }); twin.post("孙割封号 b", 1, { url: "https://m.weibo.cn/detail/5382134888139585" });
    expect((await findNewEvents(twin.client, NONE, [], answer([BAN]), NOW)).events).toEqual([]);
  });

  it("leaves out what a topic or a brief event already covers", async () => {
    const { client, post, topic } = makeDb();
    const ids = [post("孙割小红书封号"), post("孙割封号"), post("孙宇晨封号")];
    expect((await findNewEvents(client, NONE, [{ key: "ban", name: "账号", ids }], answer([BAN]), NOW)).events).toEqual([]);
    // A broad brief event (个人形象) that merely contains some of them does not hide it.
    const broad = [...ids, ...Array.from({ length: 8 }, (_, i) => post(`孙割真丢人 ${i}`))];
    expect((await findNewEvents(client, NONE, [{ key: "image", name: "形象", ids: broad }], answer([BAN]), NOW)).events).toHaveLength(1);
    topic("封号", [["封号"]]);
    expect((await findNewEvents(client, NONE, [], answer([BAN]), NOW)).events).toEqual([]);
  });

  it("keeps known events current, survives a failed call, and lets quiet ones go", async () => {
    const { client, post } = makeDb();
    for (let i = 0; i < 3; i++) post(`孙割封号 ${i}`, 20);
    const first = await findNewEvents(client, NONE, [], answer([BAN, { ...BAN, name: "换个名字" }]), NOW);
    expect(first.events).toHaveLength(1);
    const later = await findNewEvents(client, first, [], async () => { throw new Error("超时"); }, NOW + 10 * H);
    expect(later.events).toMatchObject([{ key: first.events[0].key, count: 0, prevCount: 3 }]);
    expect((await findNewEvents(client, later, [], answer([]), NOW + 40 * H)).events).toEqual([]);
  });

  it("rejects words that take in everything", async () => {
    const { client, post } = makeDb();
    for (let i = 0; i < 40; i++) post(`孙割 ${i}`);
    expect((await findNewEvents(client, NONE, [], answer([{ name: "孙割", words: [["孙割"]], ids: [] }]), NOW)).events).toEqual([]);
  });

  it("suggests keywords only for brief events without a topic", async () => {
    const { client, post, topic } = makeDb();
    for (let i = 0; i < 3; i++) post(`闲聊 ${i}`);
    topic("微信", [["微信"]], {}, ["wx"]);
    const res = await findNewEvents(client, { events: [], words: { old: [["旧"]] } }, [{ key: "wx", name: "微信", ids: [] }, { key: "back", name: "回国审查", ids: [] }],
      answer([], { back: [["孙宇晨"], ["回国", "经侦"]], wx: [["微信"]] }), NOW);
    expect(res.words).toEqual({ back: [["孙宇晨"], ["回国", "经侦"]] });
  });

  it("reads stored and returned data defensively", () => {
    expect(parseNewEvents(null)).toEqual(NONE);
    expect(parseNewEvents("{bad")).toEqual(NONE);
    expect(() => parseProposal("没有")).toThrow();
    expect(parseProposal('{"events":[{"name":"x"},{"name":"有名字","words":[["a","封号 "],[]]}]}').events).toEqual([{ name: "有名字", all: [["封号"]], ids: [] }]);
  });
});
