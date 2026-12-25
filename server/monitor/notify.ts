// Phase 2 push: periodic briefing + high-threat real-time alert. Reuses the existing notification system
// (dispatchNotification → notificationConfigs channels, which already applies severity threshold, silent
// hours, and 24h dedup). Both pushes are gated by sysConfigs toggles (default OFF — enable after
// confirming format on a test channel, so we never auto-push to a production group).
import * as db from "../db";
import { dispatchNotification } from "../_core/notification";
import { SOURCE_PLATFORM_LABELS } from "./sources/registry";
import { isSharedPlatformDomain, log, normalizeDomain } from "./util";
import { CITATION_WINDOW_DAYS, getDomainAiCitation, getSourcePenetration, type DomainAiCitation } from "./penetration";
import { sendEmailAlert, buildAlertEmailHtml } from "./email-alert";
import {
  parseEscalations,
  SEVERITY_LABEL,
  severityRank,
  spreadReasons,
  type AlertEscalation,
  type SpreadInput,
} from "./signals";
import { WIDE_SIMILAR } from "./threat";
import { findAlertEvent } from "./alert-event";

const CFG = {
  briefingEnabled: "monitor_briefing_enabled",
  briefingMode: "monitor_briefing_mode", // 'every' | 'negative_only'
  realtimeEnabled: "monitor_realtime_enabled",
  alertMinThreat: "monitor_alert_min_threat", // 'high' | 'medium' | 'low' — min threat that triggers a real-time alert
};

// Threat ordering. Default alert threshold is 'medium': 'high' alone is often 0 articles (the threat
// model is conservative), so only-high would page never; 'medium' catches real negatives without the
// low-threat noise. threatLevel is only assigned to negative articles (纯负面才计威胁), so meeting the
// threshold already implies negative.
const THREAT_RANK: Record<string, number> = { high: 3, medium: 2, low: 1, none: 0 };
export async function getAlertMinThreat(): Promise<"high" | "medium" | "low"> {
  const v = (await db.getSysConfig(CFG.alertMinThreat)) as any;
  return v === "high" || v === "medium" || v === "low" ? v : "medium";
}
export async function alertThresholdMet(threatLevel: string | null | undefined): Promise<boolean> {
  const min = await getAlertMinThreat();
  return (THREAT_RANK[threatLevel || "none"] ?? 0) >= THREAT_RANK[min];
}

export type BriefingItem = {
  title: string;
  url: string;
  sourcePlatform: string;
  domain: string | null;
  relevance: string | null;
  sentimentScore: number | null;
  threatLevel: string | null;
};

/**
 * Whether 舆情 alerts, their escalations and the per-cycle 舆情简报 also go to Telegram (their email
 * copies are unaffected). Off unless sysConfigs monitor_tg_push is "true": Telegram carries the
 * 早晚报 and 行业快讯 only.
 */
export async function monitorTelegramEnabled(): Promise<boolean> {
  return (await db.getSysConfig("monitor_tg_push")) === "true";
}
const NOT_SENT = { attempted: 0, sent: 0 };

export async function getPushConfig(): Promise<{ briefingEnabled: boolean; briefingMode: string; realtimeEnabled: boolean; alertMinThreat: string }> {
  const truthy = (v: string | null, d: boolean) => (v == null ? d : v === "true");
  return {
    briefingEnabled: truthy(await db.getSysConfig(CFG.briefingEnabled), false),
    briefingMode: (await db.getSysConfig(CFG.briefingMode)) || "every",
    realtimeEnabled: truthy(await db.getSysConfig(CFG.realtimeEnabled), false),
    alertMinThreat: await getAlertMinThreat(),
  };
}

export async function setPushConfig(p: { briefingEnabled?: boolean; briefingMode?: string; realtimeEnabled?: boolean; alertMinThreat?: string }): Promise<void> {
  if (p.briefingEnabled !== undefined) await db.setSysConfig(CFG.briefingEnabled, String(p.briefingEnabled));
  if (p.briefingMode !== undefined) await db.setSysConfig(CFG.briefingMode, p.briefingMode);
  if (p.realtimeEnabled !== undefined) await db.setSysConfig(CFG.realtimeEnabled, String(p.realtimeEnabled));
  if (p.alertMinThreat && ["high", "medium", "low"].includes(p.alertMinThreat)) await db.setSysConfig(CFG.alertMinThreat, p.alertMinThreat);
}

