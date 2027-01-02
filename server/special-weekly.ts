// 专项报告：按北京日期统计各专项的收录、失效、取证和投诉次数。直接由台账计算，不另存一份。
import { getDb } from "./db";
import { postKey, type SpecialD1 } from "./special-auto";
import { MUSE_COMPLAINTS } from "./special-history";
import { dateRangePeriod, formatReportDate, parsePeriod, weeklyPeriodOf, type ReportPeriod } from "../shared/report-period";

export type SpecialCounts = { added: number; dead: number; removed: number; evidenced: number; complaints: number };
export type SpecialReportRow = SpecialCounts & {
  slug: string; name: string; isNew: boolean; active: boolean;
  /** Everything up to the end of the period. */
  total: SpecialCounts;
};
export type SpecialReport = {
  reportPeriod: string; topics: SpecialReportRow[]; newTopics: number; sum: SpecialCounts; sumTotal: SpecialCounts;
  /** A post filed under several topics counted once. */
  unique: Omit<SpecialCounts, "complaints">;
  previous: SpecialCounts | null;
  platforms: ({ platform: string } & Omit<SpecialCounts, "complaints">)[];
};
export type SpecialReportEntry = {
  topic: string; seq: number; title: string; platform: string; author: string | null; url: string | null; publishedAt: number | null;
  filedDay: string; deadDay: string | null; evidenced: boolean; screenshotUrl: string | null; complaints: number;
};

export type TopicInput = { slug: string; name: string; status: string; establishedAt: number | null; createdAt: number };
export type EntryInput = {
  topicSlug: string; platform: string; url: string | null; seq: number; firstSeenDate: string; deadFoundAt: string | null; linkStatus: string;
  evidenced: number; screenshotFile: string | null; complained: number;
};
export type ComplaintInput = { postKey: string; submittedAt: number };

/** The day a picture was made stands in its file name (2026-12-30-012-…, 20261230-…, 202701021633-…). */
export function evidenceDay(e: Pick<EntryInput, "evidenced" | "screenshotFile" | "firstSeenDate">): string | null {
  if (!e.evidenced) return null;
  const m = /^(20\d\d)-?(\d\d)-?(\d\d)/.exec(e.screenshotFile ?? "");
  return m ? `${m[1]}-${m[2]}-${m[3]}` : e.firstSeenDate.slice(0, 10);
}

const zero = (): SpecialCounts => ({ added: 0, dead: 0, removed: 0, evidenced: 0, complaints: 0 });
const KEYS = ["added", "dead", "removed", "evidenced", "complaints"] as const;
const addUp = (rows: SpecialCounts[]) => rows.reduce((s, r) => { for (const k of KEYS) s[k] += r[k]; return s; }, zero());

export function buildSpecialReport(period: ReportPeriod, topics: TopicInput[], entries: EntryInput[], complaints: ComplaintInput[],
  history: Record<string, Record<string, number>> = MUSE_COMPLAINTS, comparePrevious = true): SpecialReport {
  const from = formatReportDate(period.startMs), to = formatReportDate(period.endMs - 1);
  const inside = (d: string | null) => d !== null && d >= from && d <= to;
  const before = (d: string | null) => d !== null && d <= to;
  const sent = new Map<string, string[]>();
  for (const c of complaints) sent.set(c.postKey, [...(sent.get(c.postKey) ?? []), formatReportDate(c.submittedAt)]);
  const seen = { added: new Set<string>(), dead: new Set<string>(), removed: new Set<string>(), evidenced: new Set<string>() };
  const platforms = new Map<string, Record<keyof typeof seen, Set<string>>>();

  // A topic brings older posts and complaints along; they are not counted for weeks before it existed.
  const rows: SpecialReportRow[] = topics.filter(t => before(formatReportDate(Number(t.establishedAt ?? t.createdAt)))).map(t => {
    const week = zero(), total = zero();
    const days = new Map<string, string[]>();
    for (const e of entries) {
      if (e.topicSlug !== t.slug) continue;
      const key = postKey(e.url) ?? `${e.topicSlug}#${e.seq}`;
      if (sent.has(key)) days.set(key, sent.get(key)!);
      const deadDay = e.linkStatus === "dead" ? (e.deadFoundAt ?? e.firstSeenDate).slice(0, 10) : null;
      const at = { added: e.firstSeenDate.slice(0, 10), dead: deadDay, removed: e.complained ? deadDay : null, evidenced: evidenceDay(e) };
      for (const k of ["added", "dead", "removed", "evidenced"] as const) {
        if (before(at[k])) total[k]++;
        if (!inside(at[k])) continue;
        week[k]++;
        seen[k].add(key);
        const name = e.platform === "视频号" ? "微信视频号" : e.platform;
        if (!platforms.has(name)) platforms.set(name, { added: new Set(), dead: new Set(), removed: new Set(), evidenced: new Set() });
        platforms.get(name)![k].add(key);
      }
    }
    for (const d of Array.from(days.values()).flat()) { if (before(d)) total.complaints++; if (inside(d)) week.complaints++; }
    for (const [d, n] of Object.entries(history[t.slug] ?? {})) { if (before(d)) total.complaints += n; if (inside(d)) week.complaints += n; }
    return { slug: t.slug, name: t.name, active: t.status === "active", isNew: inside(formatReportDate(Number(t.establishedAt ?? t.createdAt))), ...week, total };
  }).filter(r => r.isNew || KEYS.some(k => r[k] > 0)).sort((a, b) => b.added - a.added || b.complaints - a.complaints);

  const length = period.endMs - period.startMs;
  const previous = comparePrevious
    ? buildSpecialReport(dateRangePeriod({ startDate: formatReportDate(period.startMs - length), endDate: formatReportDate(period.startMs - 1) }), topics, entries, complaints, history, false)
    : null;
  return {
    reportPeriod: period.reportPeriod, topics: rows, newTopics: rows.filter(r => r.isNew).length,
    sum: addUp(rows), sumTotal: addUp(rows.map(r => r.total)),
    unique: { added: seen.added.size, dead: seen.dead.size, removed: seen.removed.size, evidenced: seen.evidenced.size },
    previous: previous?.topics.length ? previous.sum : null,
    platforms: Array.from(platforms.entries()).map(([platform, s]) => ({ platform, added: s.added.size, dead: s.dead.size, removed: s.removed.size, evidenced: s.evidenced.size }))
      .sort((a, b) => b.added - a.added || b.evidenced - a.evidenced),
  };
}

