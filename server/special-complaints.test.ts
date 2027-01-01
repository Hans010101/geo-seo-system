import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { listSpecialTasks, postKey, type SpecialD1 } from "./special-auto";
import {
  claimComplaints, complaintQueue, confirmComplaints, DAILY_LIMIT, dismissComplaints, draftComplaints, fileComplaints, latestComplaints, markFiled, parseAccounts, parseComplaintResult, parseReviews, REPEAT_AFTER_MS, RULES_SINCE, TARGET_SINCE,
  queueViolations, queueRequested, reviewNewPosts, saveComplaintResult, savePostText, STALE_CLAIM_MS, type Reviewer,
} from "./special-complaints";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");

const NOW = Date.UTC(2027, 0, 1, 4, 30); // after TARGET_SINCE
const item = (seq: number) => ({ seq, category: "abuse" as const, statement: "正文使用脏话辱骂当事人，属人身攻击。" });

function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("scripts/special-topics.sql", "utf8"));
  db.exec("CREATE TABLE sysConfigs (configKey TEXT PRIMARY KEY, configValue TEXT, updatedAt INTEGER)");
  db.exec("CREATE TABLE monitor_articles (id INTEGER PRIMARY KEY, url TEXT, title TEXT, contentMd TEXT, createdAt INTEGER)");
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
  for (const [slug, total] of [["a", 5], ["b", null]] as const)
    db.prepare("INSERT INTO specialTopics (slug, name, status, complainedTotal, createdAt, updatedAt) VALUES (?, ?, 'active', ?, 1, 1)").run(slug, slug, total);
  const entry = (slug: string, seq: number, id: number, extra: Record<string, unknown> = {}) => {
    const e = { title: "他是个骗子傻X", platform: "微博", url: `https://m.weibo.cn/detail/${5_000_000_000_000 + id}`, linkStatus: "valid", complained: 0, ...extra } as any;
    db.prepare("INSERT INTO specialEntries (topicSlug, seq, title, platform, url, linkStatus, complained, complaintCount, evidenced, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1)")
      .run(slug, seq, e.title, e.platform, e.url, e.linkStatus, e.complained, e.complained);
    // Its page was tried and showed nothing.
    if (e.read !== false) db.prepare("INSERT OR IGNORE INTO specialPostTexts (postKey, text, readAt) VALUES (?, '', 1)").run(postKey(e.url));
  };
  const rows = (sql: string) => db.prepare(sql).all().map((r: object) => ({ ...r })) as any[];
  const run = (sql: string) => { db.exec(sql); };
  return { client, entry, rows, run };
}
const reviewer = (hit: boolean, seen: string[] = [], doubtful = false): Reviewer => async posts => {
  seen.push(...posts.map(p => p.text));
  return posts.map(p => (hit ? { i: p.i, category: "abuse" as const, basis: "傻X", statement: "正文用脏话辱骂当事人", doubtful } : { i: p.i, category: null, basis: "", statement: "", doubtful: false }));
};