const srcLabel = (p: string) => SOURCE_PLATFORM_LABELS[p] || p;
// flagged = negative (sentiment<=2) or high/medium threat; ranked so high threat + most-negative float up.
const isFlagged = (i: BriefingItem) => (i.sentimentScore ?? 3) <= 2 || i.threatLevel === "high" || i.threatLevel === "medium";
const rank = (i: BriefingItem) =>
  (i.threatLevel === "high" ? 100 : i.threatLevel === "medium" ? 50 : 0) + (i.sentimentScore != null ? (5 - i.sentimentScore) * 5 : 0);

// Severity follows the analysed threat level first; AI amplification, spread (similar copies,
// engagement, an influential author) or extreme negativity only raises it one step. A medium-threat
// post can reach "high" (严重) but never "critical" (重大) on its own.
export function negativeAlertSeverity(
  threatLevel: string | null | undefined,
  sentimentScore: number | null | undefined,
  amplified: boolean,
  spreading = false,
): "critical" | "high" | "medium" {
  const boosted = amplified || spreading;
  if (threatLevel === "high") return boosted || sentimentScore === 1 ? "critical" : "high";
  if (threatLevel === "medium" && boosted) return "high";
  return "medium";
}

export function buildBriefing(
  items: BriefingItem[],
  cycle: { keywords: number; sourceCount: number; newArticles: number },
  stats: { monthCostUsd: number; total: number },
  // Phase 3: normalized domain -> # of AI platforms already citing it (for "已入AI" annotation).
  aiReach?: Map<string, number>
): { title: string; content: string } {
  const now = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  const pos = items.filter((i) => (i.sentimentScore ?? 3) >= 4).length;
  const neu = items.filter((i) => (i.sentimentScore ?? 3) === 3).length;
  const neg = items.filter((i) => (i.sentimentScore ?? 3) <= 2).length;
  const high = items.filter((i) => i.threatLevel === "high").length;
  const flagged = items.filter(isFlagged).sort((a, b) => rank(b) - rank(a)).slice(0, 10);

  const L: string[] = [];
  L.push(`📊 舆情监测简报 · ${now}`);
  L.push(`本轮扫描 ${cycle.keywords} 关键词 × ${cycle.sourceCount} 信源`);
  L.push("━━━━━━━━━━━━━━");
  L.push(`🆕 新发现 ${cycle.newArticles} 篇 | 高威胁 ${high} 篇 | 需复核 ${flagged.length} 篇`);
  L.push("");
  L.push(`情绪分布(高相关 ${items.length} 篇):`);
  L.push(`🟢 正面 ${pos}    🟡 中性 ${neu}    🔴 负面 ${neg}`);
  if (flagged.length > 0) {
    L.push("");
    L.push("⚠️ 需关注:");
    flagged.forEach((it, i) => {
      const tag = it.threatLevel === "high" ? "🔴高威胁" : (it.sentimentScore ?? 3) <= 2 ? "🔴负面" : "🟡关注";
      const reach = aiReach?.get(normalizeDomain(it.domain)) ?? 0;
      const penTag = reach > 0 ? ` · 🔴已影响${reach}个AI平台` : "";
      L.push(`${i + 1}. [${tag}] ${it.title.slice(0, 48)} - ${srcLabel(it.sourcePlatform)}${it.domain ? "/" + it.domain : ""}${penTag}`);
      L.push(`   ${it.url}`);
    });
  } else {
    L.push("");
    L.push("✅ 本轮未发现新增负面");
  }
  L.push("━━━━━━━━━━━━━━");
  L.push(`本月成本 $${stats.monthCostUsd.toFixed(4)} | 近30天文章 ${stats.total}`);
  return { title: `舆情简报 · 新增${cycle.newArticles}/负面${neg}/高威胁${high}`, content: L.join("\n") };
}