async function load() {
  const database = await getDb();
  if (!database) throw new Error("Database unavailable");
  const client = (database as unknown as { $client: SpecialD1 }).$client;
  const [topics, entries, complaints] = await Promise.all([
    client.prepare("SELECT slug, name, status, establishedAt, createdAt FROM specialTopics").all<TopicInput>(),
    client.prepare(`SELECT topicSlug, platform, url, seq, firstSeenDate, deadFoundAt, linkStatus, evidenced, screenshotFile, complained
      FROM specialEntries WHERE firstSeenDate IS NOT NULL`).all<EntryInput>(),
    client.prepare("SELECT postKey, submittedAt FROM specialComplaints WHERE state = 'done' AND submittedAt IS NOT NULL").all<ComplaintInput>(),
  ]);
  return { client, topics: topics.results, entries: entries.results, complaints: complaints.results };
}

export async function specialReport(reportPeriod: string): Promise<SpecialReport> {
  const { topics, entries, complaints } = await load();
  return buildSpecialReport(parsePeriod("weekly", reportPeriod), topics, entries, complaints);
}

const WEEK = 7 * 86_400_000;
/** The running week first, back to the first one with a topic. */
export async function specialReportWeeks(now = Date.now(), limit = 26) {
  const { topics, entries, complaints } = await load();
  const first = Math.min(...topics.map(t => Number(t.establishedAt ?? t.createdAt)));
  const weeks: { reportPeriod: string; topics: number; sum: SpecialCounts }[] = [];
  for (let p = weeklyPeriodOf(now); p.endMs > first && weeks.length < limit; p = weeklyPeriodOf(p.startMs - WEEK)) {
    const r = buildSpecialReport(p, topics, entries, complaints, MUSE_COMPLAINTS, false);
    weeks.push({ reportPeriod: p.reportPeriod, topics: r.topics.length, sum: r.sum });
  }
  return weeks;
}

/** Posts filed in the period, and older ones found deleted in it. */
export async function specialReportEntries(reportPeriod: string): Promise<SpecialReportEntry[]> {
  const p = parsePeriod("weekly", reportPeriod);
  const { client } = await load();
  const from = formatReportDate(p.startMs), to = formatReportDate(p.endMs - 1);
  const rows = await client.prepare(`SELECT t.name topic, e.seq, e.title, e.platform, e.author, e.url, e.publishedAt, e.firstSeenDate filedDay,
      CASE WHEN e.linkStatus = 'dead' THEN COALESCE(e.deadFoundAt, e.firstSeenDate) END deadDay, e.evidenced, e.screenshotUrl, COALESCE(e.complaintCount, 0) complaints
    FROM specialEntries e JOIN specialTopics t ON t.slug = e.topicSlug
    WHERE substr(e.firstSeenDate, 1, 10) BETWEEN ?1 AND ?2 OR (e.linkStatus = 'dead' AND substr(e.deadFoundAt, 1, 10) BETWEEN ?1 AND ?2)
    ORDER BY COALESCE(t.establishedAt, t.createdAt) DESC, e.seq`).bind(from, to).all<Omit<SpecialReportEntry, "evidenced"> & { evidenced: number }>();
  return rows.results.map(r => ({ ...r, evidenced: !!r.evidenced, publishedAt: r.publishedAt === null ? null : Number(r.publishedAt) }));
}