describe("X: prepared here, filed by a person", () => {
  const setup = async () => {
    const t = makeDb();
    const url = "https://x.com/someone/status/2137468351006093470";
    for (const [slug, seq] of [["a", 1], ["b", 9]] as const) t.entry(slug, seq, 0, { platform: "X", url, read: false });
    return { ...t, state: () => t.rows("SELECT state, confirmedBy FROM specialComplaints") };
  };
  it("waits for the screenshot, then reads without the page text", async () => {
    const t = await setup();
    expect(await reviewNewPosts(t.client, reviewer(true), 48, NOW)).toMatchObject({ reviewed: 0 });
    t.run("UPDATE specialEntries SET evidenced = 1");
    expect(await reviewNewPosts(t.client, reviewer(true), 48, NOW)).toMatchObject({ reviewed: 1, suggested: 1 });
  });
  it("is never handed to the Mac: not as a new post, not by 再投诉", async () => {
    const t = await setup();
    t.run("UPDATE specialEntries SET evidenced = 1, firstSeenDate = '2027-01-01'");
    await reviewNewPosts(t.client, reviewer(true), 48, NOW);
    expect(await fileComplaints(t.client, "a", "me", reviewer(true), undefined, NOW)).toMatchObject({ queued: 0, left: 0 });
    expect(await queueViolations(t.client, NOW)).toBe(0);
    expect(await queueRequested(t.client, NOW)).toBe(0);
    expect((await complaintQueue(t.client, NOW)).queued).toEqual({});
    expect((await confirmComplaints(t.client, "a", [item(1)], "me", NOW)).refused).toEqual([{ seq: 1, reason: "暂不支持X" }]);
    expect(await claimComplaints(t.client, ["X", "微博"], 10, NOW)).toEqual([]);
    expect(t.state()).toEqual([{ state: "suggested", confirmedBy: null }]);
  });
  it("counts once in every topic that holds the post, and is not suggested again", async () => {
    const t = await setup();
    t.run("UPDATE specialEntries SET evidenced = 1");
    expect(await markFiled(t.client, "a", 1, "me", NOW)).toEqual({ filed: 0 }); // nothing suggested yet
    await reviewNewPosts(t.client, reviewer(true), 48, NOW);
    expect(await markFiled(t.client, "a", 1, "me", NOW)).toEqual({ filed: 1 });
    expect(await markFiled(t.client, "b", 9, "me", NOW)).toEqual({ filed: 0 });
    expect(t.state()).toEqual([{ state: "done", confirmedBy: "me" }]);
    expect(t.rows("SELECT complained, complaintCount FROM specialEntries")).toEqual([{ complained: 1, complaintCount: 1 }, { complained: 1, complaintCount: 1 }]);
    expect(t.rows("SELECT complainedTotal FROM specialTopics WHERE slug = 'a'")).toEqual([{ complainedTotal: 6 }]);
    await fileComplaints(t.client, "a", "me", reviewer(true), undefined, NOW + 1);
    expect(await reviewNewPosts(t.client, reviewer(true), 48, NOW + REPEAT_AFTER_MS * 2)).toMatchObject({ reviewed: 0 });
  });
  it("leaves a 微博 post to the Mac", async () => {
    const t = makeDb();
    t.entry("a", 1, 1);
    await reviewNewPosts(t.client, reviewer(true), 48, NOW);
    expect(await markFiled(t.client, "a", 1, "me", NOW)).toEqual({ filed: 0 });
  });
  it("takes only what X has a rule against", () => {
    const judge = (category: string) => parseReviews(JSON.stringify([{ i: 0, target: "sun", category, basis: "不要脸", statement: "“不要脸”侮辱具体个人" }]), [{ i: 0, platform: "X", author: null, text: "他真不要脸" }])[0].category;
    expect(["abuse", "gender", "rude", "vulgar", "clickbait", "ai"].map(judge)).toEqual(["abuse", "gender", null, null, null, null]);
  });
});

