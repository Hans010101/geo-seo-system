// Notion 同步: under the shared 「TRON 情报」 page, one page per Beijing day, holding four documents in a
// fixed order (早报 / 晚报 / 行业信息流 / 竞品与价格). The two feed pages read newest first: each
// starts with a counts block, and every batch (and snapshot) is inserted right after it.
// Runs as its own queue task after each 行业动态 triage; every step is idempotent via
// claims in D1 notionSync, so overlapping or retried runs never write the same thing twice.
// Off until sysConfigs notion_sync has enabled=true and a parentPageId, and the cron worker has the
// NOTION_TOKEN secret. Block layout lives in notion-calc.ts.
import { getCloudflareEnv } from "./_core/cloudflare-env";
import { getDb, getSysConfig, setSysConfig } from "./db";
import { bjDay, bjDayStart } from "./brief-calc";
import { getCompetitorDashboard } from "./industry-metrics";
import { priceAt, toSeries } from "./market-calc";
import {
  COMPETITORS, DOC_LABEL, DOC_ORDER, MIN_IMPORTANCE, briefBlocks, childPage, chunks, dayTitle, divider, dueSnapshotHour, feedBlocks, feedStats,
  feedStatsText, isCompetitorItem, snapshotBlocks, type Block, type DocType, type FeedRow, type PriceRow,
} from "./notion-calc";

const API = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";
const SETTINGS_KEY = "notion_sync";
const STATUS_KEY = "notion_sync_status";
/** Free-plan workers get 50 external subrequests per invocation; stay well under it. */
const CALL_BUDGET = 35;
const HOUR = 3_600_000;
/** A page claim with no page id this old is a run that died mid-create: take it over. */
const STALE_CLAIM_MS = 10 * 60_000;
const PRICE_SYMBOLS = ["TRX", "BTC", "ETH", "SOL", "BNB", "XRP"];
/** Feed items per insert: two blocks each, so one Notion call of at most 100 blocks. */
const FEED_BATCH = 50;

type D1Result = { results: unknown[]; meta?: { changes?: number } };
type D1Stmt = {
  bind(...values: unknown[]): D1Stmt; all<T = unknown>(): Promise<{ results: T[] }>;
  first<T = unknown>(): Promise<T | null>; run(): Promise<D1Result>;
};
type D1Like = { prepare(sql: string): D1Stmt; batch(statements: D1Stmt[]): Promise<D1Result[]> };

async function d1(): Promise<D1Like> {
  const database = await getDb();
  if (!database) throw new Error("Database unavailable");
  return (database as unknown as { $client: D1Like }).$client;
}

// ------------------------------------------------------------------ settings
export type NotionSettings = {
  enabled: boolean;
  /** The Notion page (shared with the integration) that holds the day pages. */
  parentPageId?: string;
  /** Beijing day start of the first run: feeds start here, nothing older is pushed. */
  startedAt?: number;
  /** Optional YYYY-MM-DD: also push the 早晚报 stored since this day (history backfill). */
  backfillFrom?: string;
};

