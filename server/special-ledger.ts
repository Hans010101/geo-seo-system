// 专项台账同步到云盘：本机 drive_sync.py 取每个专项的条目和截图写进 Google Drive，再把新位置写回专项。
import { parseRule, postKey, ruleText, type SpecialD1 } from "./special-auto";
import { COMPLAINT_CATEGORIES, latestComplaints } from "./special-complaints";

export type LedgerTopic = { slug: string; name: string; status: string; establishedAt: number | null; words: string; links: DriveLinks };
export type DriveLinks = { sheetUrl: string | null; driveUrl: string | null; screenshotsUrl: string | null };

export async function ledgerTopics(client: SpecialD1): Promise<LedgerTopic[]> {
  const rows = await client.prepare("SELECT slug, name, status, COALESCE(establishedAt, createdAt) establishedAt, rule, keywords, sheetUrl, driveUrl, screenshotsUrl FROM specialTopics ORDER BY COALESCE(establishedAt, createdAt) DESC")
    .all<{ slug: string; name: string; status: string; establishedAt: number | null; rule: string | null; keywords: string | null } & DriveLinks>();
  return rows.results.map(t => {
    const rule = parseRule(t.rule);
    return {
      slug: t.slug, name: t.name, status: t.status, establishedAt: t.establishedAt === null ? null : Number(t.establishedAt),
      words: rule ? ruleText(rule) : t.keywords ?? "", links: { sheetUrl: t.sheetUrl, driveUrl: t.driveUrl, screenshotsUrl: t.screenshotsUrl },
    };
  });
}

const shotName = (url: string | null) => /^\/api\/special\/shot\/(\d{12}-[0-9a-f]{24}(?:-r)?\.jpg)$/.exec(url ?? "")?.[1] ?? null;

/** One topic's ledger with the latest complaint of every post. shot / receipt: files this system holds; shotUrl: older ones kept elsewhere. */
export async function ledgerEntries(client: SpecialD1, slug: string) {
  const [rows, complaints] = await Promise.all([
    client.prepare(`SELECT seq, title, platform, url, publishedAt, author, readCount, sentiment, summary, firstSeenDate, linkStatus, deadFoundAt, complained, complaintCount,
      evidenced, screenshotUrl, screenshotFile, note FROM specialEntries WHERE topicSlug = ? ORDER BY seq`).bind(slug).all<Record<string, any>>(),
    latestComplaints(client),
  ]);
  return rows.results.map(r => {
    const c = complaints.get(postKey(r.url) ?? "");
    return {
      seq: Number(r.seq), title: r.title, platform: r.platform, url: r.url, publishedAt: r.publishedAt === null ? null : Number(r.publishedAt), author: r.author,
      readCount: r.readCount, sentiment: r.sentiment, summary: r.summary, firstSeenDate: r.firstSeenDate, dead: r.linkStatus === "dead", deadFoundAt: r.deadFoundAt,
      complained: !!r.complained, complaintCount: Number(r.complaintCount ?? 0), evidenced: !!r.evidenced, note: r.note,
      shot: shotName(r.screenshotUrl), shotUrl: shotName(r.screenshotUrl) ? null : r.screenshotUrl, shotFile: r.screenshotFile,
      complaint: c && c.state !== "clear" ? { state: c.state, category: c.category ? COMPLAINT_CATEGORIES[c.category] : null, statement: c.statement, submittedAt: c.submittedAt, error: c.error, receipt: shotName(c.receipt) } : null,
    };
  });
}

const DRIVE_URL = {
  sheetUrl: /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]{20,80}\/edit$/,
  driveUrl: /^https:\/\/drive\.google\.com\/drive\/folders\/[\w-]{20,80}$/,
  screenshotsUrl: /^https:\/\/drive\.google\.com\/drive\/folders\/[\w-]{20,80}$/,
};

/** Where a topic's files now are; only Google Drive addresses are accepted. */
export function parseDriveLinks(value: unknown): { slug: string } & { [K in keyof DriveLinks]: string } {
  const v = (value ?? {}) as Record<string, unknown>;
  if (typeof v.slug !== "string" || !v.slug || v.slug.length > 80) throw new Error("Invalid slug");
  for (const [k, re] of Object.entries(DRIVE_URL)) if (typeof v[k] !== "string" || !re.test(v[k] as string)) throw new Error(`Invalid ${k}`);
  return { slug: v.slug, sheetUrl: v.sheetUrl as string, driveUrl: v.driveUrl as string, screenshotsUrl: v.screenshotsUrl as string };
}

export async function saveDriveLinks(client: SpecialD1, l: ReturnType<typeof parseDriveLinks>, now = Date.now()) {
  const res = await client.prepare("UPDATE specialTopics SET sheetUrl = ?, driveUrl = ?, screenshotsUrl = ?, updatedAt = ? WHERE slug = ?")
    .bind(l.sheetUrl, l.driveUrl, l.screenshotsUrl, now, l.slug).run();
  return { updated: Number(res.meta?.changes ?? 0) };
}