describe("reading a post", () => {
  const posts = [{ i: 0, platform: "微博", author: null, text: "他真是个\n傻X，我呸" }, { i: 1, platform: "微博", author: null, text: "孙割又上热搜了" }];
  const say = (list: unknown[]) => parseReviews("```json\n" + JSON.stringify(list.map(r => ({ target: "sun", ...(r as object) }))) + "\n```", posts);
  it("keeps a violation quoted from the post", () => {
    expect(say([{ i: 0, category: "abuse", basis: "他真是个傻X", statement: "正文用脏话辱骂他人" }])[0].category).toBe("abuse");
  });
  it("drops an invented quote, an unknown reason, and a claim of falsehood it cannot check", () => {
    expect(say([{ i: 1, category: "abuse", basis: "孙割是人渣", statement: "正文用脏话辱骂他人" }])[0].category).toBeNull();
    expect(say([{ i: 0, category: "bogus", basis: "傻X", statement: "正文用脏话辱骂他人" }])[0].category).toBeNull();
    expect(say([{ i: 0, category: "false", basis: "傻X", statement: "与事实不符请处理" }])[0].category).toBeNull();
  });
  it("leaves posts alone that attack somebody else or take his side", () => {
    const found = { i: 0, category: "abuse", sure: true, basis: "傻X", statement: "正文用脏话辱骂他人" };
    expect([{ target: "sun" }, { target: "other" }, { target: undefined }].map(t => say([{ ...found, ...t }])[0].category)).toEqual(["abuse", null, null]);
  });
  it("does not blame a repost for somebody else's words", () => {
    const repost = [{ i: 0, platform: "微博", author: null, text: "路人甲\n刚刚 来自 iPhone\n说得对//@乙:他真是个傻X\n@丙: 不要脸的东西\n1\n2" }];
    const judge = (basis: string) => parseReviews(JSON.stringify([{ i: 0, target: "sun", category: "abuse", sure: true, basis, statement: "正文用脏话辱骂他人" }]), repost)[0].category;
    expect([judge("傻X"), judge("不要脸的东西"), judge("说得对")]).toEqual([null, null, "abuse"]);
  });
  it("marks what the reviewer is not sure of", () => {
    const found = { i: 0, category: "abuse", basis: "傻X", statement: "正文用脏话辱骂他人" };
    expect(say([{ ...found, sure: true }])[0].doubtful).toBe(false);
    expect(say([found])[0].doubtful).toBe(true);
  });
  it("takes the other angles, but not those a platform wants a real name for", () => {
    const judge = (platform: string, category: string) => parseReviews(JSON.stringify([{ i: 0, target: "sun", category, basis: "惊天大瓜", statement: "“惊天大瓜”与正文内容对不上" }]),
      [{ i: 0, platform, author: null, text: "惊天大瓜！今天开了个会" }])[0].category;
    expect(["rude", "vulgar", "divert", "ai"].map(c => judge("微博", c))).toEqual(["rude", "vulgar", "divert", "ai"]);
    expect(["clickbait", "gender"].map(c => judge("微博", c))).toEqual([null, null]);
    expect(["clickbait", "gender"].map(c => judge("头条", c))).toEqual(["clickbait", "gender"]);
  });
  it("rejects an answer that is not a list", () => expect(() => parseReviews("抱歉", posts)).toThrow());
});

describe("the full text", () => {
  const url = "https://www.toutiao.com/article/7000000000000000001/";
  const add = (t: ReturnType<typeof makeDb>) => t.entry("a", 1, 1, { platform: "头条", url, title: "月 日，孙宇晨突然", read: false });
  it("is asked of the Mac, waited for, and read instead of the short title", async () => {
    const t = makeDb();
    add(t);
    expect(await listSpecialTasks(t.client, 9, NOW)).toMatchObject([{ url, text: true }]);
    const seen: string[] = [];
    expect(await reviewNewPosts(t.client, reviewer(false, seen), 48, NOW)).toMatchObject({ reviewed: 0 });
    await savePostText(t.client, { url, text: "全文 ".repeat(50) }, NOW);
    expect((await listSpecialTasks(t.client, 9, NOW))[0].text).toBeUndefined();
    await reviewNewPosts(t.client, reviewer(false, seen), 48, NOW + 1);
    expect(seen).toEqual([expect.stringContaining("全文 全文")]);
  });
  it("brings an old 未见违规 back for one more reading", async () => {
    const t = makeDb();
    add(t);
    await draftComplaints(t.client, "a", [1], reviewer(false), NOW);
    expect(Array.from((await latestComplaints(t.client)).values())[0].state).toBe("clear");
    await savePostText(t.client, { url, text: "全文里骂人傻X" }, NOW + 1);
    expect((await latestComplaints(t.client)).size).toBe(0);
    expect(await reviewNewPosts(t.client, reviewer(true), 48, NOW + 2)).toMatchObject({ reviewed: 1, suggested: 1 });
    expect(t.rows("SELECT state FROM specialComplaints")).toEqual([{ state: "suggested" }]);
    expect(await reviewNewPosts(t.client, reviewer(true), 48, NOW + 3)).toMatchObject({ reviewed: 0 });
  });
  it("keeps the text when a later visit shows nothing, and stops asking after three empty ones", async () => {
    const t = makeDb();
    add(t);
    const H = 3_600_001;
    for (let i = 0; i < 3; i++) await savePostText(t.client, { url, text: "" }, NOW + i * H);
    expect((await listSpecialTasks(t.client, 9, NOW + 5 * H))[0].text).toBeUndefined();
    await savePostText(t.client, { url, text: "正文" }, NOW);
    await savePostText(t.client, { url, text: "" }, NOW);
    expect(t.rows("SELECT text FROM specialPostTexts")).toEqual([{ text: "正文" }]);
    await expect(savePostText(t.client, { url: "javascript:1", text: "x" })).rejects.toThrow();
  });
  it("files a new 疑似 post like the others once the screenshot is there", async () => {
    const t = makeDb();
    t.entry("a", 1, 1);
    t.run("UPDATE specialEntries SET firstSeenDate = '2027-01-01'");
    await reviewNewPosts(t.client, reviewer(true, [], true), 48, NOW);
    expect(await queueViolations(t.client, NOW)).toBe(0);
    t.run("UPDATE specialEntries SET evidenced = 1");
    expect(await queueViolations(t.client, NOW)).toBe(1);
  });
});

