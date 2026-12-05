// 行业快讯 → Telegram: after each 行业动态 triage, the newly kept items (importance >= minImportance)
// go to the bound Telegram chat as one message, split when long. Sent through dispatchNotification,
// so the chat's 静默时段 holds them back (they go out with the first run after it). Each item is
// claimed in D1 tgFeedPushed before sending and released if nothing was delivered, so items are
// pushed once. Off until sysConfigs industry_tg_feed has enabled=true.
import { getDb, getSysConfig, setSysConfig } from "./db";
import { dispatchNotification } from "./_core/notification";
import { bjHHMM } from "./brief-calc";
import { CATEGORIES, INDUSTRY_SOURCES } from "./industry-calc";

const SETTINGS_KEY = "industry_tg_feed";
const HOUR = 3_600_000;
/** Items per run; a backlog (e.g. after quiet hours) drains over the next runs. */
const MAX_ITEMS = 40;
/** Telegram caps a message at 4096 characters; leave room for the title. */
const MAX_CHARS = 3500;

export type TgFeedSettings = { enabled: boolean; minImportance: number; startedAt?: number };

export async function getTgFeedSettings(): Promise<TgFeedSettings> {
  try {
    const parsed = JSON.parse((await getSysConfig(SETTINGS_KEY)) || "{}");
    return { ...parsed, enabled: parsed.enabled === true, minImportance: Number(parsed.minImportance) || 3 };
  } catch {
    return { enabled: false, minImportance: 3 };
  }
}

// ------------------------------------------------------------------ message layout (pure)
export type TgFeedRow = {
  id: string; source: string; url: string; summary: string | null; title: string; publishedAt: number;
  category: string | null; importance: number | null; tron: number | null; tronNote: string | null; sources: string | null;
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const catLabel = (key: string | null) => CATEGORIES.find(c => c.key === key)?.label || "其他";
const srcLabel = (key: string) => INDUSTRY_SOURCES[key]?.label || key;

function sourceText(row: TgFeedRow) {
  const names = Array.from(new Set((row.sources || row.source).split(",").map(s => srcLabel(s.trim())).filter(Boolean)));
  if (!names.length) return "原文";
  return names.length > 2 ? `${names.slice(0, 2).join(" · ")} 等 ${names.length} 家` : names.join(" · ");
}

/** One item: 🔴/🟠 and bold for importance 5/4, then time · tag · source (the link), then the TRON note. */
export function itemHtml(row: TgFeedRow) {
  const importance = row.importance ?? 0;
  const mark = importance >= 5 ? "🔴 " : importance >= 4 ? "🟠 " : "";
  const summary = esc(row.summary || row.title);
  const link = /^https?:\/\//.test(row.url) ? `<a href="${esc(row.url)}">${esc(sourceText(row))}</a>` : esc(sourceText(row));
  return [
    `${mark}${importance >= 4 ? `<b>${summary}</b>` : summary}`,
    `${bjHHMM(row.publishedAt)} · ${esc(catLabel(row.category))} · ${link}`,
    ...(row.tron && row.tronNote ? [`🟡 TRON：${esc(row.tronNote)}`] : []),
  ].join("\n");
}

function itemText(row: TgFeedRow) {
  return `${row.summary || row.title}\n${bjHHMM(row.publishedAt)} · ${catLabel(row.category)} · ${sourceText(row)} ${row.url}`;
}

/** Newest first, split into messages under Telegram's length limit. */
export function feedMessages(rows: TgFeedRow[]) {
  const sorted = [...rows].sort((a, b) => b.publishedAt - a.publishedAt);
  const parts: TgFeedRow[][] = [];
  let size = 0;
  for (const row of sorted) {
    const len = itemHtml(row).length + 2;
    if (!parts.length || size + len > MAX_CHARS) { parts.push([]); size = 0; }
    parts[parts.length - 1].push(row);
    size += len;
  }
  return parts.map((part, i) => ({
    ids: part.map(r => r.id),
    title: `📰 行业快讯 · ${part.length} 条${parts.length > 1 ? `（${i + 1}/${parts.length}）` : ""}`,
    html: part.map(itemHtml).join("\n\n"),
    content: part.map(itemText).join("\n\n"),
  }));
}

// ------------------------------------------------------------------ push
type D1Stmt = {
  bind(...values: unknown[]): D1Stmt; all<T = unknown>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
};
type D1Like = { prepare(sql: string): D1Stmt; batch(statements: D1Stmt[]): Promise<{ meta?: { changes?: number } }[]> };

async function d1(): Promise<D1Like> {
  const database = await getDb();
  if (!database) throw new Error("Database unavailable");
  return (database as unknown as { $client: D1Like }).$client;
}

export async function pushIndustryFeed(now = Date.now()): Promise<{ skipped: string } | { pending: number; sent: number }> {
  const settings = await getTgFeedSettings();
  if (!settings.enabled) return { skipped: "disabled" };
  // Start from the moment it was switched on: no flood of older items.
  if (!settings.startedAt) {
    settings.startedAt = now;
    await setSysConfig(SETTINGS_KEY, JSON.stringify(settings));
  }
  const client = await d1();
  await client.prepare("CREATE TABLE IF NOT EXISTS tgFeedPushed (id TEXT PRIMARY KEY, pushedAt INTEGER NOT NULL)").run();
  const rows = (await client.prepare(`SELECT n.id, n.source, n.url, n.summary, n.title, n.publishedAt, n.category, n.importance,
      n.tron, n.tronNote, n.sources FROM industryNews n
    WHERE n.status = 'done' AND n.importance >= ? AND n.fetchedAt >= ?
      AND NOT EXISTS (SELECT 1 FROM tgFeedPushed p WHERE p.id = n.id)
    ORDER BY n.publishedAt DESC LIMIT ?`)
    .bind(settings.minImportance, Math.max(settings.startedAt, now - 24 * HOUR), MAX_ITEMS).all<TgFeedRow>()).results;
  if (!rows.length) return { pending: 0, sent: 0 };

  const claims = await client.batch(rows.map(r => client.prepare("INSERT OR IGNORE INTO tgFeedPushed (id, pushedAt) VALUES (?, ?)").bind(r.id, now)));
  const mine = rows.filter((_, i) => (claims[i]?.meta?.changes || 0) > 0);
  const release = (ids: string[]) => ids.length
    ? client.batch(ids.map(id => client.prepare("DELETE FROM tgFeedPushed WHERE id = ?").bind(id))) : Promise.resolve([]);

  let sent = 0;
  const messages = feedMessages(mine);
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const result = await dispatchNotification({ messageType: "batch_summary", severity: "medium", title: m.title, content: m.content, html: m.html })
      .catch(() => ({ attempted: 0, sent: 0 }));
    if (result.sent > 0) { sent += m.ids.length; continue; }
    // Quiet hours, unbound chat or a failed send: put this and the rest back for the next run.
    await release(messages.slice(i).flatMap(x => x.ids));
    break;
  }
  return { pending: mine.length, sent };
}
