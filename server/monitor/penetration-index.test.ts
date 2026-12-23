import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { normSql, sourcePenetrationSql, urlKeySql } from "./penetration";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const migration = readFileSync(new URL("../../drizzle-d1/0002_citation_key_indexes.sql", import.meta.url), "utf8");

describe("citation key indexes", () => {
  it("are used by the per-source citation lookups", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE citations (id INTEGER PRIMARY KEY, collectionId INTEGER, url TEXT, domain TEXT)");
    db.exec(migration);
    const plan = (condition: string) => db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM citations ci WHERE ${condition} = ?`)
      .all("x").map((row: { detail: string }) => row.detail).join("\n");
    expect(plan(normSql("ci.domain"))).toContain("citations_domain_key_idx");
    expect(plan(urlKeySql("ci.url"))).toContain("citations_url_key_idx");
  });
  it("limit the per-source matrix to monitored domains", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE citations (id INTEGER PRIMARY KEY, collectionId INTEGER, url TEXT, domain TEXT);
      CREATE TABLE collections (id INTEGER PRIMARY KEY, platform TEXT, timestamp INTEGER);
      CREATE TABLE platformConfigs (platform TEXT, isEnabled INTEGER);
      CREATE TABLE monitor_articles (domain TEXT, sentimentScore INTEGER, relevance TEXT, threatLevel TEXT, publishedAt INTEGER);
      CREATE TABLE monitor_source_rules (domain TEXT, stance TEXT, authorityLevel INTEGER);
      INSERT INTO platformConfigs VALUES ('kimi', 1), ('doubao', 1), ('copilot', 0);
      INSERT INTO collections VALUES (1, 'kimi', unixepoch() * 1000), (2, 'doubao', unixepoch() * 1000),
        (3, 'copilot', unixepoch() * 1000), (4, 'kimi', unixepoch('now', '-91 days') * 1000);
      INSERT INTO citations (collectionId, url, domain) VALUES
        (1, 'u', 'www.Odaily.news'), (2, 'u', 'odaily.news'), (3, 'u', 'odaily.news'), (4, 'u', 'odaily.news'),
        (1, 'u', 'unmonitored.com'), (1, 'u', 'x.com');
      INSERT INTO monitor_articles VALUES ('odaily.news', 1, 'high', 'high', 5), ('odaily.news', 4, 'low', 'low', 9),
        ('x.com', 3, 'low', 'low', 1), ('quiet.com', 3, 'low', 'low', 1);
      INSERT INTO monitor_source_rules VALUES ('odaily.news', 'hostile', 8);
    `);
    db.exec(migration);
    const rows = db.prepare(sourcePenetrationSql()).all();
    expect(rows[0]).toMatchObject({ domain: "odaily.news", articles: 2, negatives: 1, highThreat: 1, avgSentiment: 2.5,
      latestAt: 9, aiCitations: 2, aiPlatforms: 2, stance: "hostile", authorityLevel: 8 });
    expect(rows.slice(1).map((r: { domain: string; aiCitations: number }) => [r.domain, r.aiCitations]).sort())
      .toEqual([["quiet.com", 0], ["x.com", 0]]);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sourcePenetrationSql()}`).all().map((r: { detail: string }) => r.detail).join("\n");
    expect(plan).toMatch(/SEARCH ci USING INDEX citations_domain_key_idx/);
  });
});