describe("one press of 再投诉", () => {
  const press = async (t: ReturnType<typeof makeDb>, review: Reviewer, seqs?: number[], now = NOW) => {
    let queued = 0;
    for (let i = 0; i < 9; i++) {
      const r = await fileComplaints(t.client, "a", "管理员", review, seqs, now);
      queued += r.queued;
      if (!r.left && !r.queued && i) return { queued, clean: r.clean, waiting: r.waiting };
    }
    throw new Error("never ends");
  };
  const states = (t: ReturnType<typeof makeDb>) => t.rows("SELECT state, category, confirmedBy FROM specialComplaints ORDER BY id");
  const setup = (n: number, extra = {}) => {
    const t = makeDb();
    for (let i = 1; i <= n; i++) t.entry("a", i, i, extra);
    t.run("UPDATE specialEntries SET evidenced = 1, firstSeenDate = '2027-01-01'");
    return t;
  };
  it("reads, picks the type and queues all violations, 疑似 and earlier complaints included", async () => {
    const t = setup(25, { complained: 1 });
    expect(await press(t, reviewer(true, [], true))).toEqual({ queued: 25, clean: 0, waiting: 0 });
    expect(states(t)[0]).toEqual({ state: "queued", category: "abuse", confirmedBy: "管理员" });
    expect(await press(t, reviewer(true))).toMatchObject({ queued: 0 });
  });
  it("never files a post without a violation", async () => {
    const t = setup(3);
    expect(await press(t, reviewer(false))).toEqual({ queued: 0, clean: 3, waiting: 0 });
    expect(await queueRequested(t.client, NOW)).toBe(0);
    expect(states(t).every(r => r.state === "clear")).toBe(true);
  });
  it("carries on by itself with posts whose page is read later, but not with posts filed after that day", async () => {
    const t = setup(1, { read: false });
    expect(await press(t, reviewer(true))).toEqual({ queued: 0, clean: 0, waiting: 1 });
    t.entry("a", 2, 2);
    t.run("UPDATE specialEntries SET evidenced = 1, firstSeenDate = '2027-01-02' WHERE seq = 2");
    await savePostText(t.client, { url: "https://m.weibo.cn/detail/5000000000001", text: "全文" }, NOW + 1);
    await reviewNewPosts(t.client, reviewer(true, [], true), 48, NOW + 2);
    expect(await queueRequested(t.client, NOW + 3)).toBe(1);
    expect(states(t).map(r => r.state).sort()).toEqual(["queued", "suggested"]);
  });
  it("takes only the ticked posts, and waits for the screenshot otherwise", async () => {
    const t = setup(3);
    expect(await press(t, reviewer(true), [2])).toMatchObject({ queued: 1 });
    expect(t.rows("SELECT * FROM sysConfigs")).toEqual([]);
    t.run("UPDATE specialEntries SET evidenced = 0");
    expect(await press(t, reviewer(true))).toMatchObject({ queued: 0, waiting: 2 });
  });
  it("does not send again what may have gone through", async () => {
    const t = setup(1);
    await press(t, reviewer(true));
    const [task] = await claimComplaints(t.client, ["微博"], 5, NOW);
    await saveComplaintResult(t.client, { id: task.id, status: "failed", note: "提交结果不明", shot: false }, null, NOW);
    expect(await press(t, reviewer(true))).toMatchObject({ queued: 0 });
    // Its receipt turns up later.
    expect(await saveComplaintResult(t.client, { id: task.id, status: "done", note: "", shot: false }, null, NOW)).toEqual({ updated: 1 });
    expect(states(t)[0].state).toBe("done");
  });
  it("repeats a complaint after three days, not before", async () => {
    const t = setup(1);
    await press(t, reviewer(true));
    const [task] = await claimComplaints(t.client, ["微博"], 5, NOW);
    await saveComplaintResult(t.client, { id: task.id, status: "done", note: "", shot: false }, null, NOW);
    expect(await press(t, reviewer(true), undefined, NOW + REPEAT_AFTER_MS - 1)).toMatchObject({ queued: 0 });
    expect(await press(t, reviewer(true), undefined, NOW + REPEAT_AFTER_MS)).toMatchObject({ queued: 1 });
  });
});