// Returns whether it was actually dispatched (for reporting).
export async function sendBriefing(
  items: BriefingItem[],
  cycle: { keywords: number; sourceCount: number; newArticles: number },
  options?: {
    deliveryEnabledOverride?: boolean;
    modeOverride?: "every" | "negative_only";
    dedupKey?: string;
  },
): Promise<{ sent: boolean; reason?: string; content?: string }> {
  const cfg = await getPushConfig();
  const deliveryEnabled = options?.deliveryEnabledOverride ?? cfg.briefingEnabled;
  const mode = options?.modeOverride ?? cfg.briefingMode;
  const negOrHigh = items.filter((i) => (i.sentimentScore ?? 3) <= 2 || i.threatLevel === "high").length;
  const stats = await db.getMonitorStats();
  // Phase 3: one query → map of monitored domain → # AI platforms already citing it, to flag amplified sources.
  const aiReach = new Map<string, number>();
  try {
    // Shared platforms (x.com, binance.com…) are matched per post, so a domain-wide flag would mislabel every post.
    for (const s of await getSourcePenetration()) {
      if (s.aiPlatforms > 0 && !isSharedPlatformDomain(s.domain)) aiReach.set(s.domain, s.aiPlatforms);
    }
  } catch (e: any) {
    log.warn(`Briefing penetration lookup failed: ${e?.message || e}`);
  }
  const msg = buildBriefing(items, cycle, { monthCostUsd: stats?.monthCostUsd || 0, total: stats?.total || 0 }, aiReach);
  if (!deliveryEnabled) return { sent: false, reason: "briefing disabled", content: msg.content };
  if (mode === "negative_only" && negOrHigh === 0) return { sent: false, reason: "negative_only mode, nothing to report", content: msg.content };
  const briefingHtml = `<pre style="white-space:pre-wrap;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;line-height:1.6">${
    msg.content
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
  }</pre>`;
  const [delivery, email] = await Promise.all([
    (await monitorTelegramEnabled()) ? dispatchNotification({
      messageType: "batch_summary",
      title: msg.title,
      content: msg.content,
      dedupKey: options?.dedupKey,
    }) : NOT_SENT,
    sendEmailAlert(`【Cloudflare 舆情简报】${msg.title}`, briefingHtml),
  ]);
  const sent = delivery.sent > 0 || email.sent;
  log.info(
    `Briefing dispatch completed (telegram ${delivery.sent}/${delivery.attempted}, email ${email.sent}, high/medium items ${items.length}, neg/high ${negOrHigh})`,
  );
  return {
    sent,
    ...(sent ? {} : {
      reason: `no notification channel delivered${email.error ? `; email: ${email.error}` : ""}`,
    }),
    content: msg.content,
  };
}

// High-threat real-time alert: creates a negative_article alert + dispatches immediately. Deduped by
// urlHash so the same article never re-alerts. Returns whether an alert was created.
const PUSH_SEVERITY_RANK: Record<string, number> = { medium: 1, high: 2, critical: 3 };

/** Whether an alert of `severity` reaches Telegram/email when a channel sets a push floor. */
export function meetsPushFloor(severity: string, floor?: "high" | "critical"): boolean {
  return !floor || (PUSH_SEVERITY_RANK[severity] || 0) >= PUSH_SEVERITY_RANK[floor];
}

