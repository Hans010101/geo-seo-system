import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { normSql, urlKeySql } from "./penetration";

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
});
