import { describe, expect, it, vi } from "vitest";
import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { withD1Retry } from "./d1-retry";

const overloaded = () => new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");

function fakeDb(failures: Error[]) {
  const execute = vi.fn(async () => { const error = failures.shift(); if (error) throw error; return { results: [{ n: 1 }], meta: { changes: 1 } }; });
  const statement: any = { bind: vi.fn(() => statement), run: execute, all: execute, first: execute, raw: execute };
  const batch = vi.fn(async (statements: unknown[]) => { await execute(); return statements.map(() => ({ results: [] })); });
  return { db: { prepare: vi.fn(() => statement), batch } as any, statement, execute, batch };
}

describe("withD1Retry", () => {
  it("waits and retries while D1 is overloaded", async () => {
    const { db, execute } = fakeDb([overloaded(), overloaded()]);
    const sleep = vi.fn(async () => {});
    await expect(withD1Retry(db, { sleep }).prepare("SELECT 1").bind(1).run()).resolves.toMatchObject({ meta: { changes: 1 } });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1_500], [4_000]]);
  });
  it("does not retry other errors", async () => {
    const { db, execute } = fakeDb([new Error("D1_ERROR: UNIQUE constraint failed")]);
    await expect(withD1Retry(db, { sleep: async () => {} }).prepare("INSERT").run()).rejects.toThrow("UNIQUE");
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("gives up after the last delay and shares one time budget per request", async () => {
    const { db, execute } = fakeDb(Array.from({ length: 20 }, overloaded));
    const wrapped = withD1Retry(db, { delaysMs: [10, 10], budgetMs: 30, sleep: async () => {} });
    await expect(wrapped.prepare("SELECT 1").all()).rejects.toThrow("overloaded");
    expect(execute).toHaveBeenCalledTimes(3);
    await expect(wrapped.prepare("SELECT 1").all()).rejects.toThrow("overloaded");
    expect(execute).toHaveBeenCalledTimes(5);
  });
  it("hands D1 its own statements in a batch", async () => {
    const { db, statement, batch } = fakeDb([overloaded()]);
    const wrapped = withD1Retry(db, { sleep: async () => {} });
    await wrapped.batch([wrapped.prepare("INSERT").bind(1)]);
    expect(batch).toHaveBeenCalledTimes(2);
    expect(batch.mock.calls[1][0][0]).toBe(statement);
  });
  it("works underneath drizzle", async () => {
    const { db, execute } = fakeDb([overloaded()]);
    expect(await drizzle(withD1Retry(db, { sleep: async () => {} })).all(sql`SELECT 1 AS n`)).toEqual([{ n: 1 }]);
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