export async function dispatchHighThreatAlert(a: {
  url: string;
  urlHash: string;
  title: string;
  domain: string | null;
  sentimentScore: number | null;
  summary: string | null;
  threatLevel?: string | null; // actual threat of THIS article (may be medium now that threshold is configurable)
  /** Reach or topic already lifted the threat to "high"; it must not count again towards "critical". */
  threatRaised?: boolean;
  /** Engagement / author / vendor-similar signals of the post (raise severity one step). */
  spread?: SpreadInput;
}, options?: {
  deliveryEnabledOverride?: boolean;
  /** Below this severity the alert is recorded in the alert center but not pushed. */
  pushMinSeverity?: "high" | "critical";
}): Promise<{ created: boolean; content?: string }> {
  const cfg = await getPushConfig();
  const deliveryEnabled = options?.deliveryEnabledOverride ?? cfg.realtimeEnabled;
  const dedupKey = `negative_article:${a.urlHash}`;
  const recent = await db.findRecentAlertByDedupKey(dedupKey, 24);
  if (recent) {
    log.info(`High-threat alert skipped (dedup) ${a.url}`);
    return { created: false };
  }
  const rule = a.domain ? await db.getMonitorSourceRuleByDomain(a.domain) : undefined;
  const stanceLabel = rule?.stance === "hostile" ? "敌对" : rule?.stance === "friendly" ? "友好" : "中立";
  // Phase 3: is this source already feeding AI answers? If so this negative can propagate into AI output.
  let pen: DomainAiCitation = { aiPlatforms: 0, platformList: [], citationCount: 0, domain: "", matchLevel: "domain" };
  try {
    if (a.domain) pen = await getDomainAiCitation(a.domain, a.url);
  } catch (e: any) {
    log.warn(`High-threat penetration lookup failed: ${e?.message || e}`);
  }
  const amplified = pen.aiPlatforms > 0;
  const threat = a.threatLevel === "high" ? "高" : a.threatLevel === "medium" ? "中" : a.threatLevel === "low" ? "低" : "—";
  const spread = spreadReasons(a.spread);
  const severity = a.threatRaised ? "high" : negativeAlertSeverity(a.threatLevel, a.sentimentScore, amplified, spread.length > 0);
  const penLine = amplified
    ? `\n🔴 GEO 穿透: ${pen.matchLevel === "url" ? "此帖" : "此信源"}近 ${CITATION_WINDOW_DAYS} 天已被 ${pen.aiPlatforms} 个 AI 平台引用（${pen.platformList.slice(0, 6).join("/")}${pen.platformList.length > 6 ? "…" : ""}，累计 ${pen.citationCount} 次）— 负面正被 AI 放大`
    : "";
  const content =
    `🚨 负面舆情预警\n${a.title.slice(0, 100)}\n` +
    `来源: ${a.domain || "?"}（${stanceLabel}） | 威胁: ${threat}${amplified ? " | ⚠️已入AI引用" : ""}\n` +
    `${(a.summary || "").slice(0, 300)}${penLine}${spread.length ? `\n📈 扩散: ${spread.join("，")}` : ""}\n原文: ${a.url}`;
  const created: AlertEscalation = {
    at: Date.now(),
    to: severity,
    reason: ["创建", amplified ? "已入AI引用" : "", ...spread].filter(Boolean).join("，"),
  };
  const event = await findAlertEvent({ title: a.title, summary: a.summary });
  const alertId = await db.createAlert({
    alertType: "negative_article" as any,
    severity: severity as any,
    title: `负面舆情[威胁${threat}]: ${a.title.slice(0, 76)}`,
    description: content.slice(0, 1000),
    relatedPlatform: a.domain ? a.domain.slice(0, 32) : null,
    dedupKey,
    escalations: [created],
    eventId: event?.id ?? null,
  } as any);
  if (event) {
    await db.raiseAlertEvent(event.id, severity, `同一事件出现更严重的内容：${a.title.slice(0, 40)}`);
    log.info(`Alert ${alertId} merged into event ${event.id}`);
  }

  // More of the same event is not announced again, unless this post is serious in itself.
  const announce = !event || severity !== "medium";
  if (deliveryEnabled && announce && meetsPushFloor(severity, options?.pushMinSeverity)) {
    const notifyTitle = `【${amplified ? "危·已入AI" : threat}】负面舆情 - ${a.domain || ""}`;
    // Queue/Worker invocations can end immediately after this function returns,
    // so both independent notification paths are explicitly awaited.
    const emailHtml = buildAlertEmailHtml({ title: a.title, domain: a.domain, threat, sentiment: a.sentimentScore, stance: rule?.stance ?? null, summary: a.summary, url: a.url, penLine: penLine.replace(/^\n/, "") || null, spreadLine: spread.join("，") || null });
    // A medium post lifted by its reach is a high alert; the subject must say so.
    const level = severity === "medium" || threat === "高" ? `威胁${threat}` : `预警${SEVERITY_LABEL[severity] || severity}`;
    const [telegramResult, emailResult] = await Promise.allSettled([
      (await monitorTelegramEnabled()) ? dispatchNotification({ messageType: "alert", alertId, severity, title: notifyTitle, content, dedupKey }) : NOT_SENT,
      sendEmailAlert(`【负面舆情·${level}】${a.title.slice(0, 50)}`, emailHtml),
    ]);
    if (telegramResult.status === "rejected") {
      log.warn(`High-threat notify failed: ${telegramResult.reason}`);
    }
    if (emailResult.status === "rejected") {
      log.warn(`High-threat email failed: ${emailResult.reason}`);
    }
    log.info(`High-threat alert created + dispatched ${a.url}`);
  } else {
    log.info(`High-threat alert row created (not pushed) ${a.url}`);
  }
  return { created: true, content };
}