export async function getNotionSettings(): Promise<NotionSettings> {
  try {
    const raw = await getSysConfig(SETTINGS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return { ...parsed, enabled: parsed.enabled === true };
  } catch {
    return { enabled: false };
  }
}

async function saveSettings(settings: NotionSettings) {
  await setSysConfig(SETTINGS_KEY, JSON.stringify(settings));
}

/** Notion page ids come as UUIDs, bare 32-hex, or the tail of a page URL. */
export function normalizePageId(value: string | undefined): string | null {
  const path = (value || "").split(/[?#]/)[0].replace(/-/g, "");
  // The id is the last 32 hex digits of the path (a hex-looking title word may run into it).
  const hex = path.match(/[0-9a-f]{32,}/gi)?.pop()?.slice(-32);
  if (!hex) return null;
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ------------------------------------------------------------------ Notion API
class BudgetSpent extends Error {}

export class NotionClient {
  calls = 0;
  remaining() { return this.budget - this.calls; }
  constructor(private token: string, private budget = CALL_BUDGET, private fetcher: typeof fetch = (input, init) => fetch(input, init)) {}

  async request<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (this.calls >= this.budget) throw new BudgetSpent("notion call budget spent");
      this.calls++;
      const res = await this.fetcher(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Notion-Version": NOTION_VERSION,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.ok) return (await res.json()) as T;
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < 2) {
        const wait = Math.min(3, Number(res.headers.get("retry-after")) || attempt + 1);
        await new Promise(r => setTimeout(r, wait * 1000));
        continue;
      }
      const text = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`notion ${method} ${path.split("?")[0]} ${res.status}: ${text}`);
    }
  }

  /** Creates a page under `parentPageId` with its first 100 blocks and appends the rest. */
  async createPage(parentPageId: string, title: string, blocks: Block[] = []) {
    const [first = [], ...rest] = chunks(blocks);
    const page = await this.request<{ id: string }>("POST", "/pages", childPage(parentPageId, title, first));
    for (const part of rest) await this.append(page.id, part);
    return page.id;
  }

  /** Appends to the end of the page; returns the new top-level block ids. */
  async append(pageId: string, blocks: Block[]) {
    const ids: string[] = [];
    for (const part of chunks(blocks)) {
      const res = await this.request<{ results?: { id: string }[] }>("PATCH", `/blocks/${pageId}/children`, { children: part });
      ids.push(...(res.results || []).slice(-part.length).map(b => b.id));
    }
    return ids;
  }

  /** Inserts blocks, in order, right after `afterId` (later chunks go in first so the order holds). */
  async insertAfter(pageId: string, afterId: string, blocks: Block[]) {
    for (const part of chunks(blocks).reverse()) {
      await this.request("PATCH", `/blocks/${pageId}/children`, { children: part, after: afterId });
    }
  }

  async updateCallout(blockId: string, rich: unknown[]) {
    await this.request("PATCH", `/blocks/${blockId}`, { callout: { rich_text: rich } });
  }
}

// ------------------------------------------------------------------ claims
async function ensureTable(client: D1Like) {
  await client.prepare(`CREATE TABLE IF NOT EXISTS notionSync (
    key TEXT PRIMARY KEY, pageId TEXT, createdAt INTEGER NOT NULL)`).run();
}

async function claim(client: D1Like, key: string, now: number) {
  const r = await client.prepare("INSERT OR IGNORE INTO notionSync (key, pageId, createdAt) VALUES (?, NULL, ?)").bind(key, now).run();
  return (r.meta?.changes || 0) > 0;
}

async function release(client: D1Like, keys: string[]) {
  if (!keys.length) return;
  await client.batch(keys.map(k => client.prepare("DELETE FROM notionSync WHERE key = ?").bind(k)));
}

async function setPageId(client: D1Like, key: string, pageId: string) {
  await client.prepare("UPDATE notionSync SET pageId = ? WHERE key = ?").bind(pageId, key).run();
}

async function remember(client: D1Like, key: string, pageId: string, now: number) {
  await client.prepare("INSERT OR REPLACE INTO notionSync (key, pageId, createdAt) VALUES (?, ?, ?)").bind(key, pageId, now).run();
}

/**
 * The day's page under the parent and its four documents, created together on first use so they
 * always sit in DOC_ORDER (早报 and 晚报 stay empty until the brief is sent). Null while another run
 * is building them; a half-built day is finished by the next run, in order.
 */
async function dayDocs(client: D1Like, notion: NotionClient, parentId: string, day: string, now: number): Promise<Record<DocType, string> | null> {
  const rows = await client.prepare("SELECT key, pageId FROM notionSync WHERE key = ? OR key LIKE ?")
    .bind(`day:${day}`, `doc:${day}:%`).all<{ key: string; pageId: string | null }>();
  const have = new Map(rows.results.filter(r => r.pageId).map(r => [r.key, r.pageId as string]));
  const docKey = (type: DocType) => `doc:${day}:${type}`;
  const docs = () => Object.fromEntries(DOC_ORDER.map(type => [type, have.get(docKey(type))])) as Record<DocType, string>;
  if (DOC_ORDER.every(type => have.has(docKey(type)))) return docs();

  const lock = `lock:day:${day}`;
  const held = await client.prepare("SELECT createdAt FROM notionSync WHERE key = ?").bind(lock).first<{ createdAt: number }>();
  if (held && now - Number(held.createdAt) < STALE_CLAIM_MS) return null;
  if (held) await release(client, [lock]);
  if (!(await claim(client, lock, now))) return null;
  try {
    let dayId = have.get(`day:${day}`);
    if (!dayId) {
      dayId = await notion.createPage(parentId, dayTitle(day));
      await remember(client, `day:${day}`, dayId, now);
    }
    for (const type of DOC_ORDER) {
      if (have.has(docKey(type))) continue;
      const id = await notion.createPage(dayId, DOC_LABEL[type]);
      await remember(client, docKey(type), id, now);
      have.set(docKey(type), id);
    }
    return docs();
  } finally {
    await release(client, [lock]);
  }
}

/**
 * The counts block at the top of a feed page: everything else on the page is inserted after it, so the
 * page reads newest first. Made when the page is first written to (it is then empty, so it lands on top).
 */
async function feedAnchor(client: D1Like, notion: NotionClient, day: string, kind: "industry" | "competitor", pageId: string, now: number) {
  const key = `anchor:${day}:${kind}`;
  const row = await client.prepare("SELECT pageId, createdAt FROM notionSync WHERE key = ?").bind(key).first<{ pageId: string | null; createdAt: number }>();
  if (row?.pageId) return row.pageId;
  if (row && now - Number(row.createdAt) < STALE_CLAIM_MS) return null;
  if (row) await release(client, [key]);
  if (!(await claim(client, key, now))) return null;
  try {
    const [id] = await notion.append(pageId, [feedStats(kind, [])]);
    if (!id) throw new Error("notion append returned no block id");
    await setPageId(client, key, id);
    return id;
  } catch (error) {
    await release(client, [key]);
    throw error;
  }
}

async function refreshStats(client: D1Like, notion: NotionClient, kind: "industry" | "competitor", pageId: string, anchorId: string) {
  const prefix = `item:${kind}:`;
  const rows = await client.prepare(`SELECT n.category, n.importance, n.entities FROM notionSync s
    JOIN industryNews n ON n.id = substr(s.key, ?) WHERE s.key LIKE ? AND s.pageId = ?`)
    .bind(prefix.length + 1, `${prefix}%`, pageId).all<Pick<FeedRow, "category" | "importance" | "entities">>();
  await notion.updateCallout(anchorId, feedStatsText(kind, rows.results));
}

// ------------------------------------------------------------------ the sync
type Summary = { briefs: number; industry: number; competitor: number; snapshot: number | null; calls: number; errors: string[] };

const FEED_COLUMNS = "n.id, n.source, n.url, n.summary, n.title, n.publishedAt, n.fetchedAt, n.category, n.importance, n.entities, n.tron, n.tronNote, n.sourceCount, n.sources";

async function pendingFeed(client: D1Like, kind: "industry" | "competitor", since: number) {
  const rows = await client.prepare(`SELECT ${FEED_COLUMNS} FROM industryNews n
    WHERE n.status = 'done' AND n.importance >= ? AND n.fetchedAt >= ?
      ${kind === "competitor" ? `AND (${COMPETITORS.map(c => `n.entities LIKE '%"${c}"%'`).join(" OR ")})` : ""}
      AND NOT EXISTS (SELECT 1 FROM notionSync s WHERE s.key = 'item:${kind}:' || n.id)
    ORDER BY n.publishedAt LIMIT 300`).bind(MIN_IMPORTANCE, since).all<FeedRow>();
  return kind === "competitor" ? rows.results.filter(isCompetitorItem) : rows.results;
}

/** The day page an item goes on: the Beijing day it was published, unless that is outside the window (then the day it was fetched). */
export function feedDay(row: Pick<FeedRow, "publishedAt" | "fetchedAt">, since: number, now: number) {
  return row.publishedAt >= bjDayStart(since) && row.publishedAt <= now ? bjDay(row.publishedAt) : bjDay(row.fetchedAt ?? now);
}

async function syncFeed(client: D1Like, notion: NotionClient, parentId: string, kind: "industry" | "competitor", since: number, now: number) {
  const rows = await pendingFeed(client, kind, since);
  const byDay = new Map<string, FeedRow[]>();
  for (const r of rows) {
    const day = feedDay(r, since, now);
    byDay.set(day, [...(byDay.get(day) || []), r]);
  }
  let done = 0;
  for (const day of Array.from(byDay.keys()).sort()) {
    const docs = await dayDocs(client, notion, parentId, day, now);
    if (!docs) continue;
    const pageId = docs[kind];
    const anchor = await feedAnchor(client, notion, day, kind, pageId, now);
    if (!anchor) continue;
    let added = 0;
    // Oldest batch first: each insert lands on top, so the page ends newest first.
    for (const batch of chunks(byDay.get(day)!, FEED_BATCH)) {
      if (notion.remaining() < 2) break; // keep one call for the counts
      const results = await client.batch(batch.map(r =>
        client.prepare("INSERT OR IGNORE INTO notionSync (key, pageId, createdAt) VALUES (?, ?, ?)").bind(`item:${kind}:${r.id}`, pageId, now)));
      const mine = batch.filter((_, i) => (results[i]?.meta?.changes || 0) > 0);
      if (!mine.length) continue;
      try {
        await notion.insertAfter(pageId, anchor, feedBlocks(mine, kind));
      } catch (error) {
        await release(client, mine.map(r => `item:${kind}:${r.id}`));
        if (added) await refreshStats(client, notion, kind, pageId, anchor).catch(() => undefined);
        throw error;
      }
      added += mine.length;
    }
    if (added) await refreshStats(client, notion, kind, pageId, anchor);
    done += added;
  }
  return done;
}

async function syncBriefs(client: D1Like, notion: NotionClient, parentId: string, fromDay: string, now: number) {
  // Sent briefs, or ones whose send is long overdue (sending switched off); a few per run.
  const rows = await client.prepare(`SELECT d.id, d.day, d.kind, d.data FROM dailyBriefs d
    WHERE d.day >= ? AND (d.deliveredAt IS NOT NULL OR d.generatedAt < ?)
      AND NOT EXISTS (SELECT 1 FROM notionSync s WHERE s.key = 'brief:' || d.id)
    ORDER BY d.id LIMIT 3`).bind(fromDay, now - 20 * 60_000).all<{ id: string; day: string; kind: string; data: string }>();
  let done = 0;
  for (const row of rows.results) {
    const key = `brief:${row.id}`;
    if (!(await claim(client, key, now))) continue;
    try {
      const docs = await dayDocs(client, notion, parentId, row.day, now);
      if (!docs) { await release(client, [key]); continue; }
      const pageId = docs[row.kind === "pm" ? "pm" : "am"];
      await notion.append(pageId, briefBlocks(JSON.parse(row.data)));
      await setPageId(client, key, pageId);
      done++;
    } catch (error) {
      await release(client, [key]);
      throw error;
    }
  }
  return done;
}

async function priceRows(client: D1Like, now: number): Promise<PriceRow[]> {
  const rows = await client.prepare(`SELECT symbol, ts, price FROM marketPrices WHERE ts >= ? AND symbol IN (${PRICE_SYMBOLS.map(() => "?").join(",")}) ORDER BY ts`)
    .bind(now - 8 * 24 * HOUR, ...PRICE_SYMBOLS).all<{ symbol: string; ts: number; price: number }>();
  const series = toSeries(rows.results);
  const change = (points: [number, number][], last: [number, number], span: number) => {
    const before = priceAt(points, last[0] - span, 6 * HOUR);
    return before ? Math.round(((last[1] - before) / before) * 10000) / 100 : null;
  };
  return PRICE_SYMBOLS.map(symbol => {
    const points = series[symbol] || [];
    const last = points[points.length - 1];
    return last
      ? { symbol, price: last[1], change24h: change(points, last, 24 * HOUR), change7d: change(points, last, 7 * 24 * HOUR) }
      : { symbol, price: null, change24h: null, change7d: null };
  });
}

async function syncSnapshot(client: D1Like, notion: NotionClient, parentId: string, now: number) {
  const hour = dueSnapshotHour(now);
  if (hour === null) return null;
  const day = bjDay(now);
  const key = `snap:${day}:${hour}`;
  const seen = await client.prepare("SELECT 1 AS x FROM notionSync WHERE key = ?").bind(key).first();
  if (seen) return null;
  const docs = await dayDocs(client, notion, parentId, day, now);
  if (!docs) return null;
  const pageId = docs.competitor;
  const anchor = await feedAnchor(client, notion, day, "competitor", pageId, now);
  if (!anchor || !(await claim(client, key, now))) return null;
  try {
    const [prices, dash] = await Promise.all([priceRows(client, now), getCompetitorDashboard(now)]);
    await notion.insertAfter(pageId, anchor, [...snapshotBlocks(hour, prices, dash), divider()]);
    await setPageId(client, key, pageId);
    return hour;
  } catch (error) {
    await release(client, [key]);
    throw error;
  }
}

export async function syncNotion(now = Date.now()): Promise<Summary | { skipped: string }> {
  const settings = await getNotionSettings();
  if (!settings.enabled) return { skipped: "disabled" };
  const token = String(getCloudflareEnv().NOTION_TOKEN || "").trim();
  if (!token) return { skipped: "no NOTION_TOKEN" };
  const parent = normalizePageId(settings.parentPageId);
  if (!parent) return { skipped: "no parentPageId" };

  const client = await d1();
  await ensureTable(client);
  const notion = new NotionClient(token);
  const summary: Summary = { briefs: 0, industry: 0, competitor: 0, snapshot: null, calls: 0, errors: [] };

  if (!settings.startedAt) { settings.startedAt = bjDayStart(now); await saveSettings(settings); }
  // From the start of yesterday: late items still reach yesterday's page.
  const feedSince = Math.max(settings.startedAt, bjDayStart(now) - 24 * HOUR);
  const steps: [string, () => Promise<void>][] = [
    ["briefs", async () => { summary.briefs = await syncBriefs(client, notion, parent, settings.backfillFrom || bjDay(settings.startedAt!), now); }],
    ["industry", async () => { summary.industry = await syncFeed(client, notion, parent, "industry", feedSince, now); }],
    ["competitor", async () => { summary.competitor = await syncFeed(client, notion, parent, "competitor", feedSince, now); }],
    ["snapshot", async () => { summary.snapshot = await syncSnapshot(client, notion, parent, now); }],
  ];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (error) {
      summary.errors.push(`${name}: ${String((error as Error).message).slice(0, 200)}`);
      if (error instanceof BudgetSpent) break; // the next run picks up the rest
    }
  }
  summary.calls = notion.calls;
  await setSysConfig(STATUS_KEY, JSON.stringify({ at: now, ...summary })).catch(() => undefined);
  return summary;
}
