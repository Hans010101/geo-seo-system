/**
 * D1 rejects statements while the database is overloaded; the condition usually clears within
 * seconds. Retry only that rejection, so a burst of dashboard queries doesn't drop posts.
 * D1 reports overload instead of running the statement, so repeating a write is safe here;
 * other errors, where a write may have gone through, are passed on.
 */
const DELAYS_MS = [1_500, 4_000, 8_000];
/** Total wait allowed per request, well under the Mac collector's 90 s timeout. */
const BUDGET_MS = 30_000;

export const isD1Overloaded = (error: unknown) => /D1 DB is overloaded/i.test(String((error as Error)?.message ?? error));

type Options = { delaysMs?: number[]; budgetMs?: number; sleep?: (ms: number) => Promise<void> };

export function withD1Retry(db: D1Database, options: Options = {}): D1Database {
  const delays = options.delaysMs ?? DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let budget = options.budgetMs ?? BUDGET_MS;
  const originals = new WeakMap<object, D1PreparedStatement>();

  const retry = async <T>(run: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try { return await run(); }
      catch (error) {
        const delay = delays[attempt];
        if (delay === undefined || delay > budget || !isD1Overloaded(error)) throw error;
        budget -= delay;
        await sleep(delay);
      }
    }
  };

  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      run: () => retry(() => statement.run()),
      all: () => retry(() => statement.all()),
      first: (...args: [string]) => retry(() => statement.first(...args)),
      raw: (...args: [{ columnNames: true }]) => retry(() => statement.raw(...args)),
    } as unknown as D1PreparedStatement;
    originals.set(wrapped, statement);
    return wrapped;
  };

  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => retry(() => db.batch(statements.map(s => originals.get(s) ?? s))),
  } as unknown as D1Database;
}