/**
 * 预警升级: a negative post kept spreading (another copy folded in, a big account reposted it, …).
 * Raises its open alert one step at most (一般→严重, 严重→重大), appends the step to the alert's
 * timeline and pushes the new level like a fresh alert. Never lowers a level; closed alerts stay closed.
 */
export async function escalateArticleAlert(a: {
  url: string;
  urlHash: string;
  title: string | null;
  domain: string | null;
  threatLevel: string | null;
  spread: SpreadInput;
  /** Extra reasons not visible in the article's own fields, e.g. "被 @某大V（粉丝 52万）转载". */
  extraReasons?: string[];
}, options?: {
  deliveryEnabledOverride?: boolean;
  pushMinSeverity?: "high" | "critical";
}): Promise<{ escalated: boolean; severity?: string }> {
  const dedupKey = `negative_article:${a.urlHash}`;
  const alert = await db.getActiveAlertByDedupKey(dedupKey);
  if (!alert) return { escalated: false };
  const reasons = [...spreadReasons(a.spread), ...(a.extraReasons || [])];
  if (reasons.length === 0) return { escalated: false };
  const target = negativeAlertSeverity(a.threatLevel, null, false, true);
  if (severityRank(target) <= severityRank(alert.severity)) return { escalated: false };
  // "critical" needs more than the reach that made the post "high": many copies or an influential repost.
  if (target === "critical" && (a.spread.similarCount ?? 0) < WIDE_SIMILAR && !a.extraReasons?.length) return { escalated: false };

  const history = parseEscalations(alert.escalations);
  const step: AlertEscalation = { at: Date.now(), from: alert.severity, to: target, reason: reasons.join("，") };
  await db.updateAlertEscalation(alert.id, { severity: target, title: alert.title, escalations: [...history, step].slice(-20) });

  if (alert.eventId) await db.raiseAlertEvent(alert.eventId, target, step.reason);

  const cfg = await getPushConfig();
  const deliveryEnabled = options?.deliveryEnabledOverride ?? cfg.realtimeEnabled;
  const from = SEVERITY_LABEL[alert.severity] || alert.severity;
  const to = SEVERITY_LABEL[target] || target;
  if (deliveryEnabled && meetsPushFloor(target, options?.pushMinSeverity)) {
    const content =
      `⬆️ 舆情升级 ${from} → ${to}\n${(a.title || "").slice(0, 100)}\n` +
      `原因: ${step.reason}\n来源: ${a.domain || "?"}\n原文: ${a.url}`;
    const html = `<p><b>舆情升级 ${from} → ${to}</b></p><p>${escapeHtml(a.title || "")}</p>` +
      `<p>原因：${escapeHtml(step.reason)}</p><p><a href="${escapeHtml(a.url)}">查看原文</a></p>`;
    const [telegramResult, emailResult] = await Promise.allSettled([
      !(await monitorTelegramEnabled()) ? NOT_SENT : dispatchNotification({
        messageType: "alert",
        alertId: alert.id,
        severity: target,
        title: `【升级·${to}】负面舆情 - ${a.domain || ""}`,
        content,
        dedupKey: `${dedupKey}:esc:${target}`,
      }),
      sendEmailAlert(`【舆情升级·${to}】${(a.title || "").slice(0, 50)}`, html),
    ]);
    if (telegramResult.status === "rejected") log.warn(`Escalation notify failed: ${telegramResult.reason}`);
    if (emailResult.status === "rejected") log.warn(`Escalation email failed: ${emailResult.reason}`);
  }
  log.info(`Alert ${alert.id} escalated ${alert.severity}→${target}: ${step.reason}`);
  return { escalated: true, severity: target };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
