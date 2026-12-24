// Spread handling shared by the queue worker (cloud sources) and the ingest pipeline (Mac collector,
// 百分点): a post whose text is already stored under another URL is counted as a copy of it, and a stored
// post seen again brings newer engagement counts. Either may raise the article's threat level and alert.
import * as db from "../db";
import { alertThresholdMet, dispatchHighThreatAlert, escalateArticleAlert } from "./notify";
import { copyInfluenceReason, type PostMetrics, type SpreadInput } from "./signals";
import { SOURCE_PLATFORM_LABELS } from "./sources/registry";
import { assessThreat, threatRank } from "./threat";
import { log } from "./util";

type AlertOptions = { deliveryEnabledOverride?: boolean; pushMinSeverity?: "high" | "critical" };

/** Re-scores a stored article with its current spread. Only ever raises the level. */
async function applySpread(row: db.MonitorArticleSpread, extraReasons: string[], options?: AlertOptions): Promise<boolean> {
  const spread: SpreadInput = {
    similarCount: row.similarCount,
    authorFollowers: row.authorFollowers,
    authorVerified: row.authorVerified as SpreadInput["authorVerified"],
    likeCount: row.likeCount,
    commentCount: row.commentCount,
    shareCount: row.shareCount,
    viewCount: row.viewCount,
  };
  let threatLevel = row.threatLevel;
  if (row.sentimentScore != null && row.sentimentScore <= 2 && row.relevance && threatLevel !== "high") {
    const rule = row.domain ? await db.getMonitorSourceRuleByDomain(row.domain) : undefined;
    const next = assessThreat({
      sentimentScore: row.sentimentScore,
      relevance: row.relevance as any,
      authorityLevel: rule?.authorityLevel,
      stance: rule?.stance,
      title: row.title,
      sourcePlatform: row.sourcePlatform,
      spread,
    });
    if (threatRank(next.level) > threatRank(threatLevel)) {
      await db.updateMonitorArticle(row.id, { threatLevel: next.level });
      log.info(`Article ${row.id} threat ${threatLevel}→${next.level} (spread)`);
      const wasAlerting = await alertThresholdMet(threatLevel);
      threatLevel = next.level;
      if (!wasAlerting && await alertThresholdMet(next.level)) {
        const alert = await dispatchHighThreatAlert({
          url: row.url,
          urlHash: row.urlHash,
          title: row.title || "",
          domain: row.domain,
          sentimentScore: row.sentimentScore,
          summary: row.analysisSummary,
          threatLevel: next.level,
          threatRaised: next.raised,
          spread,
        }, options);
        return alert.created;
      }
    }
  }
  if (threatLevel !== "high" && threatLevel !== "medium") return false;
  const res = await escalateArticleAlert({
    url: row.url,
    urlHash: row.urlHash,
    title: row.title,
    domain: row.domain,
    // A level raised just now lifts the alert one step, not two.
    threatLevel: row.threatLevel === "high" ? "high" : "medium",
    spread,
    extraReasons,
  }, options);
  return res.escalated;
}

export async function foldCopyIntoArticle(
  canonicalId: number,
  copy: { sourcePlatform: string; metrics?: PostMetrics },
  options?: AlertOptions,
): Promise<{ folded: boolean; escalated: boolean }> {
  try {
    const row = await db.foldSimilarIntoMonitorArticle(canonicalId, copy.sourcePlatform);
    if (!row) return { folded: false, escalated: false };
    const extra = copyInfluenceReason(copy.metrics, SOURCE_PLATFORM_LABELS[copy.sourcePlatform] || copy.sourcePlatform);
    return { folded: true, escalated: await applySpread(row, extra ? [extra] : [], options) };
  } catch (e: any) {
    log.warn(`Fold copy into ${canonicalId} failed: ${String(e?.message || e).slice(0, 160)}`);
    return { folded: false, escalated: false };
  }
}

const COUNTS = ["likeCount", "commentCount", "shareCount", "viewCount"] as const;

/** Newer engagement counts for a stored post. Growth under 10% is not worth a write. */
export async function refreshArticleMetrics(
  row: db.MonitorArticleSpread, metrics: PostMetrics | undefined, options?: AlertOptions,
): Promise<boolean> {
  const patch: Partial<Record<(typeof COUNTS)[number], number>> = {};
  let grown = false;
  for (const key of COUNTS) {
    const now = metrics?.[key];
    const before = row[key] ?? 0;
    if (now == null || now <= before) continue;
    patch[key] = now;
    if (now >= before * 1.1) grown = true;
  }
  if (!grown) return false;
  try {
    await db.updateMonitorArticle(row.id, patch);
    await applySpread({ ...row, ...patch }, [], options);
    return true;
  } catch (e: any) {
    log.warn(`Metrics refresh for ${row.id} failed: ${String(e?.message || e).slice(0, 160)}`);
    return false;
  }
}
