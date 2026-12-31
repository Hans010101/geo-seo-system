import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SpecialD1 } from "./special-auto";
import { ledgerEntries, ledgerTopics, parseDriveLinks, saveDriveLinks } from "./special-ledger";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");

const SHOT = `202612311200-${"a".repeat(24)}.jpg`;
const ID = "1".repeat(30);
const LINKS = { slug: "a", sheetUrl: `https://docs.google.com/spreadsheets/d/${ID}/edit`, driveUrl: `https://drive.google.com/drive/folders/${ID}`, screenshotsUrl: `https://drive.google.com/drive/folders/${ID}` };

function makeDb() {
  const db = new DatabaseSync(":memory:");
  for (const f of ["special-topics", "special-complaints", "special-post-texts"]) db.exec(readFileSync(`scripts/${f}.sql`, "utf8"));
  for (const line of readFileSync("scripts/special-topics-auto.sql", "utf8").split("\n")) if (/^ALTER TABLE/.test(line)) db.exec(line);
  const stmt = (sql: string, args: unknown[] = []): any => ({
    bind: (...v: unknown[]) => stmt(sql, v), all: async () => ({ results: db.prepare(sql).all(...(args as never[])).map((r: object) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(args as never[])).changes) } }),
  });
  db.exec(`INSERT INTO specialTopics (slug, name, status, rule, createdAt, updatedAt) VALUES ('a', '甲', 'active', '{"all":[["曾颖","曾穎"]]}', 5, 5)`);
  const entry = (seq: number, url: string, shot: string | null) =>
    db.prepare("INSERT INTO specialEntries (topicSlug, seq, title, platform, url, evidenced, screenshotUrl, updatedAt) VALUES ('a', ?, 't', '微博', ?, 1, ?, 1)").run(seq, url, shot);
  entry(1, "https://weibo.com/1610658835/RysHCy9tD", `/api/special/shot/${SHOT}`);
  entry(2, "https://m.weibo.cn/detail/2", "https://drive.google.com/file/d/old/view");
  db.exec(`INSERT INTO specialComplaints (postKey, url, platform, state, category, receipt, createdAt, updatedAt) VALUES ('weibo:5382134888139585', 'u', '微博', 'done', 'abuse', '/api/special/shot/${SHOT}', 1, 1)`);
  return { prepare: (sql: string) => stmt(sql) } as unknown as SpecialD1;
}

describe("the ledger copy for Google Drive", () => {
  it("tells own pictures from older links and carries the latest complaint", async () => {
    const rows = await ledgerEntries(makeDb(), "a");
    expect(rows[0]).toMatchObject({ seq: 1, shot: SHOT, shotUrl: null, complaint: { state: "done", category: "辱骂攻击", receipt: SHOT } });
    expect(rows[1]).toMatchObject({ seq: 2, shot: null, shotUrl: "https://drive.google.com/file/d/old/view", complaint: null });
  });

  it("stores only Google Drive addresses", async () => {
    const client = makeDb();
    expect(await saveDriveLinks(client, parseDriveLinks(LINKS), 9)).toEqual({ updated: 1 });
    expect((await ledgerTopics(client))[0]).toMatchObject({ slug: "a", establishedAt: 5, words: "曾颖、曾穎", links: { driveUrl: LINKS.driveUrl } });
    for (const bad of [null, { ...LINKS, slug: "" }, { ...LINKS, sheetUrl: "javascript:alert(1)" }, { ...LINKS, driveUrl: `https://drive.google.com.evil.example/drive/folders/${ID}` }])
      expect(() => parseDriveLinks(bad)).toThrow();
  });
});
