// Notion 同步: four documents per Beijing day in one Notion database (早报 / 晚报 / 行业信息流 /
// 竞品与价格). Runs as its own queue task after each 行业动态 triage; every step is idempotent via
// claims in D1 notionSync, so overlapping or retried runs never write the same thing twice.
// Off until sysConfigs notion_sync has enabled=true and a parentPageId, and the cron worker has the
// NOTION_TOKEN secret. Block layout lives in notion-calc.ts.
import { getCloudflareEnv } from "./_core/cloudflare-env";
import { getDb, getSysConfig, setSysConfig } from "./db";
import { bjDay, bjDayStart } from "./brief-calc";
import { getCompetitorDashboard } from "./industry-metrics";
import { priceAt, toSeries } from "./market-calc";
import {
  COMPETITORS, MIN_IMPORTANCE, briefBlocks, chunks, databaseSchema, dueSnapshotHour, feedBlock, feedIntro, isCompetitorItem,
  pageProperties, snapshotBlocks, type Block, type DocType, type FeedRow, type PriceRow,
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
  /** The Notion page (shared with the integration) that holds the database. */
  parentPageId?: string;
  /** Created on the first run. */
  databaseId?: string;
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

  createDatabase(parentPageId: string) {
    return this.request<{ id: string }>("POST", "/databases", databaseSchema(parentPageId));
  }

  /** Creates the page with its first 100 blocks and appends the rest. */
  async createPage(databaseId: string, day: string, type: DocType, blocks: Block[]) {
    const [first = [], ...rest] = chunks(blocks);
    const page = await this.request<{ id: string }>("POST", "/pages", {
      parent: { database_id: databaseId }, properties: pageProperties(day, type), children: first,
    });
    for (const part of rest) await this.append(page.id, part);
    return page.id;
  }

  async append(pageId: string, blocks: Block[]) {
    for (const part of chunks(blocks)) await this.request("PATCH", `/blocks/${pageId}/children`, { children: part });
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

/** The day's page for a feed, created on first use; null while another run is creating it. */
async function dayPage(client: D1Like, notion: NotionClient, databaseId: string, day: string, type: "industry" | "competitor", now: number) {
  const key = `page:${day}:${type}`;
  const row = await client.prepare("SELECT pageId, createdAt FROM notionSync WHERE key = ?").bind(key).first<{ pageId: string | null; createdAt: number }>();
  if (row?.pageId) return row.pageId;
  if (row && now - Number(row.createdAt) < STALE_CLAIM_MS) return null;
  if (row) await release(client, [key]);
  if (!(await claim(client, key, now))) return null;
  try {
    const pageId = await notion.createPage(databaseId, day, type, feedIntro(type, day));
    await setPageId(client, key, pageId);
    return pageId;
  } catch (error) {
    await release(client, [key]);
    throw error;
  }
}

// ------------------------------------------------------------------ the sync
type Summary = { briefs: number; industry: number; competitor: number; snapshot: number | null; calls: number; errors: string[] };

const FEED_COLUMNS = "n.id, n.source, n.url, n.summary, n.title, n.publishedAt, n.category, n.importance, n.entities, n.tron, n.tronNote, n.sourceCount, n.sources";

async function pendingFeed(client: D1Like, kind: "industry" | "competitor", since: number) {
  const rows = await client.prepare(`SELECT ${FEED_COLUMNS} FROM industryNews n
    WHERE n.status = 'done' AND n.importance >= ? AND n.fetchedAt >= ?
      ${kind === "competitor" ? `AND (${COMPETITORS.map(c => `n.entities LIKE '%"${c}"%'`).join(" OR ")})` : ""}
      AND NOT EXISTS (SELECT 1 FROM notionSync s WHERE s.key = 'item:${kind}:' || n.id)
    ORDER BY n.publishedAt LIMIT 120`).bind(MIN_IMPORTANCE, since).all<FeedRow>();
  return kind === "competitor" ? rows.results.filter(isCompetitorItem) : rows.results;
}

async function syncFeed(client: D1Like, notion: NotionClient, databaseId: string, kind: "industry" | "competitor", since: number, now: number) {
  const rows = await pendingFeed(client, kind, since);
  if (!rows.length) return 0;
  const pageId = await dayPage(client, notion, databaseId, bjDay(now), kind, now);
  if (!pageId) return 0;
  const results = await client.batch(rows.map(r =>
    client.prepare("INSERT OR IGNORE INTO notionSync (key, pageId, createdAt) VALUES (?, ?, ?)").bind(`item:${kind}:${r.id}`, pageId, now)));
  const mine = rows.filter((_, i) => (results[i]?.meta?.changes || 0) > 0);
  if (!mine.length) return 0;
  try {
    await notion.append(pageId, mine.map(r => feedBlock(r, kind)));
  } catch (error) {
    await release(client, mine.map(r => `item:${kind}:${r.id}`));
    throw error;
  }
  return mine.length;
}

async function syncBriefs(client: D1Like, notion: NotionClient, databaseId: string, fromDay: string, now: number) {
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
      const kind = row.kind === "pm" ? "pm" : "am";
      const pageId = await notion.createPage(databaseId, row.day, kind, briefBlocks(JSON.parse(row.data)));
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

async function syncSnapshot(client: D1Like, notion: NotionClient, databaseId: string, now: number) {
  const hour = dueSnapshotHour(now);
  if (hour === null) return null;
  const day = bjDay(now);
  const key = `snap:${day}:${hour}`;
  const seen = await client.prepare("SELECT 1 AS x FROM notionSync WHERE key = ?").bind(key).first();
  if (seen) return null;
  const pageId = await dayPage(client, notion, databaseId, day, "competitor", now);
  if (!pageId || !(await claim(client, key, now))) return null;
  try {
    const [prices, dash] = await Promise.all([priceRows(client, now), getCompetitorDashboard(now)]);
    await notion.append(pageId, snapshotBlocks(hour, prices, dash));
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
  if (!parent && !settings.databaseId) return { skipped: "no parentPageId" };

  const client = await d1();
  await ensureTable(client);
  const notion = new NotionClient(token);
  const summary: Summary = { briefs: 0, industry: 0, competitor: 0, snapshot: null, calls: 0, errors: [] };

  let changed = false;
  if (!settings.startedAt) { settings.startedAt = bjDayStart(now); changed = true; }
  if (!settings.databaseId) { settings.databaseId = (await notion.createDatabase(parent!)).id; changed = true; }
  if (changed) await saveSettings(settings);
  const databaseId = settings.databaseId;
  const feedSince = Math.max(settings.startedAt, now - 36 * HOUR);
  const steps: [string, () => Promise<void>][] = [
    ["briefs", async () => { summary.briefs = await syncBriefs(client, notion, databaseId, settings.backfillFrom || bjDay(settings.startedAt!), now); }],
    ["industry", async () => { summary.industry = await syncFeed(client, notion, databaseId, "industry", feedSince, now); }],
    ["competitor", async () => { summary.competitor = await syncFeed(client, notion, databaseId, "competitor", feedSince, now); }],
    ["snapshot", async () => { summary.snapshot = await syncSnapshot(client, notion, databaseId, now); }],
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
