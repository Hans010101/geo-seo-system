import { describe, expect, it, vi } from "vitest";

const NOW = Date.UTC(2026, 11, 23, 14);
const calls: { sql: string; args: unknown[] }[] = [];
let newsRows: Record<string, unknown>[] = [];

vi.mock("./db", () => {
  const client = {
    prepare: (sql: string) => {
      const stmt = {
        args: [] as unknown[],
        bind(...args: unknown[]) { this.args = args; return this; },
        async all() {
          calls.push({ sql, args: this.args });
          if (sql.includes("FROM industryNews")) return { results: newsRows.slice(0, Number(this.args[2])) };
          if (sql.includes("FROM marketPrices")) return { results: [
            { symbol: "GOLD", ts: NOW - 86_400_000, price: 4000 }, { symbol: "GOLD", ts: NOW, price: 4100 },
          ] };
          return { results: [{ day: "2026-12-22", value: 40 }, { day: "2026-12-23", value: 44 }] };
        },
      };
      return stmt;
    },
  };
  return {
    getDb: async () => ({ $client: client }),
    getSysConfig: async (key: string) => (key === "industry_last_fetch" ? JSON.stringify({ at: 123 }) : null),
    setSysConfig: async () => { throw new Error("read API must not write"); },
  };
});
import { READ_LIMIT, industryQuery, readIndustry, readMacro } from "./muse-read";
import { app } from "../workers/index";

const row = (id: string) => ({
  id, source: "x", url: `https://a.test/${id}`, title: "t", summary: "摘要", publishedAt: NOW, category: "macro",
  importance: 4, entities: '["tron"]', tron: 1, tronNote: null, sourceCount: 2, sources: "x,y",
});

describe("industryQuery", () => {
  it("uses defaults and refuses out-of-range values", () => {
    expect(industryQuery.parse({})).toEqual({ hours: 24, min_importance: 1 });
    expect(industryQuery.parse({ hours: "48", min_importance: "3" })).toEqual({ hours: 48, min_importance: 3 });
    for (const bad of [{ hours: "0" }, { hours: "73" }, { hours: "abc" }, { min_importance: "6" }]) expect(industryQuery.safeParse(bad).success).toBe(false);
  });
});

describe("readIndustry / readMacro", () => {
  it("returns the window with triaged fields and source freshness", async () => {
    newsRows = [row("a")];
    const r = await readIndustry({ hours: 24, min_importance: 1 }, NOW);
    expect(calls.at(-1)?.args.slice(0, 2)).toEqual([NOW - 86_400_000, 1]);
    expect(r).toMatchObject({ truncated: false, fetched_at: 123, triaged_at: null });
    expect(r.items[0]).toMatchObject({ id: "a", importance: 4, entities: ["tron"], source_count: 2, published_at: NOW });
  });
  it("flags a cut-off window", async () => {
    newsRows = Array.from({ length: READ_LIMIT + 5 }, (_, i) => row(String(i)));
    const r = await readIndustry({ hours: 72, min_importance: 1 }, NOW);
    expect(r.items).toHaveLength(READ_LIMIT);
    expect(r.truncated).toBe(true);
  });
  it("returns the latest macro numbers", async () => {
    const r = await readMacro(NOW);
    expect(r.macro.find(m => m.symbol === "GOLD")).toMatchObject({ price: 4100, at: NOW, change_1d: 2.5 });
    expect(r.macro.find(m => m.symbol === "DXY")?.price).toBeNull();
    expect(r.fear_greed).toEqual({ day: "2026-12-23", value: 44 });
  });
});

describe("routes", () => {
  const token = "t".repeat(40);
  const get = (path: string, auth?: string, env: Record<string, unknown> = { MUSE_READ_TOKEN: token }) =>
    app.request(path, { headers: auth ? { authorization: auth } : {} }, env as any);
  it("needs its own bearer token and answers GET only", async () => {
    expect((await get("/api/read/macro", undefined, {})).status).toBe(503);
    expect((await get("/api/read/macro")).status).toBe(401);
    expect((await get("/api/read/macro", "Bearer wrong")).status).toBe(401);
    expect((await get("/api/read/macro", `Bearer ${"s".repeat(40)}`, { MUSE_READ_TOKEN: token, SPECIAL_SYNC_TOKEN: "s".repeat(40) })).status).toBe(401);
    expect((await get("/api/read/industry?hours=999")).status).toBe(401);
    expect((await get("/api/read/industry?hours=999", `Bearer ${token}`)).status).toBe(400);
    const ok = await get("/api/read/macro", `Bearer ${token}`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect((await app.request("/api/read/macro", { method: "POST" }, { MUSE_READ_TOKEN: token } as any)).status).toBe(404);
  });
});