describe("changed rules", () => {
  it("read an older 未见违规 once more", async () => {
    const t = makeDb();
    t.entry("a", 1, 1);
    await reviewNewPosts(t.client, reviewer(false), 48, RULES_SINCE - 1);
    expect(await reviewNewPosts(t.client, reviewer(false), 48, RULES_SINCE)).toMatchObject({ reviewed: 1 });
    expect(await reviewNewPosts(t.client, reviewer(false), 48, RULES_SINCE + 1)).toMatchObject({ reviewed: 0 });
  });
});

describe("only posts against him", () => {
  const setup = async () => {
    const t = makeDb();
    t.entry("a", 1, 1);
    t.run("UPDATE specialEntries SET evidenced = 1, firstSeenDate = '2027-01-01'");
    await reviewNewPosts(t.client, reviewer(true), 48, TARGET_SINCE - 1);
    return { ...t, state: () => t.rows("SELECT state, COUNT(*) n FROM specialComplaints GROUP BY state") };
  };
  it("an older 待确认 is neither shown nor filed until it is read again", async () => {
    const t = await setup();
    expect((await latestComplaints(t.client)).size).toBe(0);
    expect(await queueViolations(t.client, NOW)).toBe(0);
    expect(await reviewNewPosts(t.client, reviewer(false), 48, NOW)).toMatchObject({ reviewed: 1, suggested: 0 });
    expect(t.state()).toEqual([{ state: "clear", n: 1 }]);
    expect(await reviewNewPosts(t.client, reviewer(true), 48, NOW + 1)).toMatchObject({ reviewed: 0 });
  });
  it("再投诉 reads it again first, then files it if it still counts", async () => {
    const t = await setup();
    expect(await fileComplaints(t.client, "a", "me", reviewer(true), undefined, NOW)).toMatchObject({ queued: 0, left: 1 });
    expect(await fileComplaints(t.client, "a", "me", reviewer(true), undefined, NOW + 1)).toMatchObject({ queued: 1 });
    expect(t.state()).toEqual([{ state: "queued", n: 1 }]);
  });
});

describe("complaints", () => {
  it("reads each post once, whatever topic or link it came under", async () => {
    const { client, entry, rows } = makeDb();
    entry("a", 1, 1);
    entry("b", 1, 1, { url: "https://weibo.com/99/5000000000001" });
    entry("a", 2, 2, { complained: 1 });
    entry("a", 3, 3, { linkStatus: "dead" });
    entry("a", 4, 4, { platform: "X", url: "https://x.com/a/status/9" });
    const seen: string[] = [];
    expect(await reviewNewPosts(client, reviewer(true, seen), 48, NOW)).toEqual({ reviewed: 1, suggested: 1, waiting: 0 });
    expect(await reviewNewPosts(client, reviewer(true, seen), 48, NOW)).toMatchObject({ reviewed: 0 });
    expect(seen).toHaveLength(1);
    expect(rows("SELECT state FROM specialComplaints")).toEqual([{ state: "suggested" }]);
  });

  it("leaves old posts to the admin and hands over what was confirmed", async () => {
    const { client, entry } = makeDb();
    entry("a", 1, 1);
    await reviewNewPosts(client, reviewer(true), 48, NOW);
    expect(await claimComplaints(client, ["微博", "头条"], 5, NOW)).toEqual([]);
    expect(await confirmComplaints(client, "a", [item(1)], "管理员", NOW)).toEqual({ queued: 1, refused: [] });
    const tasks = await claimComplaints(client, ["微博"], 5, NOW);
    expect(tasks).toMatchObject([{ platform: "微博", category: "abuse", statement: item(1).statement }]);
    expect(await claimComplaints(client, ["微博"], 5, NOW)).toEqual([]);
  });

  it("records an accepted complaint in every topic that holds the post", async () => {
    const { client, entry, rows } = makeDb();
    entry("a", 1, 1);
    entry("b", 7, 1, { url: "https://weibo.com/99/5000000000001" });
    await confirmComplaints(client, "a", [item(1)], "管理员", NOW);
    const [t] = await claimComplaints(client, ["微博"], 5, NOW);
    const done = { id: t.id, status: "done" as const, note: "", shot: true };
    expect(await saveComplaintResult(client, done, "202612311200-aaaaaaaaaaaaaaaaaaaaaaaa.jpg", NOW)).toEqual({ updated: 1 });
    expect(await saveComplaintResult(client, done, null, NOW)).toEqual({ updated: 0 });
    expect(rows("SELECT complained, complaintCount c, note FROM specialEntries")).toEqual(Array(2).fill({ complained: 1, c: 1, note: "01-01 12:30 微博投诉（辱骂攻击）已提交" }));
    expect(rows("SELECT complainedTotal t FROM specialTopics ORDER BY slug")).toEqual([{ t: 6 }, { t: null }]);
    expect(Array.from((await latestComplaints(client)).values())[0]).toMatchObject({ state: "done", receipt: "/api/special/shot/202612311200-aaaaaaaaaaaaaaaaaaaaaaaa.jpg" });
    // 再投诉: not within three days, then as a second round.
    expect((await confirmComplaints(client, "b", [item(7)], "管理员", NOW + 1)).refused[0].reason).toBe("3 天内已投诉过");
    expect((await confirmComplaints(client, "b", [item(7)], "管理员", NOW + REPEAT_AFTER_MS)).queued).toBe(1);
    expect(rows("SELECT round FROM specialComplaints ORDER BY id")).toEqual([{ round: 1 }, { round: 2 }]);
  });

  it("refuses dead links, other platforms and double clicks", async () => {
    const { client, entry } = makeDb();
    entry("a", 1, 1, { linkStatus: "dead" });
    entry("a", 2, 2, { platform: "X" });
    entry("a", 3, 3);
    const res = await confirmComplaints(client, "a", [item(1), item(2), item(3), item(3), item(9)], "管理员", NOW);
    expect(res.queued).toBe(1);
    expect(res.refused.map(r => r.reason)).toEqual(["链接已失效", "暂不支持X", "已在排队", "没有原文链接"]);
  });

  it("puts a blocked one back, and stops a day at the limit", async () => {
    const { client, entry, rows } = makeDb();
    for (let i = 1; i <= DAILY_LIMIT + 2; i++) entry("a", i, i);
    for (let i = 1; i <= DAILY_LIMIT + 2; i++) await confirmComplaints(client, "a", [item(i)], "管理员", NOW + i);
    const [first] = await claimComplaints(client, ["微博"], 1, NOW + 100);
    await saveComplaintResult(client, { id: first.id, status: "blocked", note: "需要登录", shot: false }, null, NOW + 101);
    expect(rows(`SELECT state, error FROM specialComplaints WHERE id = ${first.id}`)).toEqual([{ state: "queued", error: "需要登录" }]);
    client.prepare("UPDATE specialComplaints SET confirmedBy = 'auto'").run();
    expect(await claimComplaints(client, ["微博"], 99, NOW + 102)).toHaveLength(DAILY_LIMIT);
    expect(await claimComplaints(client, ["微博"], 99, NOW + 103)).toHaveLength(0);
  });

  it("sends what the admin pressed for at any hour, first and without the daily limit", async () => {
    const { client, entry, rows, run } = makeDb();
    const n = DAILY_LIMIT + 5;
    for (let i = 1; i <= n; i++) entry("a", i, i);
    for (let i = 1; i <= n; i++) await confirmComplaints(client, "a", [item(i)], "管理员", NOW + i);
    run("UPDATE specialComplaints SET confirmedBy = 'auto' WHERE id <= 2");
    expect(await complaintQueue(client, NOW)).toMatchObject({ queued: { 微博: n }, manual: { 微博: n - 2 } });
    expect(await claimComplaints(client, ["微博"], 99, NOW + 100, true)).toHaveLength(n - 2);
    expect(rows("SELECT id FROM specialComplaints WHERE state = 'queued' ORDER BY id")).toEqual([{ id: 1 }, { id: 2 }]);
    expect(await claimComplaints(client, ["微博"], 99, NOW + 101, true)).toEqual([]);
    expect(await claimComplaints(client, ["微博"], 99, NOW + 102)).toHaveLength(2);
  });

  it("marks a claim without an answer as unclear instead of sending it again", async () => {
    const { client, entry, rows } = makeDb();
    entry("a", 1, 1);
    await confirmComplaints(client, "a", [item(1)], "管理员", NOW);
    await claimComplaints(client, ["微博"], 1, NOW);
    expect(await claimComplaints(client, ["微博"], 1, NOW + STALE_CLAIM_MS + 1)).toEqual([]);
    expect(rows("SELECT state, error FROM specialComplaints")).toEqual([{ state: "failed", error: "提交结果不明" }]);
  });

  it("takes back a queued one, and closes a deleted post", async () => {
    const { client, entry, rows } = makeDb();
    entry("a", 1, 1);
    entry("a", 2, 2);
    await confirmComplaints(client, "a", [item(1), item(2)], "管理员", NOW);
    expect(await dismissComplaints(client, "a", [1], NOW)).toEqual({ dismissed: 1 });
    const [t] = await claimComplaints(client, ["微博"], 5, NOW);
    await saveComplaintResult(client, { id: t.id, status: "gone", note: "", shot: false }, null, NOW);
    expect(rows("SELECT linkStatus s, complained c FROM specialEntries ORDER BY seq")).toEqual([{ s: "valid", c: 0 }, { s: "dead", c: 0 }]);
  });

  it("keeps an already restricted post out of the complaint count", async () => {
    const { client, entry, rows } = makeDb();
    entry("a", 1, 1);
    await confirmComplaints(client, "a", [item(1)], "管理员", NOW);
    expect(await complaintQueue(client)).toEqual({ queued: { 微博: 1 }, manual: { 微博: 1 }, accounts: {} });
    const [t] = await claimComplaints(client, ["微博"], 5, NOW);
    await saveComplaintResult(client, { id: t.id, status: "limited", note: "微博已限制展示", shot: false }, null, NOW);
    expect(rows("SELECT state, error FROM specialComplaints")).toEqual([{ state: "limited", error: "微博已限制展示" }]);
    expect(rows("SELECT linkStatus s, complained c FROM specialEntries")).toEqual([{ s: "valid", c: 0 }]);
  });

  it("files violations by itself once the screenshot is kept, old posts too, but none complained about before", async () => {
    const { client, entry, rows, run } = makeDb();
    [1, 2, 3, 4, 5, 6].forEach(n => entry("a", n, n));
    run("UPDATE specialEntries SET firstSeenDate = '2027-01-01', evidenced = 1");
    run("UPDATE specialEntries SET firstSeenDate = '2026-12-20' WHERE seq = 2");
    run("UPDATE specialEntries SET evidenced = 0 WHERE seq = 3");
    await reviewNewPosts(client, async posts => posts.map(p => ({ i: p.i, category: p.i === 5 ? null : "abuse" as const, basis: "傻X", statement: p.i === 5 ? "" : "正文用脏话辱骂当事人" })), 48, NOW);
    run("UPDATE specialEntries SET linkStatus = 'dead' WHERE seq = 4");
    await dismissComplaints(client, "a", [5], NOW);
    entry("b", 1, 1, { complained: 1 }); // the first post was complained about in another topic
    expect((await complaintQueue(client, NOW)).queued).toEqual({ 微博: 1 });
    expect(rows("SELECT url, confirmedBy FROM specialComplaints WHERE state = 'queued'")).toEqual([{ url: "https://m.weibo.cn/detail/5000000000002", confirmedBy: "auto" }]);
    expect(rows("SELECT state FROM specialComplaints ORDER BY url").map(r => r.state)).toEqual(["suggested", "queued", "suggested", "suggested", "dismissed", "clear"]);
    run("UPDATE specialEntries SET evidenced = 1 WHERE seq = 3");
    expect(await queueViolations(client, NOW)).toBe(1);
    expect(await queueViolations(client, NOW)).toBe(0);
  });

  it("remembers what it read for 再投诉", async () => {
    const { client, entry, rows } = makeDb();
    entry("a", 1, 1); entry("a", 2, 2);
    const read: Reviewer = async posts => posts.map(p => ({ i: p.i, category: p.i === 0 ? null : "abuse" as const, basis: "", statement: p.i === 0 ? "" : "正文辱骂当事人" }));
    const drafts = await draftComplaints(client, "a", [1, 2], read, NOW);
    expect(drafts.filter(d => d.category)).toHaveLength(1);
    await draftComplaints(client, "a", [1, 2], read, NOW);
    expect(rows("SELECT state FROM specialComplaints ORDER BY id")).toEqual([{ state: "clear" }, { state: "suggested" }]);
    expect((await confirmComplaints(client, "a", [item(2)], "管理员", NOW)).queued).toBe(1);
    expect(rows("SELECT state FROM specialComplaints ORDER BY id")).toEqual([{ state: "clear" }, { state: "queued" }]);
  });

  it("refuses a reason the platform has no fitting category for", async () => {
    const { client, entry } = makeDb();
    entry("a", 1, 1);
    entry("a", 2, 2, { platform: "头条", url: "https://www.toutiao.com/w/1884014131490954/" });
    const res = await confirmComplaints(client, "a", [1, 2].map(seq => ({ ...item(seq), category: "false" as const })), "管理员", NOW);
    expect(res).toEqual({ queued: 1, refused: [{ seq: 1, reason: "微博不支持自动投诉不实信息" }] });
  });

  it("checks what the Mac sends", () => {
    expect(() => parseComplaintResult(encodeURIComponent('{"id":0,"status":"done"}'))).toThrow();
    expect(() => parseComplaintResult(encodeURIComponent('{"id":1,"status":"ok"}'))).toThrow();
    expect(parseAccounts({ 微博: { ok: true }, 头条: { ok: false, error: "未登录" }, 别的: { ok: true } }, 5)).toEqual({ 微博: { ok: true, at: 5 }, 头条: { ok: false, at: 5, error: "未登录" } });
  });
});
