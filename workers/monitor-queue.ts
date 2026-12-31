import * as db from "../server/db";
import { withHyperdriveDatabase } from "../server/db";
import { withCloudflareEnv, type CloudflareRuntimeEnv } from "../server/_core/cloudflare-env";
import { analyzeArticle, shouldStoreMonitorAnalysis } from "../server/monitor/analyzer";
import { metricsColumns, postSpread, simHashHex } from "../server/monitor/signals";
import { contentRejection, discoveryMatches, firstPartyAnalysis, limitDiscovered } from "../server/monitor/first-party";
import { retryFailedAnalyses } from "../server/monitor/pipeline";
import { foldCopyIntoArticle, refreshArticleMetrics } from "../server/monitor/spread";
import {
  alertThresholdMet,
  dispatchHighThreatAlert,
  sendBriefing,
} from "../server/monitor/notify";
import { sendEmailAlert } from "../server/monitor/email-alert";
import { dispatchNotification } from "../server/_core/notification";
import { checkMarketAlerts } from "../server/market";
import { getIndustrySettings, triageIndustry } from "../server/industry";
import { checkMacroAlerts } from "../server/industry-metrics";
import { generateIndustryReport } from "../server/industry-weekly";
import { pushIndustryFeed } from "../server/industry-tg";
import { runScheduledSpecialRound } from "../server/special-topics";
import { catchUpBrief, catchUpKind, deliverScheduledBrief, generateBrief, getBriefSettings, runRequestedBrief } from "../server/brief";
import { boundedJson } from "./bounded-json";
import { cycleFailureReason } from "./cycle-failure";
import {
  SOURCE_HEALTH_KEY,
  buildOutageMessage,
  evaluateOutages,
  markNotified,
  mergeLocalHealth,
  parseSourceHealthState,
  recordDiagnostics,
} from "./source-health";

const LOCAL_HEALTH_KEY = "cf_local_source_health";
import { rawRows } from "../server/monitor/penetration";
import { sql } from "drizzle-orm";
import * as budget from "../server/monitor/budget";
import { enabledSources } from "../server/monitor/sources/registry";
import { getXErrors } from "../server/monitor/sources/x-source";
import { RSS_FEEDS } from "../server/monitor/sources/rss-source";
import {
  mapAidataWeChatResponse,
  mapWeChatSearchItems,
  parseWeChatRss,
} from "../server/monitor/sources/wechat-source";
import {
  GATE_LIST_URLS,
  getGateRenderDiagnostic,
  parseGateFeed,
} from "../server/monitor/sources/gate-source";
import { TELEGRAM_CHANNELS } from "../server/monitor/sources/telegram-source";
import {
  CHINESE_SOCIAL_PLATFORMS,
  CHINESE_SOCIAL_SOURCE_NAMES,
  chineseSocialKeywordMatchesText,
} from "../server/monitor/sources/chinese-social-source";
import type { DiscoveredPost } from "../server/monitor/sources/types";
import { searchWeb } from "../server/monitor/search";
import {
  detectContentLang,
  domainOf,
  hasCJK,
  keywordMatchesText,
  monitorArticleMatchesKeywords,
  monitorContentHash,
  monitorPublishedAtFreshness,
  normalizeUrl,
  parseSerperDate,
  sha256,
} from "../server/monitor/util";
import {
  isTrustedDiscoveryPublishedAt,
  isSearchIntermediaryUrl,
  sourceDateFreshness,
  verifySourcePublishedAt,
  type SourceDateVerification,
} from "../server/monitor/source-date";
import {
  cleanupOldArticles,
} from "../server/monitor/cleanup";
import { recordFetchAttempt } from "../server/monitor/fetch/observability";
import { fetchArticle } from "../server/monitor/fetch/router";
import {
  generateMonitorReport,
  monthlyPeriodOf,
  weeklyPeriodOf,
} from "../server/monitor/report";
import type {
  CoordinatorStats,
  MonitorProfile,
  SourceDiagnostic,
} from "./monitor-coordinator";
import type {
  BrowserShadowBudgetState,
  BrowserShadowResultSummary,
} from "./browser-shadow-budget";
import type { FulltextBrowserResult } from "./fulltext-browser";
import type {
  ChineseSocialBrowserBatchResult,
  WeChatBrowserSearchResult,
} from "./chinese-social-browser";
import type {
  AcceptanceCycleRecord,
  BinanceAcceptanceRecord,
  BrowserAcceptanceRecord,
  GeoAcceptanceRecord,
  NotificationAcceptanceRecord,
} from "./migration-acceptance-types";
import {
  binanceAccessRefused,
  binanceBrowserNeedsFallback,
  binanceErrorText,
  binanceProbeDue,
  binanceQueryBatches,
  type BinanceBrowserSearchResult,
} from "./binance-square-browser";
import {
  getCloudflareFeatureFlags,
  type CloudflareFeatureEnv,
} from "./feature-flags";
import {
  runCloudflareGeoDailyShard,
  runCloudflareGeoWeeklyShard,
} from "../server/routers";
import {
  isFreshHealthyOpenRouter,
  probeOpenRouter,
  type OpenRouterPreflightResult,
} from "./openrouter-preflight";

type CronBindings = Pick<
  CronWorkerEnv,
  | "BINANCE_BROWSER"
  | "CHINESE_SOCIAL_BROWSER"
  | "BROWSER_SHADOW_BUDGET"
  | "FULLTEXT_BROWSER"
  | "HYPERDRIVE"
  | "MIGRATION_ACCEPTANCE"
  | "MONITOR_COORDINATOR"
  | "BROWSER_SHADOW_QUEUE"
  | "MONITOR_QUEUE"
>;

export type QueueEnv = CloudflareRuntimeEnv & CronBindings & CloudflareFeatureEnv & {
  WECHAT_COLLECTOR: Fetcher;
  ENABLE_CLOUDFLARE_CRON?: string;
  CLOUDFLARE_CRON_MODE?: string;
  CLOUDFLARE_PRIMARY_MAX_KEYWORDS?: string;
  CLOUDFLARE_PRIMARY_NEWS_MAX_ARTICLES?: string;
  CLOUDFLARE_PRIMARY_SOCIAL_MAX_ARTICLES?: string;
  CLOUDFLARE_WECHAT_ENABLED?: string;
  CLOUDFLARE_WECHAT_MAX_ARTICLES?: string;
  WECHAT_COLLECTOR_TOKEN?: string;
  AIDATA_API_TOKEN?: string;
  CLOUDFLARE_WECHAT_AIDATA_INTERVAL_HOURS?: string;
  CLOUDFLARE_CHINESE_SOCIAL_ENABLED?: string;
  CLOUDFLARE_CHINESE_SOCIAL_INTERVAL_HOURS?: string;
  CLOUDFLARE_CHINESE_SOCIAL_MAX_KEYWORDS?: string;
  CLOUDFLARE_CHINESE_SOCIAL_KEYWORDS?: string;
  CLOUDFLARE_CHINESE_SOCIAL_PLATFORMS?: string;
  CLOUDFLARE_CHINESE_SOCIAL_BROWSER_ENABLED?: string;
  CLOUDFLARE_CHINESE_SOCIAL_BROWSER_MAX_CALLS_PER_RUN?: string;
  CLOUDFLARE_BINANCE_SHADOW_ENABLED?: string;
  CLOUDFLARE_BINANCE_WRITE_ENABLED?: string;
  CLOUDFLARE_BINANCE_MAX_QUERIES?: string;
  CLOUDFLARE_BINANCE_QUERY_TERMS?: string;
  CLOUDFLARE_BINANCE_INTERVAL_HOURS?: string;
  CLOUDFLARE_BROWSER_FULLTEXT_MAX_PAGES_PER_DAY?: string;
  CLOUDFLARE_BROWSER_FULLTEXT_MAX_MS_PER_DAY?: string;
  CLOUDFLARE_BROWSER_FULLTEXT_TIMEOUT_MS?: string;
  CLOUDFLARE_BROWSER_FULLTEXT_COOLDOWN_SECONDS?: string;
  CLOUDFLARE_GATE_FIRECRAWL_ENABLED?: string;
  CLOUDFLARE_GATE_BROWSER_INTERVAL_HOURS?: string;
  CLOUDFLARE_GATE_SERPER_QUERY_TERMS?: string;
  CLOUDFLARE_ACCEPTANCE_WINDOW_START?: string;
  CLOUDFLARE_STAGE3_REQUIRED_DAYS?: string;
  CLOUDFLARE_GEO_DAILY_MAX_CELLS?: string;
  CLOUDFLARE_GEO_DAILY_TOTAL_CELLS?: string;
  CLOUDFLARE_GEO_DAILY_CONCURRENCY?: string;
  CLOUDFLARE_GEO_DAILY_START_HOUR?: string;
  CLOUDFLARE_GEO_DAILY_REQUIRE_OPENROUTER_PREFLIGHT?: string;
  CLOUDFLARE_GEO_WEEKLY_ALL_PLATFORMS?: string;
  CLOUDFLARE_GEO_WEEKLY_MAX_CELLS?: string;
  CLOUDFLARE_GEO_WEEKLY_CONCURRENCY?: string;
  CLOUDFLARE_GEO_WEEKLY_MAX_TOKENS?: string;
  CLOUDFLARE_GEO_WEEKLY_START_HOUR?: string;
  CLOUDFLARE_OPENROUTER_PREFLIGHT_MODEL?: string;
  CLOUDFLARE_OPENROUTER_PREFLIGHT_MAX_AGE_HOURS?: string;
  CLOUDFLARE_BRIEFING_MODE?: string;
  CLOUDFLARE_STAGE6_WINDOW_START?: string;
  CLOUDFLARE_STAGE6_REQUIRED_DAYS?: string;
  CLOUDFLARE_GEO_CATCHUP_DELAY_SECONDS?: string;
};

type Keyword = { keyword: string; priority: number };

type BootstrapTask = {
  kind: "bootstrap";
  cycleId: string;
  profile: MonitorProfile;
  scheduledTime: number;
  forceChineseSocial?: boolean;
  forceBinance?: boolean;
  forceGate?: boolean;
};

type DiscoveryTask = {
  kind: "discovery";
  cycleId: string;
  profile: MonitorProfile;
  taskId: string;
  sourceName: string;
  shard?: string;
  keywords: Keyword[];
  budgetReserved?: boolean;
  serperFallbacksReserved?: number;
  fallbackOnly?: boolean;
  browserPreferred?: boolean;
};

type CandidateTask = {
  kind: "candidate";
  cycleId: string;
  profile: MonitorProfile;
  deliveryId: string;
  urlHash: string;
  normalizedUrl: string;
  post: DiscoveredPost;
  matchedKeywords: string[];
};

type MaintenanceTask = {
  kind: "maintenance";
  task: "cleanup" | "weekly_report" | "monthly_report";
  scheduledTime: number;
};

/** 币价联动: prune + USDD/TRX alert check on the prices the Mac collector posts; every :15 firing. */
type MarketPricesTask = {
  kind: "market_prices";
  scheduledTime: number;
};

/** Later rounds re-make a brief whose slot failed (see catchUpBrief). */
type BriefCatchUpTask = {
  kind: "brief_catchup";
  brief: "am" | "pm";
  scheduledTime: number;
};

/** 早报 (queued 09:15 + 5 min) / 晚报 (queued 17:40 + 5 min), after the Mac's :05 run and the cloud batch. */
type DailyBriefTask = {
  kind: "daily_brief";
  brief: "am" | "pm";
  scheduledTime: number;
};

/** Sends the prepared brief at 09:30 / 17:30 (queued at :15 with a 15-minute delay). */
type BriefSendTask = {
  kind: "brief_send";
  brief: "am" | "pm";
  scheduledTime: number;
};

/** An alert mail handed over by the ingest Worker, which has no mail key. The recipient is always our own config. */
type AlertEmailTask = {
  kind: "alert_email";
  subject: string;
  html: string;
  text?: string;
};

/** Checks sysConfigs daily_brief_request on every firing (one-off briefs without an admin login). */
type BriefRequestTask = {
  kind: "brief_request";
  scheduledTime: number;
};

/** 行业动态: triage new feed items (and macro big-move alerts) on every firing. */
type IndustryTriageTask = {
  kind: "industry_triage";
  scheduledTime: number;
};

/** 专项处置: files new matching posts into the open topics, 10 minutes after every firing. */
type SpecialCollectTask = {
  kind: "special_collect";
  scheduledTime: number;
};

/** 行业周报, Fridays 19:15 Beijing. */
type IndustryWeeklyTask = {
  kind: "industry_weekly";
  scheduledTime: number;
  report?: "weekly" | "monthly"; // absent on messages queued before monthly reports existed
};

type FreshnessAuditTask = {
  kind: "freshness_audit";
  auditId: string;
  scheduledTime: number;
  cursor?: number;
  checked?: number;
  deleted?: number;
  corrected?: number;
  unverifiable?: number;
  failed?: number;
};

type BinanceProbeTask = {
  kind: "binance_probe";
  scheduledTime: number;
};

type GeoDailyShardTask = {
  kind: "geo_daily_shard";
  scheduledTime: number;
  catchUp?: boolean;
};

type GeoWeeklyShardTask = {
  kind: "geo_weekly_shard";
  scheduledTime: number;
  catchUp?: boolean;
};

type OpenRouterPreflightTask = {
  kind: "openrouter_preflight";
  scheduledTime: number;
};

export type BrowserShadowTask = {
  kind: "browser_shadow";
  urlHash: string;
  url: string;
  sourcePlatform: string;
  originalChars: number;
};

type PostCycleTask = {
  kind: "post_cycle";
  cycleId: string;
  profile: MonitorProfile;
  status: "success" | "partial_failure";
  keywords: number;
  sourceCount: number;
  inserted: number;
  briefingItems: CoordinatorStats["briefingItems"];
  xErrors?: string[];
  /** Set only when the batch failed broadly (see cycle-failure.ts); drives the failure push. */
  failureReason?: string;
};

export type QueueTask =
  | BootstrapTask
  | DiscoveryTask
  | CandidateTask
  | MaintenanceTask
  | MarketPricesTask
  | DailyBriefTask
  | BriefCatchUpTask
  | BriefSendTask
  | BriefRequestTask
  | AlertEmailTask
  | IndustryTriageTask
  | SpecialCollectTask
  | IndustryWeeklyTask
  | FreshnessAuditTask
  | BinanceProbeTask
  | GeoDailyShardTask
  | GeoWeeklyShardTask
  | OpenRouterPreflightTask
  | BrowserShadowTask
  | PostCycleTask;

const SOURCE_LIMITS: Record<string, number> = {
  serper: 5,
  rss: 5,
  wechat: 20,
  gate_square: 8,
  telegram: 5,
  x: 30,
  binance_square_browser: 15,
  xiaohongshu_serper: 10,
  douyin_serper: 10,
  kuaishou_serper: 10,
  bilibili_serper: 10,
  weibo_serper: 10,
  tieba_serper: 10,
  zhihu_serper: 10,
};

const BINANCE_BROWSER_SOURCE = "binance_square_browser";
const WECHAT_SEARCH_KEYWORDS = [
  "孙宇晨", "波场", "TRON", "Justin Sun", "孙哥", "孙割", "孙宇晨 火币", "孙宇晨 HTX",
];
const WECHAT_SEARCH_QUERIES = [
  '"孙宇晨"', '("波场" OR "TRON")', '"孙哥"', '"孙割"', '"孙宇晨" ("火币" OR "HTX")',
];
const WECHAT_AIDATA_LAST_AT_KEY = "cf_wechat_aidata_last_at";

const CF_STATUS_KEYS = {
  mode: "cf_cron_mode",
  task: "cf_cron_last_task",
  status: "cf_cron_last_status",
  startedAt: "cf_cron_last_started_at",
  finishedAt: "cf_cron_last_finished_at",
  summary: "cf_cron_last_summary",
  error: "cf_cron_last_error",
} as const;

const BINANCE_STATUS_KEYS = {
  status: "cf_binance_last_status",
  provider: "cf_binance_last_provider",
  mode: "cf_binance_last_mode",
  startedAt: "cf_binance_last_started_at",
  finishedAt: "cf_binance_last_finished_at",
  summary: "cf_binance_last_summary",
  error: "cf_binance_last_error",
} as const;

/** Epoch ms since Binance refuses the search page; empty while it answers. */
const BINANCE_REFUSED_KEY = "cf_binance_refused_since";

const WECHAT_STATUS_KEYS = {
  status: "cf_wechat_last_status",
  provider: "cf_wechat_last_provider",
  startedAt: "cf_wechat_last_started_at",
  finishedAt: "cf_wechat_last_finished_at",
  summary: "cf_wechat_last_summary",
  error: "cf_wechat_last_error",
} as const;

const GEO_DAILY_STATUS_KEYS = {
  mode: "cf_geo_daily_mode",
  task: "cf_geo_daily_last_task",
  status: "cf_geo_daily_last_status",
  startedAt: "cf_geo_daily_last_started_at",
  finishedAt: "cf_geo_daily_last_finished_at",
  summary: "cf_geo_daily_last_summary",
  error: "cf_geo_daily_last_error",
} as const;

const GEO_WEEKLY_STATUS_KEYS = {
  mode: "cf_geo_weekly_mode",
  task: "cf_geo_weekly_last_task",
  status: "cf_geo_weekly_last_status",
  startedAt: "cf_geo_weekly_last_started_at",
  finishedAt: "cf_geo_weekly_last_finished_at",
  summary: "cf_geo_weekly_last_summary",
  error: "cf_geo_weekly_last_error",
} as const;

const OPENROUTER_PREFLIGHT_STATUS_KEYS = {
  status: "cf_openrouter_preflight_status",
  checkedAt: "cf_openrouter_preflight_checked_at",
  summary: "cf_openrouter_preflight_summary",
  error: "cf_openrouter_preflight_error",
} as const;

const CLEANUP_STATUS_KEYS = {
  status: "cf_cleanup_last_status",
  startedAt: "cf_cleanup_last_started_at",
  finishedAt: "cf_cleanup_last_finished_at",
  summary: "cf_cleanup_last_summary",
  error: "cf_cleanup_last_error",
} as const;

const FRESHNESS_AUDIT_STATUS_KEYS = {
  status: "cf_freshness_audit_last_status",
  startedAt: "cf_freshness_audit_last_started_at",
  finishedAt: "cf_freshness_audit_last_finished_at",
  summary: "cf_freshness_audit_last_summary",
  error: "cf_freshness_audit_last_error",
} as const;

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function binanceEnabled(env: QueueEnv): boolean {
  const flags = getCloudflareFeatureFlags(env);
  return flags.binanceShadow || flags.binanceWrite;
}

function binanceDue(cycle: BootstrapTask, env: QueueEnv): boolean {
  if (cycle.profile !== "monitor_primary_social" || !binanceEnabled(env)) return false;
  if (cycle.forceBinance) return true;
  const interval = Math.max(2, positiveInt(env.CLOUDFLARE_BINANCE_INTERVAL_HOURS, 6));
  return shanghaiParts(cycle.scheduledTime).hour % interval === 3 % interval;
}

function gateDue(cycle: BootstrapTask): boolean {
  if (cycle.profile !== "monitor_primary_social") return false;
  if (cycle.forceGate) return true;
  const { hour, minute } = shanghaiParts(cycle.scheduledTime);
  return minute === 40 && (hour === 9 || hour === 21);
}

function configuredChineseSocialSources(env: QueueEnv): string[] {
  const allowed = new Set(CHINESE_SOCIAL_SOURCE_NAMES);
  return (env.CLOUDFLARE_CHINESE_SOCIAL_PLATFORMS ||
    CHINESE_SOCIAL_PLATFORMS.map((platform) => platform.key).join(","))
    .split(",")
    .map((value) => `${value.trim().replace(/_serper$/, "")}_serper`)
    .filter((value, index, values) => allowed.has(value) && values.indexOf(value) === index);
}

function configuredChineseSocialKeywords(
  env: QueueEnv,
  activeKeywords: Keyword[],
): Keyword[] {
  const configured = (env.CLOUDFLARE_CHINESE_SOCIAL_KEYWORDS || "")
    .split(",")
    .map((value) => value.trim())
    .filter((value, index, values) => Boolean(value) && values.indexOf(value) === index);
  const max = Math.min(10, positiveInt(env.CLOUDFLARE_CHINESE_SOCIAL_MAX_KEYWORDS, 5));
  if (configured.length > 0) {
    return configured.slice(0, max).map((keyword) => ({ keyword, priority: 10 }));
  }
  return activeKeywords.slice(0, max);
}

function chineseSocialDue(cycle: BootstrapTask, env: QueueEnv): boolean {
  if (cycle.profile !== "monitor_primary_social") return false;
  if (cycle.forceChineseSocial) return true;
  const flags = getCloudflareFeatureFlags(env);
  if (!flags.chineseSocial) return false;
  const interval = Math.max(2, positiveInt(env.CLOUDFLARE_CHINESE_SOCIAL_INTERVAL_HOURS, 2));
  return shanghaiParts(cycle.scheduledTime).hour % interval === 3 % interval;
}

function chineseSocialBrowserEnabled(env: QueueEnv): boolean {
  return env.CLOUDFLARE_CHINESE_SOCIAL_BROWSER_ENABLED !== "false";
}

function coordinator(env: QueueEnv, profile: MonitorProfile) {
  return env.MONITOR_COORDINATOR.get(env.MONITOR_COORDINATOR.idFromName(profile));
}

function browserShadowBudget(env: QueueEnv) {
  return env.BROWSER_SHADOW_BUDGET.get(
    env.BROWSER_SHADOW_BUDGET.idFromName("fulltext-browser-shadow"),
  );
}

function acceptanceLedger(env: QueueEnv) {
  return env.MIGRATION_ACCEPTANCE.get(
    env.MIGRATION_ACCEPTANCE.idFromName("cloudflare-migration-acceptance"),
  );
}

async function recordAcceptance(
  env: QueueEnv,
  path: string,
  record: unknown,
): Promise<void> {
  try {
    const response = await acceptanceLedger(env).fetch(`https://acceptance${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(record),
    });
    if (!response.ok) {
      console.warn(JSON.stringify({
        event: "migration_acceptance.record_failed",
        path,
        status: response.status,
      }));
    }
  } catch (error) {
    // Acceptance telemetry must never fail a production collection task.
    console.warn(JSON.stringify({
      event: "migration_acceptance.record_failed",
      path,
      error: String(error).slice(0, 300),
    }));
  }
}

export async function getMigrationAcceptanceStatus(env: QueueEnv): Promise<unknown> {
  const windowStart = Math.max(
    0,
    Number(env.CLOUDFLARE_ACCEPTANCE_WINDOW_START) || Date.now() - 7 * 86_400_000,
  );
  const response = await acceptanceLedger(env).fetch(
    `https://acceptance/status?windowStart=${windowStart}&stage6WindowStart=${
      Math.max(0, Number(env.CLOUDFLARE_STAGE6_WINDOW_START) || 0)
    }&stage3RequiredDays=${
      Math.max(0, Number(env.CLOUDFLARE_STAGE3_REQUIRED_DAYS ?? "7") || 0)
    }&stage6RequiredDays=${
      Math.max(0, Number(env.CLOUDFLARE_STAGE6_REQUIRED_DAYS ?? "14") || 0)
    }`,
  );
  if (!response.ok) throw new Error(`migration acceptance status HTTP ${response.status}`);
  return response.json();
}

export async function getBrowserShadowStatus(
  env: QueueEnv,
): Promise<BrowserShadowBudgetState | { status: "idle" }> {
  const response = await browserShadowBudget(env).fetch("https://browser-shadow-budget/status");
  if (!response.ok) throw new Error(`browser shadow budget status HTTP ${response.status}`);
  return response.json();
}

async function coordinatorPost<T>(
  env: QueueEnv,
  profile: MonitorProfile,
  path: string,
  body: unknown,
): Promise<T> {
  const response = await coordinator(env, profile).fetch(`https://coordinator${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`coordinator ${path} HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
  return response.json<T>();
}

export async function getCoordinatorStatus(
  env: QueueEnv,
  profile: MonitorProfile,
): Promise<CoordinatorStats | { status: "idle" }> {
  const response = await coordinator(env, profile).fetch("https://coordinator/status");
  if (!response.ok) throw new Error(`coordinator status HTTP ${response.status}`);
  return response.json();
}

function statusSummary(state: CoordinatorStats): string {
  const { briefingItems: _briefingItems, ...summary } = state;
  return boundedJson(summary);
}

function cycleAcceptanceRecord(
  state: CoordinatorStats,
  env: QueueEnv,
): AcceptanceCycleRecord {
  const flags = getCloudflareFeatureFlags(env);
  return {
    cycleId: state.cycleId,
    profile: state.profile,
    status: state.status === "partial_failure" ? "partial_failure" : "success",
    startedAt: state.startedAt,
    finishedAt: state.finishedAt || Date.now(),
    discovered: state.discovered,
    accepted: state.accepted,
    completed: state.completed,
    inserted: state.inserted,
    analyzed: state.analyzed,
    analysisFailed: state.analysisFailed,
    failed: state.failed,
    analysisNeurons: state.analysisNeurons,
    analysisFallbacks: state.analysisFallbacks,
    analysisCostUsd: state.analysisCostUsd,
    analysisProviderDist: state.analysisProviderDist || {},
    sourceDist: state.sourceDist || {},
    insertedSourceDist: state.insertedSourceDist || {},
    dedupExisting: state.dedupExisting || 0,
    dedupConflicts: state.dedupConflicts || 0,
    realtimeAlerts: state.realtimeAlerts || 0,
    featureFlags: {
      realtimeAlerts: flags.realtimeAlerts,
      briefing: flags.briefing,
      failureNotifications: flags.failureNotifications,
    },
    sourceDiagnostics: state.sourceDiagnostics || {},
    fetchTelemetry: state.fetchTelemetry || {
      attempts: 0,
      successes: 0,
      fallbacks: 0,
      durationMs: 0,
      contentChars: 0,
      costUsd: 0,
      engineDist: {},
      failureReasons: {},
      domains: {},
    },
  };
}

async function enqueuePostCycleIfEnabled(
  env: QueueEnv,
  state: CoordinatorStats,
): Promise<void> {
  const flags = getCloudflareFeatureFlags(env);
  const failureReason = cycleFailureReason(state);
  if (!flags.briefing && !(flags.failureNotifications && failureReason)) {
    return;
  }
  const claim = await coordinatorPost<{
    accepted: boolean;
  }>(env, state.profile, "/claim-post-cycle", { cycleId: state.cycleId });
  if (!claim.accepted) return;
  await env.MONITOR_QUEUE.send({
    kind: "post_cycle",
    cycleId: state.cycleId,
    profile: state.profile,
    status: state.status,
    keywords: state.keywords,
    sourceCount: state.sources.length,
    inserted: state.inserted,
    briefingItems: state.briefingItems,
    xErrors: state.sourceDiagnostics?.x?.errors,
    ...(failureReason ? { failureReason } : {}),
  } satisfies PostCycleTask);
}

async function syncLegacyStatus(env: QueueEnv, state: CoordinatorStats): Promise<void> {
  const terminal = state.status === "success" || state.status === "partial_failure";
  const error = state.status === "partial_failure"
    ? `${state.discoveryFailed} discovery failures; ${state.analysisFailed} analysis failures; ${state.failed} item failures`
    : "";
  await Promise.all([
    db.setSysConfig(CF_STATUS_KEYS.mode, "primary"),
    db.setSysConfig(CF_STATUS_KEYS.task, state.profile),
    db.setSysConfig(CF_STATUS_KEYS.status, state.status),
    db.setSysConfig(CF_STATUS_KEYS.startedAt, String(state.startedAt)),
    db.setSysConfig(CF_STATUS_KEYS.finishedAt, terminal ? String(state.finishedAt || Date.now()) : ""),
    db.setSysConfig(CF_STATUS_KEYS.summary, statusSummary(state)),
    db.setSysConfig(CF_STATUS_KEYS.error, error),
  ]);
  if (terminal) {
    await recordAcceptance(env, "/record-cycle", cycleAcceptanceRecord(state, env));
    await enqueuePostCycleIfEnabled(env, state);
    try {
      await trackSourceHealth(env, state);
    } catch (error) {
      console.warn(JSON.stringify({ event: "source_health.error", error: String(error).slice(0, 300) }));
    }
  }
}

async function lastArticleTimes(): Promise<Record<string, number>> {
  const rows = await rawRows<{ sourcePlatform: string; last: number }>(
    sql.raw("SELECT sourcePlatform, MAX(createdAt) AS last FROM monitor_articles GROUP BY sourcePlatform"),
  );
  // createdAt is stored in seconds; normalise to ms either way.
  return Object.fromEntries(rows
    .filter(row => row.sourcePlatform && Number(row.last) > 0)
    .map(row => [row.sourcePlatform, Number(row.last) < 1e12 ? Number(row.last) * 1000 : Number(row.last)]));
}

async function trackSourceHealth(env: QueueEnv, state: CoordinatorStats): Promise<void> {
  const diagnostics = state.sourceDiagnostics || {};
  if (Object.keys(diagnostics).length === 0) return;
  const now = Date.now();
  let health = parseSourceHealthState(await db.getSysConfig(SOURCE_HEALTH_KEY));
  const isNew = Object.keys(diagnostics).some(name => !health.sources[name]);
  health = recordDiagnostics(health, diagnostics, now, isNew ? await lastArticleTimes() : {});
  try {
    const local = JSON.parse((await db.getSysConfig(LOCAL_HEALTH_KEY)) || "{}");
    if (local && typeof local === "object") health = mergeLocalHealth(health, local, now);
  } catch {
    // a corrupt heartbeat must not block the cloud sources' alerts
  }
  const { down, due, recovered } = evaluateOutages(health, now);
  if ((due.length > 0 || recovered.length > 0) && getCloudflareFeatureFlags(env).failureNotifications) {
    const message = buildOutageMessage(down, recovered);
    const result = await dispatchNotification({
      messageType: "alert",
      title: message.title,
      content: message.content,
      severity: "high",
      dedupKey: `source_outage:${[...due, ...recovered].map(item => item.name).sort().join(",")}:${Math.floor(now / 3_600_000)}`,
    });
    // Mark only after a real send, so silent hours or a missing channel retry next cycle.
    if (result.sent > 0) {
      health = markNotified(health, due.map(item => item.name), recovered.map(item => item.name), now);
    }
    console.log(JSON.stringify({
      event: "source_health.notified",
      due: due.map(item => item.name),
      recovered: recovered.map(item => item.name),
      sent: result.sent,
    }));
  }
  await db.setSysConfig(SOURCE_HEALTH_KEY, JSON.stringify(health));
}

function buildDiscoveryTasks(
  cycle: BootstrapTask,
  keywords: Keyword[],
  budgetGrant: { firecrawl: number; serper: number; xAvailable: boolean },
  env: QueueEnv,
  runBinance: boolean,
): DiscoveryTask[] {
  const base = {
    kind: "discovery" as const,
    cycleId: cycle.cycleId,
    profile: cycle.profile,
  };
  if (cycle.profile === "monitor_primary_news") {
    const serper = keywords.map((keyword, index) => ({
      ...base,
      taskId: `serper:${index}`,
      sourceName: "serper",
      keywords: [keyword],
      budgetReserved: index < budgetGrant.serper,
    }));
    const rss = RSS_FEEDS.map((shard, index) => ({
      ...base,
      taskId: `rss:${index}`,
      sourceName: "rss",
      shard,
      keywords,
    }));
    const wechat = env.CLOUDFLARE_WECHAT_ENABLED === "false"
      ? []
      : [{
          ...base,
          taskId: "wechat:0",
          sourceName: "wechat",
          keywords,
          serperFallbacksReserved: 0,
        }];
    return [...serper, ...rss, ...wechat];
  }

  const gateFirecrawlEnabled = env.CLOUDFLARE_GATE_FIRECRAWL_ENABLED !== "false";
  const gate = !gateDue(cycle) ? [] : gateFirecrawlEnabled
    ? GATE_LIST_URLS.map((shard, index) => ({
        ...base,
        taskId: `gate_square:${index}`,
        sourceName: "gate_square",
        shard,
        keywords,
        budgetReserved: index < budgetGrant.firecrawl,
        fallbackOnly: false,
      }))
    : [{
        ...base,
        taskId: "gate_square:serper",
        sourceName: "gate_square",
        keywords,
        fallbackOnly: true,
      }];
  const telegram = TELEGRAM_CHANNELS.map((shard, index) => ({
    ...base,
    taskId: `telegram:${index}`,
    sourceName: "telegram",
    shard,
    keywords,
  }));
  const x = budgetGrant.xAvailable
    ? [{
        ...base,
        taskId: "x:0",
        sourceName: "x",
        keywords,
        budgetReserved: true,
      }]
    : [];
  const binance = runBinance
    ? [{
        ...base,
        taskId: `${BINANCE_BROWSER_SOURCE}:0`,
        sourceName: BINANCE_BROWSER_SOURCE,
        keywords,
        budgetReserved: budgetGrant.serper > 0,
      }]
    : [];
  const chineseSocialKeywords = configuredChineseSocialKeywords(env, keywords);
  let remainingSerper = Math.max(
    0,
    budgetGrant.serper - (binance.length > 0 ? 1 : 0),
  );
  let remainingBrowserCalls = chineseSocialBrowserEnabled(env)
    ? Math.min(50, positiveInt(env.CLOUDFLARE_CHINESE_SOCIAL_BROWSER_MAX_CALLS_PER_RUN, 35))
    : 0;
  const chineseSocial: DiscoveryTask[] = [];
  if (chineseSocialDue(cycle, env) && chineseSocialKeywords.length > 0) {
    for (const sourceName of configuredChineseSocialSources(env)) {
      const browserKeywordCount = remainingBrowserCalls > 0 ? chineseSocialKeywords.length : 0;
      const fallbackKeywordCount = Math.min(chineseSocialKeywords.length, remainingSerper);
      const taskKeywordCount = Math.max(browserKeywordCount, fallbackKeywordCount);
      const taskKeywords = chineseSocialKeywords.slice(0, taskKeywordCount);
      if (taskKeywords.length === 0) break;
      chineseSocial.push({
        ...base,
        taskId: `${sourceName}:0`,
        sourceName,
        keywords: taskKeywords,
        budgetReserved: fallbackKeywordCount > 0,
        serperFallbacksReserved: fallbackKeywordCount,
        browserPreferred: browserKeywordCount === taskKeywords.length,
      });
      remainingBrowserCalls = Math.max(0, remainingBrowserCalls - (browserKeywordCount > 0 ? 1 : 0));
      remainingSerper = Math.max(0, remainingSerper - fallbackKeywordCount);
    }
  }
  return [...gate, ...telegram, ...x, ...binance, ...chineseSocial];
}

async function bootstrap(task: BootstrapTask, env: QueueEnv): Promise<void> {
  const scheduler = await db.getSchedulerConfig();
  if (!scheduler?.monitorEnabled) return;
  const allKeywords = await db.listMonitorKeywords(true);
  const maxKeywords = positiveInt(env.CLOUDFLARE_PRIMARY_MAX_KEYWORDS, 100);
  const keywords = allKeywords.slice(0, maxKeywords).map((item) => ({
    keyword: item.keyword,
    priority: item.priority,
  }));
  const isNews = task.profile === "monitor_primary_news";
  const runBinance = binanceDue(task, env) && (Boolean(task.forceBinance) ||
    binanceProbeDue(await db.getSysConfig(BINANCE_REFUSED_KEY), shanghaiParts(task.scheduledTime).hour));
  const runChineseSocial = chineseSocialDue(task, env);
  const chineseSocialKeywordCount = configuredChineseSocialKeywords(env, keywords).length;
  const chineseSocialSerperCalls = runChineseSocial
    && !chineseSocialBrowserEnabled(env)
    ? configuredChineseSocialSources(env).length * chineseSocialKeywordCount
    : 0;
  const gateFirecrawlEnabled = env.CLOUDFLARE_GATE_FIRECRAWL_ENABLED !== "false";
  const budgetGrant = await budget.reserveQueuedBudget({
    serper: isNews
      ? keywords.length
      : (runBinance ? 1 : 0) + chineseSocialSerperCalls,
    firecrawl: gateDue(task) && gateFirecrawlEnabled ? GATE_LIST_URLS.length : 0,
  });
  const discoveryTasks = buildDiscoveryTasks(task, keywords, budgetGrant, env, runBinance);
  const maxArticles = isNews
    ? positiveInt(env.CLOUDFLARE_PRIMARY_NEWS_MAX_ARTICLES, 12)
    : positiveInt(env.CLOUDFLARE_PRIMARY_SOCIAL_MAX_ARTICLES, 14);
  const state = await coordinatorPost<CoordinatorStats>(env, task.profile, "/start", {
    cycleId: task.cycleId,
    profile: task.profile,
    maxArticles,
    keywords: keywords.length,
    sources: isNews
      ? [
          "serper",
          "rss",
          ...(discoveryTasks.some((item) => item.sourceName === "wechat") ? ["wechat"] : []),
        ]
      : [
          ...(discoveryTasks.some((item) => item.sourceName === "gate_square") ? ["gate_square"] : []),
          "telegram",
          "x",
          ...(discoveryTasks.some((item) => item.sourceName === BINANCE_BROWSER_SOURCE)
            ? ["binance_square"]
            : []),
          ...configuredChineseSocialSources(env)
            .filter((sourceName) =>
              discoveryTasks.some((item) => item.sourceName === sourceName),
            )
            .map((sourceName) => sourceName.replace(/_serper$/, "")),
        ],
    discoveryExpected: discoveryTasks.length,
  });
  await syncLegacyStatus(env, state);
  if (discoveryTasks.length === 0) return;
  await env.MONITOR_QUEUE.sendBatch(discoveryTasks.map((body) => ({ body })));
}

function configuredBinanceTerms(env: QueueEnv): string[] {
  return (env.CLOUDFLARE_BINANCE_QUERY_TERMS || "孙宇晨,TRON")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function binanceQueries(env: QueueEnv): string[] {
  const max = Math.min(8, positiveInt(env.CLOUDFLARE_BINANCE_MAX_QUERIES, 1));
  return configuredBinanceTerms(env).slice(0, max);
}

function sourceDiagnostic(
  result: BinanceBrowserSearchResult,
  mode: "shadow" | "write",
  provider: "browser" | "serper",
  enqueued: number,
): SourceDiagnostic {
  const errors = result.diagnostics
    .filter((item) => item.error)
    .map(binanceErrorText)
    .slice(0, 3);
  const status =
    !result.ok
      ? "failed"
      : errors.length > 0
        ? "partial"
        : result.posts.length > 0
          ? "success"
          : "empty";
  return {
    status,
    mode,
    provider,
    discovered: result.posts.length,
    enqueued,
    durationMs: result.durationMs,
    queriesAttempted: result.queriesAttempted,
    queriesSucceeded: result.queriesSucceeded,
    ...(errors.length > 0 ? { errors } : {}),
    updatedAt: Date.now(),
  };
}

function binanceAcceptanceRecord(input: {
  runId: string;
  mode: "shadow" | "write";
  provider: "browser" | "serper";
  result: BinanceBrowserSearchResult;
  matched: Map<string, MatchedPost>;
  enqueued: number;
  startedAt: number;
}): BinanceAcceptanceRecord {
  const diagnostic = sourceDiagnostic(
    input.result,
    input.mode,
    input.provider,
    input.enqueued,
  );
  const sampleUrls = Array.from(input.matched.values())
    .slice(0, 3)
    .map((item) => item.post.url);
  return {
    runId: input.runId,
    mode: input.mode,
    provider: input.provider,
    status: diagnostic.status,
    startedAt: input.startedAt,
    finishedAt: Date.now(),
    rawPosts: input.result.posts.length,
    matchedPosts: input.matched.size,
    enqueued: input.enqueued,
    queriesAttempted: input.result.queriesAttempted,
    queriesSucceeded: input.result.queriesSucceeded,
    validSampleUrls: sampleUrls.filter((url) => binancePostUrl(url) != null).length,
    invalidSampleUrls: sampleUrls.filter((url) => binancePostUrl(url) == null).length,
    errors: diagnostic.errors || [],
  };
}

function binancePostUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (!/(^|\.)binance\.com$/i.test(url.hostname)) return null;
    if (!/\/square\/post\/[^/]+/i.test(url.pathname)) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

async function searchBinanceViaSerper(env: QueueEnv): Promise<DiscoveredPost[]> {
  const queryTerms = configuredBinanceTerms(env)
    .map((term) => /\s/.test(term) ? `"${term}"` : term)
    .join(" OR ");
  const results = await searchWeb(
    `site:binance.com/zh-CN/square/post (${queryTerms})`,
    { tbs: "qdr:w", num: 10, gl: "us", hl: "zh-cn" },
  );
  const posts: DiscoveredPost[] = [];
  const seen = new Set<string>();
  for (const item of results) {
    const url = binancePostUrl(item.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    posts.push({
      url,
      title: item.title,
      contentSnippet: item.snippet,
      author: item.source,
      publishedAt: parseSerperDate(item.date),
      sourceName: "binance_square_serper",
      sourcePlatform: "binance_square",
      fetchEngineHint: "serper_site_search",
      fetchCostUsdHint: 0,
    });
  }
  return posts;
}

async function fetchBinancePosts(
  env: QueueEnv,
  serperBudgetReserved: boolean,
  probeOnly = false,
): Promise<{ result: BinanceBrowserSearchResult; provider: "browser" | "serper" }> {
  const startedAt = Date.now();
  const queries = binanceQueries(env).slice(0, probeOnly ? 1 : undefined);
  const results: BinanceBrowserSearchResult[] = [];
  for (const batch of binanceQueryBatches(queries, 2)) {
    results.push(...await Promise.all(batch.map(async (query): Promise<BinanceBrowserSearchResult> => {
      const queryStartedAt = Date.now();
      try {
        const response = await env.BINANCE_BROWSER.fetch("https://binance-browser/search", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ queries: [query], pageSize: 20 }),
          signal: AbortSignal.timeout(55_000),
        });
        if (!response.ok) {
          throw new Error(
            `Binance Browser Worker HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`,
          );
        }
        return await response.json<BinanceBrowserSearchResult>();
      } catch (error) {
        return {
          ok: false,
          posts: [],
          durationMs: Date.now() - queryStartedAt,
          sessionId: "",
          queriesRequested: 1,
          queriesExecuted: 0,
          queriesTruncated: 0,
          queriesAttempted: 1,
          queriesSucceeded: 0,
          diagnostics: [{
            query,
            status: "failed",
            posts: 0,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
          }],
        };
      }
    })));
  }
  const postsByUrl = new Map(results.flatMap((result) => result.posts).map((post) => [post.url, post]));
  const browserResult: BinanceBrowserSearchResult = {
    ok: results.some((result) => result.ok),
    posts: Array.from(postsByUrl.values()),
    durationMs: Date.now() - startedAt,
    sessionId: results.map((result) => result.sessionId).filter(Boolean).join(","),
    queriesRequested: queries.length,
    queriesExecuted: results.reduce(
      (total, result) => total + (result.queriesExecuted ?? result.queriesAttempted),
      0,
    ),
    queriesTruncated: results.reduce(
      (total, result) => total + (result.queriesTruncated ?? 0),
      0,
    ),
    queriesAttempted: results.reduce((total, result) => total + result.queriesAttempted, 0),
    queriesSucceeded: results.reduce((total, result) => total + result.queriesSucceeded, 0),
    diagnostics: results.flatMap((result) => result.diagnostics),
  };
  if (!binanceBrowserNeedsFallback(browserResult) || !serperBudgetReserved) {
    return { result: browserResult, provider: "browser" };
  }

  try {
    const posts = await searchBinanceViaSerper(env);
    return {
      provider: "serper",
      result: {
        ...browserResult,
        ok: true,
        posts,
        durationMs: Date.now() - startedAt,
        queriesRequested: browserResult.queriesRequested,
        queriesExecuted: browserResult.queriesExecuted,
        queriesTruncated: browserResult.queriesTruncated,
        queriesAttempted: browserResult.queriesAttempted + 1,
        queriesSucceeded: 1,
        diagnostics: [
          ...browserResult.diagnostics,
          {
            query: "serper_site_search",
            status: posts.length > 0 ? "success" : "empty",
            posts: posts.length,
          },
        ],
      },
    };
  } catch (error) {
    return {
      provider: "serper",
      result: {
        ...browserResult,
        durationMs: Date.now() - startedAt,
        queriesRequested: browserResult.queriesRequested,
        queriesExecuted: browserResult.queriesExecuted,
        queriesTruncated: browserResult.queriesTruncated,
        queriesAttempted: browserResult.queriesAttempted + 1,
        diagnostics: [
          ...browserResult.diagnostics,
          {
            query: "serper_site_search",
            status: "failed",
            posts: 0,
            error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
          },
        ],
      },
    };
  }
}

type MatchedPost = {
  post: DiscoveredPost;
  normalizedUrl: string;
  matched: Set<string>;
};

function matchBinancePosts(
  sourcePosts: DiscoveredPost[],
  keywords: Keyword[],
): Map<string, MatchedPost> {
  const posts = new Map<string, MatchedPost>();
  for (const post of sourcePosts) {
    if (!post.url) continue;
    const content = `${post.title || ""} ${post.fullContent || post.contentSnippet || ""}`;
    const matched = keywords
      .filter((keyword) => keywordMatchesText(keyword.keyword, content))
      .map((keyword) => keyword.keyword);
    if (matched.length === 0) continue;
    const normalizedUrl = normalizeUrl(post.url);
    const urlHash = sha256(normalizedUrl);
    const current = posts.get(urlHash);
    if (current) matched.forEach((keyword) => current.matched.add(keyword));
    else posts.set(urlHash, {
      post,
      normalizedUrl,
      matched: new Set(matched),
    });
  }
  return posts;
}

export async function getBinanceProbeStatus(): Promise<Record<string, string | null>> {
  return Object.fromEntries(await Promise.all(
    Object.entries(BINANCE_STATUS_KEYS).map(async ([name, key]) => [
      name,
      await db.getSysConfig(key),
    ]),
  ));
}

export async function getWechatProbeStatus(): Promise<Record<string, string | null>> {
  return Object.fromEntries(await Promise.all(
    Object.entries(WECHAT_STATUS_KEYS).map(async ([name, key]) => [
      name,
      await db.getSysConfig(key),
    ]),
  ));
}

export async function getGeoQueueStatus(): Promise<{
  daily: Record<string, string | null>;
  weekly: Record<string, string | null>;
}> {
  const read = async (keys: Record<string, string>) => Object.fromEntries(await Promise.all(
    Object.entries(keys).map(async ([name, key]) => [name, await db.getSysConfig(key)]),
  ));
  return {
    daily: await read(GEO_DAILY_STATUS_KEYS),
    weekly: await read(GEO_WEEKLY_STATUS_KEYS),
  };
}

export async function getOpenRouterPreflightStatus(): Promise<{
  status: string | null;
  checkedAt: string | null;
  summary: string | null;
  error: string | null;
}> {
  return {
    status: await db.getSysConfig(OPENROUTER_PREFLIGHT_STATUS_KEYS.status),
    checkedAt: await db.getSysConfig(OPENROUTER_PREFLIGHT_STATUS_KEYS.checkedAt),
    summary: await db.getSysConfig(OPENROUTER_PREFLIGHT_STATUS_KEYS.summary),
    error: await db.getSysConfig(OPENROUTER_PREFLIGHT_STATUS_KEYS.error),
  };
}

export async function getCleanupStatus(): Promise<Record<string, string | null>> {
  return Object.fromEntries(await Promise.all(
    Object.entries(CLEANUP_STATUS_KEYS).map(async ([name, key]) => [
      name,
      await db.getSysConfig(key),
    ]),
  ));
}

export async function getFreshnessAuditStatus(): Promise<Record<string, string | null>> {
  return Object.fromEntries(await Promise.all(
    Object.entries(FRESHNESS_AUDIT_STATUS_KEYS).map(async ([name, key]) => [
      name,
      await db.getSysConfig(key),
    ]),
  ));
}

async function readOpenRouterPreflightResult(): Promise<OpenRouterPreflightResult | null> {
  const summary = await db.getSysConfig(OPENROUTER_PREFLIGHT_STATUS_KEYS.summary);
  if (!summary) return null;
  try {
    return JSON.parse(summary) as OpenRouterPreflightResult;
  } catch {
    return null;
  }
}

async function runOpenRouterPreflight(
  task: OpenRouterPreflightTask,
  env: QueueEnv,
): Promise<void> {
  const result = await probeOpenRouter({
    apiKey: env.OPENROUTER_API_KEY,
    baseUrl: env.OPENROUTER_BASE_URL,
    model: env.CLOUDFLARE_OPENROUTER_PREFLIGHT_MODEL,
    checkedAt: task.scheduledTime,
  });
  await Promise.all([
    db.setSysConfig(OPENROUTER_PREFLIGHT_STATUS_KEYS.status, result.status),
    db.setSysConfig(OPENROUTER_PREFLIGHT_STATUS_KEYS.checkedAt, String(result.checkedAt)),
    db.setSysConfig(OPENROUTER_PREFLIGHT_STATUS_KEYS.summary, JSON.stringify(result).slice(0, 2000)),
    db.setSysConfig(OPENROUTER_PREFLIGHT_STATUS_KEYS.error, result.error || ""),
  ]);
  console.log(JSON.stringify({ event: "openrouter_preflight.result", ...result }));
}

async function runObservedGeoShard(
  env: QueueEnv,
  task: GeoDailyShardTask | GeoWeeklyShardTask,
): Promise<void> {
  const daily = task.kind === "geo_daily_shard";
  const flags = getCloudflareFeatureFlags(env);
  if (daily ? !flags.geoDaily : !flags.geoWeekly) return;
  const keys = daily ? GEO_DAILY_STATUS_KEYS : GEO_WEEKLY_STATUS_KEYS;
  const name = daily ? "geo_daily_shard" : "geo_weekly_openrouter_shard";
  const startedAt = Date.now();
  if (
    !daily ||
    env.CLOUDFLARE_GEO_DAILY_REQUIRE_OPENROUTER_PREFLIGHT === "true"
  ) {
    const preflight = await readOpenRouterPreflightResult();
    const maxAgeHours = positiveInt(
      env.CLOUDFLARE_OPENROUTER_PREFLIGHT_MAX_AGE_HOURS,
      26,
    );
    if (!isFreshHealthyOpenRouter(preflight, startedAt, maxAgeHours)) {
      const cadence = daily ? "daily" : "weekly";
      const reason = preflight
        ? `OpenRouter preflight ${preflight.status}; ${cadence} GEO paused`
        : "OpenRouter preflight missing; GEO collection paused";
      await Promise.all([
        db.setSysConfig(keys.mode, "queue"),
        db.setSysConfig(keys.task, name),
        db.setSysConfig(keys.status, "blocked"),
        db.setSysConfig(keys.startedAt, String(startedAt)),
        db.setSysConfig(keys.finishedAt, String(Date.now())),
        db.setSysConfig(keys.summary, boundedJson({ preflight })),
        db.setSysConfig(keys.error, reason),
      ]);
      console.warn(JSON.stringify({
        event: `${daily ? "geo_daily" : "geo_weekly"}.blocked_by_openrouter_preflight`,
        reason,
      }));
      return;
    }
  }
  await Promise.all([
    db.setSysConfig(keys.mode, "queue"),
    db.setSysConfig(keys.task, name),
    db.setSysConfig(keys.status, "running"),
    db.setSysConfig(keys.startedAt, String(startedAt)),
    db.setSysConfig(keys.error, ""),
  ]);
  try {
    const result = daily
      ? await runCloudflareGeoDailyShard({
          maxCells: positiveInt(env.CLOUDFLARE_GEO_DAILY_MAX_CELLS, 4),
          maxTotalCells: positiveInt(env.CLOUDFLARE_GEO_DAILY_TOTAL_CELLS, 24),
          concurrency: positiveInt(env.CLOUDFLARE_GEO_DAILY_CONCURRENCY, 2),
          timestamp: task.scheduledTime,
        })
      : await runCloudflareGeoWeeklyShard({
          maxCells: positiveInt(env.CLOUDFLARE_GEO_WEEKLY_MAX_CELLS, 6),
          concurrency: positiveInt(env.CLOUDFLARE_GEO_WEEKLY_CONCURRENCY, 3),
          maxTokens: positiveInt(env.CLOUDFLARE_GEO_WEEKLY_MAX_TOKENS, 1536),
          timestamp: task.scheduledTime,
          allPlatforms: env.CLOUDFLARE_GEO_WEEKLY_ALL_PLATFORMS === "true",
        });
    await recordAcceptance(env, "/record-geo", {
      runId: `${name}:${task.scheduledTime}`,
      cadence: daily ? "daily" : "weekly",
      period: daily ? result.day : result.week,
      status: result.failed > 0 ? "partial_failure" : "success",
      batchId: result.batchId,
      totalCells: result.totalCells,
      cursorBefore: result.cursorBefore,
      cursorAfter: result.cursorAfter,
      attempted: result.attempted,
      completed: result.completed,
      failed: result.failed,
      remaining: result.remaining,
      done: result.done,
      provider: result.provider,
      finishedAt: Date.now(),
    } satisfies GeoAcceptanceRecord);
    await Promise.all([
      db.setSysConfig(keys.status, result.failed > 0 ? "partial_failure" : "success"),
      db.setSysConfig(keys.finishedAt, String(Date.now())),
      db.setSysConfig(keys.summary, boundedJson(result)),
      db.setSysConfig(
        keys.error,
        result.failed > 0 ? `${result.failed} GEO cells failed` : "",
      ),
    ]);
    if (task.catchUp && result.failed === 0 && result.remaining > 0) {
      await env.MONITOR_QUEUE.send(
        { ...task },
        {
          delaySeconds: Math.min(
            60,
            Math.max(1, positiveInt(env.CLOUDFLARE_GEO_CATCHUP_DELAY_SECONDS, 5)),
          ),
        },
      );
    }
  } catch (error) {
    const message = String(error).slice(0, 1000);
    await recordAcceptance(env, "/record-geo", {
      runId: `${name}:${task.scheduledTime}`,
      cadence: daily ? "daily" : "weekly",
      period: "",
      status: "failed",
      batchId: null,
      totalCells: 0,
      cursorBefore: 0,
      cursorAfter: 0,
      attempted: 0,
      completed: 0,
      failed: 1,
      remaining: 0,
      done: false,
        provider: "openrouter",
      error: message,
      finishedAt: Date.now(),
    } satisfies GeoAcceptanceRecord);
    await Promise.all([
      db.setSysConfig(keys.status, "failed"),
      db.setSysConfig(keys.finishedAt, String(Date.now())),
      db.setSysConfig(keys.error, message),
    ]);
    throw error;
  }
}

async function binanceProbe(task: BinanceProbeTask, env: QueueEnv): Promise<void> {
  const startedAt = Date.now();
  await Promise.all([
    db.setSysConfig(BINANCE_STATUS_KEYS.status, "running"),
    db.setSysConfig(BINANCE_STATUS_KEYS.mode, "shadow"),
    db.setSysConfig(BINANCE_STATUS_KEYS.startedAt, String(startedAt)),
    db.setSysConfig(BINANCE_STATUS_KEYS.error, ""),
  ]);
  try {
    const allKeywords = await db.listMonitorKeywords(true);
    const maxKeywords = positiveInt(env.CLOUDFLARE_PRIMARY_MAX_KEYWORDS, 100);
    const keywords = allKeywords.slice(0, maxKeywords).map((item) => ({
      keyword: item.keyword,
      priority: item.priority,
    }));
    const grant = await budget.reserveQueuedBudget({ serper: 1 });
    const { result, provider } = await fetchBinancePosts(env, grant.serper > 0);
    const matched = matchBinancePosts(result.posts, keywords);
    const diagnostic = {
      ...sourceDiagnostic(result, "shadow", provider, 0),
      discovered: matched.size,
    };
    await recordAcceptance(env, "/record-binance", binanceAcceptanceRecord({
      runId: `probe:${task.scheduledTime}`,
      mode: "shadow",
      provider,
      result,
      matched,
      enqueued: 0,
      startedAt,
    }));
    await Promise.all([
      db.setSysConfig(BINANCE_STATUS_KEYS.status, diagnostic.status),
      db.setSysConfig(BINANCE_STATUS_KEYS.provider, provider),
      db.setSysConfig(BINANCE_STATUS_KEYS.finishedAt, String(Date.now())),
      db.setSysConfig(BINANCE_STATUS_KEYS.summary, boundedJson({
        scheduledTime: task.scheduledTime,
        rawPosts: result.posts.length,
        matchedPosts: matched.size,
        queriesRequested: result.queriesRequested,
        queriesExecuted: result.queriesExecuted,
        queriesTruncated: result.queriesTruncated,
        samples: Array.from(matched.values()).slice(0, 3).map((item) => ({
          title: item.post.title.slice(0, 160),
          url: item.post.url.slice(0, 500),
        })),
        diagnostic,
      })),
      db.setSysConfig(BINANCE_STATUS_KEYS.error, (diagnostic.errors || []).join("; ").slice(0, 1000)),
    ]);
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
    await recordAcceptance(env, "/record-binance", {
      runId: `probe:${task.scheduledTime}`,
      mode: "shadow",
      provider: "browser",
      status: "failed",
      startedAt,
      finishedAt: Date.now(),
      rawPosts: 0,
      matchedPosts: 0,
      enqueued: 0,
      queriesAttempted: binanceQueries(env).length,
      queriesSucceeded: 0,
      validSampleUrls: 0,
      invalidSampleUrls: 0,
      errors: [message],
    } satisfies BinanceAcceptanceRecord);
    await Promise.all([
      db.setSysConfig(BINANCE_STATUS_KEYS.status, "failed"),
      db.setSysConfig(BINANCE_STATUS_KEYS.finishedAt, String(Date.now())),
      db.setSysConfig(BINANCE_STATUS_KEYS.error, message),
    ]);
  }
}

async function finishDiscovery(
  task: DiscoveryTask,
  env: QueueEnv,
  values: {
    discovered: number;
    enqueued: number;
    failed: boolean;
    sourceName?: string;
    diagnostic?: SourceDiagnostic;
  },
): Promise<void> {
  if (values.sourceName === "wechat" && values.diagnostic) {
    const finishedAt = values.diagnostic.updatedAt || Date.now();
    await Promise.all([
      db.setSysConfig(WECHAT_STATUS_KEYS.status, values.diagnostic.status),
      db.setSysConfig(WECHAT_STATUS_KEYS.provider, values.diagnostic.provider || "unknown"),
      db.setSysConfig(WECHAT_STATUS_KEYS.startedAt, String(finishedAt - (values.diagnostic.durationMs || 0))),
      db.setSysConfig(WECHAT_STATUS_KEYS.finishedAt, String(finishedAt)),
      db.setSysConfig(WECHAT_STATUS_KEYS.summary, JSON.stringify({
        discovered: values.diagnostic.discovered,
        enqueued: values.diagnostic.enqueued,
        queriesAttempted: values.diagnostic.queriesAttempted,
        queriesSucceeded: values.diagnostic.queriesSucceeded,
      })),
      db.setSysConfig(WECHAT_STATUS_KEYS.error, (values.diagnostic.errors || []).join("; ").slice(0, 1000)),
    ]);
  }
  const state = await coordinatorPost<CoordinatorStats>(
    env,
    task.profile,
    "/discovery-done",
    {
      cycleId: task.cycleId,
      taskId: task.taskId,
      ...values,
    },
  );
  if (state.status === "success" || state.status === "partial_failure") {
    await syncLegacyStatus(env, state);
  }
}

async function discoverBinance(task: DiscoveryTask, env: QueueEnv): Promise<void> {
  const writeEnabled = env.CLOUDFLARE_BINANCE_WRITE_ENABLED === "true";
  const mode = writeEnabled ? "write" : "shadow";
  const refusedSince = await db.getSysConfig(BINANCE_REFUSED_KEY);
  const { result, provider } = await fetchBinancePosts(
    env,
    task.budgetReserved === true,
    Boolean(refusedSince),
  );
  if (binanceAccessRefused(result.diagnostics)) {
    if (!refusedSince) await db.setSysConfig(BINANCE_REFUSED_KEY, String(Date.now()));
  } else if (refusedSince && result.queriesSucceeded > 0) {
    await db.setSysConfig(BINANCE_REFUSED_KEY, "");
  }

  const posts = matchBinancePosts(result.posts, task.keywords);

  const selected = writeEnabled
    ? Array.from(posts.entries()).slice(0, SOURCE_LIMITS[BINANCE_BROWSER_SOURCE])
    : [];
  if (selected.length > 0) {
    await env.MONITOR_QUEUE.sendBatch(selected.map(([urlHash, value]) => ({
      body: {
        kind: "candidate",
        cycleId: task.cycleId,
        profile: task.profile,
        deliveryId: `${task.taskId}:${urlHash}`,
        urlHash,
        normalizedUrl: value.normalizedUrl,
        post: value.post,
        matchedKeywords: Array.from(value.matched),
      },
    })));
  }
  const diagnostic = sourceDiagnostic(result, mode, provider, selected.length);
  const finishedAt = Date.now();
  await Promise.all([
    db.setSysConfig(BINANCE_STATUS_KEYS.status, diagnostic.status),
    db.setSysConfig(BINANCE_STATUS_KEYS.provider, provider),
    db.setSysConfig(BINANCE_STATUS_KEYS.mode, mode),
    db.setSysConfig(BINANCE_STATUS_KEYS.startedAt, String(finishedAt - result.durationMs)),
    db.setSysConfig(BINANCE_STATUS_KEYS.finishedAt, String(finishedAt)),
    db.setSysConfig(BINANCE_STATUS_KEYS.summary, JSON.stringify({
      rawPosts: result.posts.length,
      matchedPosts: posts.size,
      enqueued: selected.length,
      queriesRequested: result.queriesRequested,
      queriesExecuted: result.queriesExecuted,
      queriesTruncated: result.queriesTruncated,
    })),
    db.setSysConfig(BINANCE_STATUS_KEYS.error, (diagnostic.errors || []).join("; ").slice(0, 1000)),
  ]);
  await recordAcceptance(env, "/record-binance", binanceAcceptanceRecord({
    runId: `${task.cycleId}:${task.taskId}`,
    mode,
    provider,
    result,
    matched: posts,
    enqueued: selected.length,
    startedAt: finishedAt - result.durationMs,
  }));
  console.log(JSON.stringify({
    event: "binance_square.discovery",
    cycleId: task.cycleId,
    mode,
    provider,
    rawPosts: result.posts.length,
    matchedPosts: posts.size,
    enqueued: selected.length,
    queriesRequested: result.queriesRequested,
    queriesExecuted: result.queriesExecuted,
    queriesTruncated: result.queriesTruncated,
    diagnostic,
  }));
  await finishDiscovery(task, env, {
    discovered: posts.size,
    enqueued: selected.length,
    failed: writeEnabled && !result.ok,
    sourceName: "binance_square",
    diagnostic: {
      ...diagnostic,
      discovered: posts.size,
    },
  });
}

type GateSerperItem = {
  url: string;
  title: string;
  snippet: string;
  date: string | null;
  source: string | null;
};

export function mapGateSerperFallback(
  items: GateSerperItem[],
  keywords: Array<{ keyword: string }>,
): Array<{ post: DiscoveredPost; normalizedUrl: string; matchedKeywords: string[] }> {
  const matches = new Map<string, {
    post: DiscoveredPost;
    normalizedUrl: string;
    matchedKeywords: Set<string>;
  }>();
  for (const item of items) {
    let url: URL;
    try {
      url = new URL(item.url);
    } catch {
      continue;
    }
    if (
      !/(^|\.)gate\.com$/i.test(url.hostname) ||
      !/^\/post\/status\/\d+/.test(url.pathname)
    ) continue;
    const text = `${item.title || ""} ${item.snippet || ""}`.trim();
    const matchedKeywords = keywords
      .map((keyword) => keyword.keyword.trim())
      .filter((keyword) => keyword && keywordMatchesText(keyword, text));
    if (matchedKeywords.length === 0) continue;
    const normalizedUrl = normalizeUrl(item.url);
    const urlHash = sha256(normalizedUrl);
    const existing = matches.get(urlHash);
    if (existing) {
      for (const keyword of matchedKeywords) existing.matchedKeywords.add(keyword);
      continue;
    }
    matches.set(urlHash, {
      normalizedUrl,
      matchedKeywords: new Set(matchedKeywords),
      post: {
        url: normalizedUrl,
        title: (item.title || item.snippet || "Gate Square post").slice(0, 512),
        contentSnippet: (item.snippet || item.title || "").slice(0, 4000),
        author: item.source || null,
        publishedAt: parseSerperDate(item.date),
        sourceName: "gate_square_serper",
        sourcePlatform: "gate_square",
      },
    });
  }
  return Array.from(matches.values()).map((value) => ({
    post: value.post,
    normalizedUrl: value.normalizedUrl,
    matchedKeywords: Array.from(value.matchedKeywords),
  }));
}

async function discoverGateViaSerper(
  task: DiscoveryTask,
  env: QueueEnv,
  upstreamErrors: string[],
): Promise<void> {
  const startedAt = Date.now();
  const configuredTerms = (env.CLOUDFLARE_GATE_SERPER_QUERY_TERMS ||
    "TRON,TRX,孙宇晨,Justin Sun")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(0, 4);
  const queryTerms = configuredTerms.length > 0 ? configuredTerms : ["TRON"];
  const grant = await budget.reserveQueuedBudget({ serper: queryTerms.length });
  if (grant.serper < 1) {
    const errors = [...upstreamErrors, "Serper monthly budget unavailable"];
    await finishDiscovery(task, env, {
      discovered: 0,
      enqueued: 0,
      failed: true,
      sourceName: "gate_square",
      diagnostic: {
        status: "failed",
        provider: "serper",
        discovered: 0,
        enqueued: 0,
        durationMs: Date.now() - startedAt,
        queriesAttempted: 0,
        queriesSucceeded: 0,
        errors,
        updatedAt: Date.now(),
      },
    });
    return;
  }
  const activeTerms = queryTerms.slice(0, grant.serper);
  try {
    const results = await Promise.allSettled(activeTerms.map((term) =>
      searchWeb(
        `site:gate.com/post/status "${term.replace(/"/g, "")}"`,
        {
          tbs: "qdr:w",
          num: 10,
          gl: hasCJK(term) ? "cn" : "us",
          hl: hasCJK(term) ? "zh-cn" : "en",
        },
      )
    ));
    const searchErrors: string[] = [];
    const items = results.flatMap((result, index) => {
      if (result.status === "fulfilled") return result.value;
      searchErrors.push(
        `${activeTerms[index]}: ${String(result.reason).slice(0, 160)}`,
      );
      return [];
    });
    const found = mapGateSerperFallback(items, task.keywords);
    const selected = found.slice(0, SOURCE_LIMITS.gate_square);
    if (selected.length > 0) {
      await env.MONITOR_QUEUE.sendBatch(selected.map((value) => ({
        body: {
          kind: "candidate",
          cycleId: task.cycleId,
          profile: task.profile,
          deliveryId: `${task.taskId}:${sha256(value.normalizedUrl)}`,
          urlHash: sha256(value.normalizedUrl),
          normalizedUrl: value.normalizedUrl,
          post: value.post,
          matchedKeywords: value.matchedKeywords,
        },
      })));
    }
    const diagnostic: SourceDiagnostic = {
      status:
        searchErrors.length > 0
          ? found.length > 0 ? "partial" : "failed"
          : found.length > 0 ? "success" : "empty",
      provider: "serper",
      discovered: found.length,
      enqueued: selected.length,
      durationMs: Date.now() - startedAt,
      queriesAttempted: activeTerms.length,
      queriesSucceeded: results.length - searchErrors.length,
      errors: [...upstreamErrors, ...searchErrors].slice(0, 6),
      updatedAt: Date.now(),
    };
    console.log(JSON.stringify({
      event: "gate_square.discovery",
      cycleId: task.cycleId,
      provider: "serper",
      queryTerms: activeTerms,
      rawResults: items.length,
      matchedPosts: found.length,
      enqueued: selected.length,
      upstreamErrors: [...upstreamErrors, ...searchErrors],
    }));
    await finishDiscovery(task, env, {
      discovered: found.length,
      enqueued: selected.length,
      failed: searchErrors.length === results.length,
      sourceName: "gate_square",
      diagnostic,
    });
  } catch (error) {
    const errors = [
      ...upstreamErrors,
      `Serper fallback: ${String(error).slice(0, 240)}`,
    ];
    await finishDiscovery(task, env, {
      discovered: 0,
      enqueued: 0,
      failed: true,
      sourceName: "gate_square",
      diagnostic: {
        status: "failed",
        provider: "serper",
        discovered: 0,
        enqueued: 0,
        durationMs: Date.now() - startedAt,
        queriesAttempted: 1,
        queriesSucceeded: 0,
        errors,
        updatedAt: Date.now(),
      },
    });
  }
}

const GATE_BROWSER_LAST_AT_KEY = "cf_gate_browser_last_at";

async function discoverGateViaCloudflareBrowser(
  task: DiscoveryTask,
  env: QueueEnv,
  upstreamErrors: string[],
): Promise<void> {
  const startedAt = Date.now();
  const intervalHours = Math.min(
    24,
    Math.max(1, positiveInt(env.CLOUDFLARE_GATE_BROWSER_INTERVAL_HOURS, 6)),
  );
  const lastAt = Number(await db.getSysConfig(GATE_BROWSER_LAST_AT_KEY)) || 0;
  if (startedAt - lastAt < intervalHours * 3_600_000) {
    await discoverGateViaSerper(task, env, [
      ...upstreamErrors,
      `Cloudflare Browser cooldown (${intervalHours}h)`,
    ]);
    return;
  }
  await db.setSysConfig(GATE_BROWSER_LAST_AT_KEY, String(startedAt));
  const errors = [...upstreamErrors];
  try {
    const response = await env.FULLTEXT_BROWSER.fetch("https://fulltext-browser/extract", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: GATE_LIST_URLS[0],
        maxChars: 25_000,
        timeoutMs: 30_000,
      }),
    });
    const result = await response.json<FulltextBrowserResult>();
    if (!response.ok || !result.ok || !result.contentMd) {
      errors.push(`Cloudflare Browser: ${result.error || result.status || response.status}`);
      await discoverGateViaSerper(task, env, errors);
      return;
    }
    const parsed = parseGateFeed(result.contentMd);
    const found = parsed.flatMap((post) => {
      const matchedKeywords = task.keywords
        .filter((keyword) => keywordMatchesText(keyword.keyword, post.body))
        .map((keyword) => keyword.keyword);
      if (matchedKeywords.length === 0) return [];
      const normalizedUrl = normalizeUrl(post.url);
      return [{
        post: {
          url: normalizedUrl,
          title: post.body.replace(/\s+/g, " ").slice(0, 80),
          fullContent: post.body,
          author: post.author,
          publishedAt: post.publishedAt,
          sourceName: "gate_square",
          sourcePlatform: "gate_square",
          fetchEngineHint: "gate_cloudflare_browser",
        } satisfies DiscoveredPost,
        normalizedUrl,
        matchedKeywords,
      }];
    });
    const selected = found.slice(0, SOURCE_LIMITS.gate_square);
    if (selected.length > 0) {
      await env.MONITOR_QUEUE.sendBatch(selected.map((value) => ({
        body: {
          kind: "candidate",
          cycleId: task.cycleId,
          profile: task.profile,
          deliveryId: `${task.taskId}:${sha256(value.normalizedUrl)}`,
          urlHash: sha256(value.normalizedUrl),
          normalizedUrl: value.normalizedUrl,
          post: value.post,
          matchedKeywords: value.matchedKeywords,
        },
      })));
    }
    await finishDiscovery(task, env, {
      discovered: found.length,
      enqueued: selected.length,
      failed: false,
      sourceName: "gate_square",
      diagnostic: {
        status: found.length > 0 ? "success" : "empty",
        provider: "browser",
        discovered: found.length,
        enqueued: selected.length,
        durationMs: Date.now() - startedAt,
        queriesAttempted: 1,
        queriesSucceeded: 1,
        errors: errors.slice(0, 4),
        updatedAt: Date.now(),
      },
    });
  } catch (error) {
    errors.push(`Cloudflare Browser: ${String(error).slice(0, 240)}`);
    await discoverGateViaSerper(task, env, errors);
  }
}

async function discover(task: DiscoveryTask, env: QueueEnv): Promise<void> {
  const startedAt = Date.now();
  if (task.sourceName === "wechat") {
    const errors: string[] = [];
    let found: DiscoveredPost[] = [];
    let collectorSucceeded = 0;
    if (env.WECHAT_COLLECTOR_TOKEN) {
      try {
        const response = await env.WECHAT_COLLECTOR.fetch("https://wechat-collector/collect", {
          headers: { authorization: `Bearer ${env.WECHAT_COLLECTOR_TOKEN}` },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 180)}`);
        found.push(...parseWeChatRss(await response.text()));
        collectorSucceeded = 1;
      } catch (error) {
        errors.push(`WeRSS: ${String(error).slice(0, 220)}`);
      }
    }
    const fallbackGrant = await budget.reserveQueuedBudget({ serper: WECHAT_SEARCH_QUERIES.length });
    const searchQueries = WECHAT_SEARCH_QUERIES.slice(0, fallbackGrant.serper);
    const searchResults = await Promise.allSettled(searchQueries.map((query) => searchWeb(
      `site:mp.weixin.qq.com/s ${query}`,
      { tbs: "qdr:w", num: 10, gl: "cn", hl: "zh-cn" },
    )));
    for (const [index, result] of searchResults.entries()) {
      if (result.status === "fulfilled") {
        found.push(...mapWeChatSearchItems(result.value, WECHAT_SEARCH_KEYWORDS));
      } else {
        errors.push(`Serper ${searchQueries[index]}: ${String(result.reason).slice(0, 180)}`);
      }
    }
    const searchSucceeded = searchResults.filter((result) => result.status === "fulfilled").length;
    let browserQueriesAttempted = 0;
    let browserQueriesSucceeded = 0;
    try {
      const response = await env.CHINESE_SOCIAL_BROWSER.fetch(
        "https://chinese-social-browser/wechat/search",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            queries: WECHAT_SEARCH_KEYWORDS,
            maxResults: positiveInt(env.CLOUDFLARE_WECHAT_MAX_ARTICLES, SOURCE_LIMITS.wechat),
          }),
        },
      );
      const result = await response.json<WeChatBrowserSearchResult>();
      browserQueriesAttempted = result.queriesAttempted || WECHAT_SEARCH_KEYWORDS.length;
      browserQueriesSucceeded = result.queriesSucceeded || 0;
      if (!response.ok) throw new Error(result.errors?.join("; ") || `HTTP ${response.status}`);
      found.push(...(result.posts || []));
      errors.push(...(result.errors || []));
    } catch (error) {
      errors.push(`Sogou Browser: ${String(error).slice(0, 220)}`);
    }
    let aidataQueriesAttempted = 0;
    let aidataQueriesSucceeded = 0;
    if (env.AIDATA_API_TOKEN) {
      const intervalMs = Math.min(24, Math.max(1,
        positiveInt(env.CLOUDFLARE_WECHAT_AIDATA_INTERVAL_HOURS, 6),
      )) * 3_600_000;
      const now = Date.now();
      const lastAt = Number(await db.getSysConfig(WECHAT_AIDATA_LAST_AT_KEY)) || 0;
      if (now - lastAt >= intervalMs) {
        aidataQueriesAttempted = WECHAT_SEARCH_KEYWORDS.length;
        const aidataResults = await Promise.allSettled(WECHAT_SEARCH_KEYWORDS.map(async (keyword) => {
          const url = new URL("https://aidata.vip/api/v1/data/weixin/mp/search/article");
          url.searchParams.set("keyword", keyword);
          url.searchParams.set("page", "1");
          url.searchParams.set("refresh", "false");
          const response = await fetch(url, {
            headers: {
              accept: "application/json",
              authorization: `Bearer ${env.AIDATA_API_TOKEN}`,
            },
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return mapAidataWeChatResponse(await response.json());
        }));
        for (const [index, result] of aidataResults.entries()) {
          if (result.status === "fulfilled") {
            aidataQueriesSucceeded += 1;
            found.push(...result.value);
          } else {
            errors.push(`AIDATA ${WECHAT_SEARCH_KEYWORDS[index]}: ${String(result.reason).slice(0, 180)}`);
          }
        }
        if (aidataQueriesSucceeded > 0) {
          await db.setSysConfig(WECHAT_AIDATA_LAST_AT_KEY, String(now));
        }
      }
    }
    const providers = [
      env.WECHAT_COLLECTOR_TOKEN && "werss",
      searchQueries.length > 0 && "serper",
      browserQueriesAttempted > 0 && "sogou_browser",
      aidataQueriesAttempted > 0 && "aidata",
    ].filter(Boolean).join("+") || "none";
    if (collectorSucceeded === 0 && browserQueriesSucceeded === 0 && searchSucceeded === 0 && aidataQueriesSucceeded === 0) {
      await finishDiscovery(task, env, {
        discovered: 0,
        enqueued: 0,
        failed: true,
        sourceName: "wechat",
        diagnostic: {
          status: "failed",
          provider: providers,
          discovered: 0,
          enqueued: 0,
          durationMs: Date.now() - startedAt,
          queriesAttempted: Number(Boolean(env.WECHAT_COLLECTOR_TOKEN)) + browserQueriesAttempted + searchQueries.length + aidataQueriesAttempted,
          queriesSucceeded: 0,
          errors,
          updatedAt: Date.now(),
        },
      });
      return;
    }
    const posts = new Map<string, {
      post: DiscoveredPost;
      normalizedUrl: string;
      matched: Set<string>;
    }>();
    for (const post of found) {
      if (
        !post.url ||
        isSearchIntermediaryUrl(post.url) ||
        monitorPublishedAtFreshness(post.publishedAt) !== "fresh"
      ) continue;
      const content = `${post.title} ${post.fullContent || post.contentSnippet || ""}`;
      const matched = [...task.keywords, ...WECHAT_SEARCH_KEYWORDS.map((keyword) => ({ keyword, priority: 10 }))]
        .filter((keyword, index, values) => values.findIndex((item) => item.keyword === keyword.keyword) === index)
        .filter((keyword) => keywordMatchesText(keyword.keyword, content))
        .map((keyword) => keyword.keyword);
      if (matched.length === 0) continue;
      const normalizedUrl = normalizeUrl(post.url);
      const urlHash = sha256(normalizedUrl);
      const current = posts.get(urlHash);
      if (current) matched.forEach((keyword) => current.matched.add(keyword));
      else posts.set(urlHash, { post, normalizedUrl, matched: new Set(matched) });
    }
    const limit = Math.min(
      50,
      positiveInt(env.CLOUDFLARE_WECHAT_MAX_ARTICLES, SOURCE_LIMITS.wechat),
    );
    const selected = Array.from(posts.entries())
      .sort(([, a], [, b]) => (b.post.publishedAt || 0) - (a.post.publishedAt || 0))
      .slice(0, limit);
    if (selected.length > 0) {
      await env.MONITOR_QUEUE.sendBatch(selected.map(([urlHash, value]) => ({
        body: {
          kind: "candidate",
          cycleId: task.cycleId,
          profile: task.profile,
          deliveryId: `${task.taskId}:${urlHash}`,
          urlHash,
          normalizedUrl: value.normalizedUrl,
          post: value.post,
          matchedKeywords: Array.from(value.matched),
        },
      })));
    }
    await finishDiscovery(task, env, {
      discovered: found.length,
      enqueued: selected.length,
      failed: false,
      sourceName: "wechat",
      diagnostic: {
        status: selected.length > 0 ? "success" : errors.length > 0 ? "partial" : "empty",
        provider: providers,
        discovered: found.length,
        enqueued: selected.length,
        durationMs: Date.now() - startedAt,
        queriesAttempted: Number(Boolean(env.WECHAT_COLLECTOR_TOKEN)) + browserQueriesAttempted + searchQueries.length + aidataQueriesAttempted,
        queriesSucceeded: collectorSucceeded + browserQueriesSucceeded + searchSucceeded + aidataQueriesSucceeded,
        ...(errors.length > 0 ? { errors } : {}),
        updatedAt: Date.now(),
      },
    });
    return;
  }
  if (task.sourceName === BINANCE_BROWSER_SOURCE) {
    await discoverBinance(task, env);
    return;
  }
  if (task.sourceName === "gate_square" && task.fallbackOnly) {
    await discoverGateViaCloudflareBrowser(task, env, [
      "Firecrawl disabled after HTTP 402",
    ]);
    return;
  }
  const source = enabledSources().find((candidate) => candidate.name === task.sourceName);
  if (!source) throw new Error(`unknown monitor source ${task.sourceName}`);
  const posts = new Map<string, {
    post: DiscoveredPost;
    normalizedUrl: string;
    matched: Set<string>;
  }>();
  const chineseSocial = CHINESE_SOCIAL_SOURCE_NAMES.includes(task.sourceName);
  let browserMs = 0;
  let browserSuccesses = 0;
  let browserFallbacks = 0;
  let queriesAttempted = 0;
  let queriesSucceeded = 0;
  const browserErrors: string[] = [];
  const fallbackReasons = new Set<string>();
  const browserPosts = new Map<string, DiscoveredPost[]>();
  if (chineseSocial && task.browserPreferred) {
    const platform = task.sourceName.replace(/_serper$/, "");
    try {
      const response = await env.CHINESE_SOCIAL_BROWSER.fetch(
        "https://chinese-social-browser/search-batch",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            platform,
            keywords: task.keywords.map(keyword => keyword.keyword),
            maxResults: SOURCE_LIMITS[task.sourceName] || 3,
          }),
        },
      );
      const result = await response.json<ChineseSocialBrowserBatchResult>();
      browserMs = Math.max(0, Number(result.browserMs) || 0);
      queriesAttempted += (result.results || []).length;
      for (const item of result.results || []) {
        if (!item.error) queriesSucceeded++;
        const datedPosts = item.posts.filter(post => post.publishedAt != null);
        if (datedPosts.length > 0) {
          browserPosts.set(item.keyword, datedPosts);
          browserSuccesses++;
        } else {
          browserFallbacks++;
          if (item.error) browserErrors.push(`${platform}/${item.keyword}: ${item.error}`);
        }
      }
      if (!response.ok || !result.ok) {
        browserErrors.push(`${platform}: ${result.error || result.status || `HTTP ${response.status}`}`);
      }
      if (result.truncatedKeywords?.length) {
        browserFallbacks += result.truncatedKeywords.length;
        browserErrors.push(`${platform}: 浏览器容量不足，${result.truncatedKeywords.join("、")} 转 Serper 兜底`);
      }
    } catch (error) {
      queriesAttempted += Math.min(5, task.keywords.length);
      browserFallbacks = task.keywords.length;
      browserErrors.push(`${platform}: ${String(error).slice(0, 180)}`);
    }
  }
  for (const [keywordIndex, keyword] of task.keywords.entries()) {
    const zh = hasCJK(keyword.keyword);
    let found: DiscoveredPost[] | null = browserPosts.get(keyword.keyword) || null;
    let serperFallbackAvailable =
      !chineseSocial || keywordIndex < (task.serperFallbacksReserved || 0);
    if (chineseSocial && !found && task.browserPreferred && !serperFallbackAvailable) {
      const fallbackGrant = await budget.reserveQueuedBudget({ serper: 1 });
      serperFallbackAvailable = fallbackGrant.serper > 0;
    }
    if (!found && serperFallbackAvailable) {
      queriesAttempted++;
      try {
        found = await source.search(keyword.keyword, {
          tbs: keyword.priority >= 8 ? "qdr:d" : "qdr:w",
          num: 10,
          gl: zh ? "cn" : "us",
          hl: zh ? "zh-cn" : "en",
          shard: task.shard,
          budgetReserved: task.budgetReserved,
          onFallback: reason => fallbackReasons.add(reason),
        });
        queriesSucceeded++;
      } catch (error) {
        browserErrors.push(`${task.sourceName}/${keyword.keyword}: ${String(error).slice(0, 180)}`);
      }
    }
    if (!found) {
      found = [];
      if (chineseSocial) {
        browserErrors.push(
          `${task.sourceName.replace(/_serper$/, "")}: Serper budget unavailable`,
        );
      }
    }
    for (const post of found) {
      if (!post.url || isSearchIntermediaryUrl(post.url)) continue;
      const content = `${post.title || ""} ${post.fullContent || post.contentSnippet || ""}`;
      if (!(chineseSocial
        ? chineseSocialKeywordMatchesText(keyword.keyword, content)
        : discoveryMatches(post, keyword.keyword, content))) continue;
      const normalizedUrl = normalizeUrl(post.url);
      const urlHash = sha256(normalizedUrl);
      const current = posts.get(urlHash);
      if (current) current.matched.add(keyword.keyword);
      else posts.set(urlHash, {
        post,
        normalizedUrl,
        matched: new Set([keyword.keyword]),
      });
    }
  }
  const xErrors = task.sourceName === "x" ? getXErrors() : [];
  const discovered = posts.size;
  if (task.sourceName === "x" && posts.size > 0) {
    // Popular posts come back every cycle: update their engagement instead of spending queue slots on them.
    for (const row of await db.listMonitorArticleSpread(Array.from(posts.keys()))) {
      const known = posts.get(row.urlHash);
      if (!known) continue;
      await refreshArticleMetrics(row, known.post.metrics, {
        deliveryEnabledOverride: getCloudflareFeatureFlags(env).realtimeAlerts,
      });
      posts.delete(row.urlHash);
    }
  }
  browserErrors.push(...xErrors);
  if (task.sourceName === "gate_square" && posts.size === 0) {
    const gateDiagnostic = getGateRenderDiagnostic(task.shard);
    if (gateDiagnostic.errors.length > 0) {
      await discoverGateViaSerper(task, env, gateDiagnostic.errors);
      return;
    }
  }
  const selected = limitDiscovered(Array.from(posts.entries())
    .sort(([, a], [, b]) => {
      const freshnessRank = (post: DiscoveredPost) => {
        const freshness = monitorPublishedAtFreshness(post.publishedAt);
        return freshness === "fresh" ? 0 : freshness === "missing" ? 1 : 2;
      };
      return (
        freshnessRank(a.post) - freshnessRank(b.post) ||
        (a.post.rank ?? 0) - (b.post.rank ?? 0) ||
        (b.post.publishedAt || 0) - (a.post.publishedAt || 0)
      );
    }), SOURCE_LIMITS[task.sourceName] || 3);
  if (selected.length > 0) {
    await env.MONITOR_QUEUE.sendBatch(selected.map(([urlHash, value]) => ({
      body: {
        kind: "candidate",
        cycleId: task.cycleId,
        profile: task.profile,
        deliveryId: `${task.taskId}:${urlHash}`,
        urlHash,
        normalizedUrl: value.normalizedUrl,
        post: value.post,
        matchedKeywords: Array.from(value.matched),
      },
    })));
  }
  await finishDiscovery(task, env, {
    discovered,
    enqueued: selected.length,
    failed: (queriesAttempted > 0 && queriesSucceeded === 0) || xErrors.length > 0,
    sourceName: task.sourceName.replace(/_serper$/, ""),
    diagnostic: {
      status: queriesAttempted > 0 && queriesSucceeded === 0
        ? "failed"
        : browserErrors.length > 0
          ? "partial"
          : discovered > 0 ? "success" : "empty",
      provider: chineseSocial && browserSuccesses > 0
        ? "browser"
        : fallbackReasons.size > 0 ? "publisher"
        : task.sourceName.endsWith("_serper") ? "serper" : undefined,
      discovered,
      enqueued: selected.length,
      durationMs: Date.now() - startedAt,
      browserMs,
      fallbacks: browserFallbacks,
      queriesAttempted,
      queriesSucceeded,
      ...(browserErrors.length > 0 || fallbackReasons.size > 0
        ? {
            errors: [
              ...(fallbackReasons.size > 0
                ? [`Serper 不可用，已改用媒体站搜索（${Array.from(fallbackReasons)[0]}）`]
                : []),
              ...browserErrors,
            ].slice(0, 4),
          }
        : {}),
      updatedAt: Date.now(),
    },
  });
}

function toFetchMethod(engine: string): "snippet_only" | "self" | "firecrawl" | null {
  if (engine === "snippet") return "snippet_only";
  return engine === "self" || engine === "firecrawl" ? engine : null;
}

async function completeCandidate(
  env: QueueEnv,
  task: CandidateTask,
  patch: Record<string, unknown>,
): Promise<void> {
  const state = await coordinatorPost<CoordinatorStats>(
    env,
    task.profile,
    "/complete",
    { cycleId: task.cycleId, urlHash: task.urlHash, ...patch },
  );
  if (state.status === "success" || state.status === "partial_failure") {
    await syncLegacyStatus(env, state);
  }
}

async function settleCandidate(
  env: QueueEnv,
  task: CandidateTask,
  rejectionReason: string,
  patch: Record<string, unknown> = {},
): Promise<void> {
  const state = await coordinatorPost<CoordinatorStats>(
    env,
    task.profile,
    "/settle",
    {
      cycleId: task.cycleId,
      deliveryId: task.deliveryId,
      rejectionReason,
      sourcePlatform: task.post.sourcePlatform,
      ...patch,
    },
  );
  if (state.status === "success" || state.status === "partial_failure") {
    await syncLegacyStatus(env, state);
  }
}

async function candidate(task: CandidateTask, env: QueueEnv): Promise<void> {
  if (await db.getMonitorArticleByUrlHash(task.urlHash)) {
    await settleCandidate(env, task, "duplicate_url", {
      dedupExisting: true,
    });
    return;
  }

  const post = task.post;
  const searchDerived =
    post.sourceName === "serper" ||
    post.sourceName.endsWith("_serper") ||
    post.sourceName.endsWith("_browser");
  const discoveryDateTrusted = isTrustedDiscoveryPublishedAt(
    post.sourceName,
    post.fetchEngineHint,
    post.publishedAt,
  );
  let sourceDate: SourceDateVerification | null = null;
  let effectivePublishedAt = post.publishedAt ?? null;
  if (searchDerived && !discoveryDateTrusted) {
    sourceDate = await verifySourcePublishedAt(post.url);
    if (sourceDate.status !== "verified" || sourceDate.publishedAt == null) {
      console.log(JSON.stringify({
        event: "monitor_candidate.source_date_rejected",
        sourcePlatform: post.sourcePlatform,
        sourceName: post.sourceName,
        urlHash: task.urlHash,
        status: sourceDate.status,
        error: sourceDate.error || "",
      }));
      await settleCandidate(env, task, `source_date_${sourceDate.status}`);
      return;
    }
    effectivePublishedAt = sourceDate.publishedAt;
  }
  const freshness = sourceDate
    ? sourceDateFreshness(sourceDate)
    : monitorPublishedAtFreshness(effectivePublishedAt);
  if (freshness !== "fresh") {
    console.log(JSON.stringify({
      event: "monitor_candidate.freshness_rejected",
      sourcePlatform: post.sourcePlatform,
      sourceName: post.sourceName,
      urlHash: task.urlHash,
      freshness,
      discoveredPublishedAt: post.publishedAt ?? null,
      sourcePublishedAt: effectivePublishedAt,
      sourceDateEvidence: sourceDate?.evidence || "",
    }));
    await settleCandidate(env, task, `freshness_${freshness}`);
    return;
  }
  if (!post.firstParty && !detectContentLang(`${post.title || ""} ${post.fullContent || post.contentSnippet || ""}`).allowed) {
    await settleCandidate(env, task, "language");
    return;
  }

  let contentMd = (post.fullContent || post.contentSnippet || "").slice(0, 20_000);
  const title = (post.title || contentMd.slice(0, 80)).slice(0, 512);
  const rejection = contentRejection(post, task.matchedKeywords, title, contentMd);
  if (rejection) {
    await settleCandidate(env, task, rejection);
    return;
  }
  const rawContentHash = contentMd ? sha256(contentMd) : "";
  let contentHash = contentMd ? monitorContentHash(contentMd) : "";
  let simHash = contentMd ? simHashHex(contentMd) : null;
  const knownCopy = contentMd
    ? await db.getRecentMonitorArticleDuplicate({ contentHashes: [rawContentHash, contentHash], title, simHash })
    : undefined;
  if (knownCopy) {
    // Count the copy as spread of the stored article (may escalate its open alert) instead of dropping it.
    await foldCopyIntoArticle(knownCopy.id, post, {
      deliveryEnabledOverride: getCloudflareFeatureFlags(env).realtimeAlerts,
    });
    await settleCandidate(env, task, "duplicate_content", {
      dedupExisting: true,
    });
    return;
  }

  // Only verified, fresh, non-duplicate candidates consume the per-cycle AI
  // capacity. Previously the first queued items took all slots before these
  // checks, so stale results could starve later fresh sources.
  const claim = await coordinatorPost<{
    accepted: boolean;
    inFlight?: boolean;
    capped?: boolean;
    duplicate?: boolean;
  }>(
    env,
    task.profile,
    "/claim",
    {
      cycleId: task.cycleId,
      urlHash: task.urlHash,
      deliveryId: task.deliveryId,
    },
  );
  if (claim.inFlight) return;
  if (!claim.accepted) {
    await settleCandidate(
      env,
      task,
      claim.capped ? "capacity" : claim.duplicate ? "duplicate_candidate" : "not_accepted",
    );
    return;
  }
  const fetched = post.fullContent ? null : await fetchArticle(post.url, post.contentSnippet || "", post.sourcePlatform);
  const fetchEngine = fetched?.engine || post.fetchEngineHint || "source_api";
  const fetchStatus = fetched?.status || "full";
  const fetchCostUsd = fetched?.costUsd ?? post.fetchCostUsdHint ?? 0;
  if (fetched) {
    contentMd = (fetched.contentMd || "").slice(0, 20_000);
    contentHash = contentMd ? monitorContentHash(contentMd) : "";
    simHash = contentMd ? simHashHex(contentMd) : null;
    const relevant = detectContentLang(`${title} ${contentMd}`).allowed &&
      monitorArticleMatchesKeywords(task.matchedKeywords, title, contentMd);
    const duplicate = contentMd ? await db.getRecentMonitorArticleDuplicate({
      contentHashes: [sha256(contentMd), contentHash], title, simHash,
    }) : undefined;
    if (relevant && duplicate) {
      await foldCopyIntoArticle(duplicate.id, post, {
        deliveryEnabledOverride: getCloudflareFeatureFlags(env).realtimeAlerts,
      });
    }
    if (!relevant || duplicate) {
      await completeCandidate(env, task, { inserted: false, dedupConflict: Boolean(duplicate), sourcePlatform: post.sourcePlatform });
      return;
    }
  }
  const fetchAttempt = {
    engine: fetchEngine,
    outcome: fetchStatus === "full" ? "success" as const : "fallback" as const,
    reason: fetchStatus === "full" ? "success" as const : "snippet_fallback" as const,
    durationMs: 0,
    contentChars: contentMd.length,
    costUsd: fetchCostUsd,
  };
  if (!fetched) recordFetchAttempt(post.url, fetchAttempt, post.sourcePlatform);
  let analysis: Awaited<ReturnType<typeof analyzeArticle>> | null = null;
  let analysisFailed = false;
  if (contentMd) {
    try {
      analysis = firstPartyAnalysis(post, await analyzeArticle({
        url: post.url,
        title,
        contentMd,
        snippet: post.contentSnippet || "",
        fetchStatus,
        sourcePlatform: post.sourcePlatform,
        spread: postSpread(post.metrics),
      }));
    } catch (error) {
      analysisFailed = true;
      console.error(`[Monitor Queue] analyze ${post.url}: ${String(error).slice(0, 300)}`);
    }
  }

  const domain = domainOf(post.url);
  let inserted = false;
  let dedupConflict = false;
  try {
    if (shouldStoreMonitorAnalysis(analysis)) {
      inserted = Boolean(await db.createMonitorArticle({
        url: task.normalizedUrl.slice(0, 768),
        urlHash: task.urlHash,
        domain: domain ? domain.slice(0, 128) : null,
        title: title || null,
        contentMd: contentMd || null,
        contentHash: contentHash || null,
        simHash,
        ...metricsColumns(post.metrics, post.author),
        publishedAt: effectivePublishedAt,
        firstSeenAt: Date.now(),
        fetchEngine,
        fetchMethod: toFetchMethod(fetchEngine),
        fetchStatus,
        fetchCostUsd: String(fetchCostUsd),
        sourcePlatform: post.sourcePlatform,
        matchedKeywords: task.matchedKeywords,
        sentimentScore: analysis?.sentimentScore ?? null,
        relevance: analysis?.relevance ?? null,
        relevanceReason: analysis?.relevanceReason ?? null,
        threatLevel: analysis?.threatLevel ?? null,
        analysisSummary: analysis?.summary ?? null,
        analyzedAt: analysis ? Date.now() : null,
        promptTokens: analysis?.promptTokens ?? null,
        completionTokens: analysis?.completionTokens ?? null,
        costUsd: analysis?.costUsd != null ? String(analysis.costUsd) : null,
      }));
      if (!inserted) dedupConflict = true;
    }
  } catch (error) {
    // A concurrent shard can win the unique URL race. Treat that as a clean
    // dedup outcome; unexpected database failures still retry the queue message.
    if (!/duplicate|unique/i.test(String(error))) throw error;
    dedupConflict = true;
  }

  let realtimeAlertCreated = false;
  if (
    inserted &&
    analysis &&
    getCloudflareFeatureFlags(env).realtimeAlerts &&
    await alertThresholdMet(analysis.threatLevel)
  ) {
    try {
      const alert = await dispatchHighThreatAlert({
        url: post.url,
        urlHash: task.urlHash,
        title,
        domain: domain || null,
        sentimentScore: analysis.sentimentScore,
        summary: analysis.summary,
        threatLevel: analysis.threatLevel,
        threatRaised: analysis.threatRaised,
        spread: postSpread(post.metrics),
      }, {
        deliveryEnabledOverride: true,
      });
      realtimeAlertCreated = alert.created;
    } catch (error) {
      console.error(JSON.stringify({
        event: "cloudflare_realtime_alert.failed",
        urlHash: task.urlHash,
        error: String(error).slice(0, 300),
      }));
    }
  }

  const briefingItem =
    inserted && (analysis?.relevance === "high" || analysis?.relevance === "medium")
      ? {
          title,
          url: post.url,
          sourcePlatform: post.sourcePlatform,
          domain: domain || null,
          relevance: analysis.relevance,
          sentimentScore: analysis.sentimentScore,
          threatLevel: analysis.threatLevel,
        }
      : undefined;
  await completeCandidate(env, task, {
    inserted,
    dedupConflict,
    realtimeAlertCreated,
    analyzed: Boolean(analysis),
    analysisFailed,
    analysisNeurons: analysis?.neurons || 0,
    analysisCostUsd: analysis?.costUsd || 0,
    analysisProvider: analysis?.provider || "",
    fallbackReason: analysis?.fallbackReason || "",
    sourcePlatform: post.sourcePlatform,
    fetchAttempt: {
      ...fetchAttempt,
      domain: domain || "unknown",
    },
    briefingItem,
  });
  if (
    fetchStatus !== "full" &&
    contentMd &&
    getCloudflareFeatureFlags(env).browserFullTextShadow
  ) {
    try {
      await env.BROWSER_SHADOW_QUEUE.send({
        kind: "browser_shadow",
        urlHash: task.urlHash,
        url: post.url,
        sourcePlatform: post.sourcePlatform,
        originalChars: contentMd.length,
      } satisfies BrowserShadowTask);
    } catch (error) {
      // Shadow work must never turn a completed production candidate into a
      // failed queue delivery.
      console.error(JSON.stringify({
        event: "browser_fulltext_shadow.enqueue_failed",
        urlHash: task.urlHash,
        error: String(error).slice(0, 300),
      }));
    }
  }
}

const FRESHNESS_AUDIT_BATCH_SIZE = 20;
const FRESHNESS_AUDIT_MAX_RECORDS = 1500;

async function freshnessAudit(task: FreshnessAuditTask, env: QueueEnv): Promise<void> {
  const startedAt = task.scheduledTime;
  const totals = {
    checked: task.checked || 0,
    deleted: task.deleted || 0,
    corrected: task.corrected || 0,
    unverifiable: task.unverifiable || 0,
    failed: task.failed || 0,
  };
  if (!task.cursor) {
    await Promise.all([
      db.setSysConfig(FRESHNESS_AUDIT_STATUS_KEYS.status, "running"),
      db.setSysConfig(FRESHNESS_AUDIT_STATUS_KEYS.startedAt, String(startedAt)),
      db.setSysConfig(FRESHNESS_AUDIT_STATUS_KEYS.error, ""),
    ]);
  }

  try {
    const rows = await db.listMonitorWebArticlesForFreshnessAudit({
      afterId: task.cursor || 0,
      firstSeenAfter: startedAt - 30 * 86_400_000,
      limit: FRESHNESS_AUDIT_BATCH_SIZE,
    });
    const results = await Promise.all(rows.map(async (row) => ({
      row,
      verification: await verifySourcePublishedAt(row.url),
    })));
    let cursor = task.cursor || 0;
    for (const { row, verification } of results) {
      cursor = Math.max(cursor, row.id);
      totals.checked++;
      if (verification.status === "failed") totals.failed++;
      if (verification.status === "unverifiable") totals.unverifiable++;

      // The same strict rule now used for new Serper candidates is applied to
      // the retained 100-day web dataset: no source-date evidence means the
      // record cannot be presented as current news.
      const freshness = sourceDateFreshness(verification, startedAt);
      if (verification.status !== "verified" || freshness !== "fresh") {
        if (await db.deleteMonitorArticleForFreshnessAudit(row.id)) totals.deleted++;
        continue;
      }
      if (
        verification.publishedAt != null &&
        Math.abs(verification.publishedAt - Number(row.publishedAt || 0)) > 60_000
      ) {
        await db.updateMonitorArticle(row.id, {
          publishedAt: verification.publishedAt,
        });
        totals.corrected++;
      }
    }

    const summary = {
      auditId: task.auditId,
      cursor,
      ...totals,
      finished: rows.length < FRESHNESS_AUDIT_BATCH_SIZE ||
        totals.checked >= FRESHNESS_AUDIT_MAX_RECORDS,
    };
    await db.setSysConfig(
      FRESHNESS_AUDIT_STATUS_KEYS.summary,
      boundedJson(summary),
    );
    if (!summary.finished) {
      await env.MONITOR_QUEUE.send({
        ...task,
        cursor,
        ...totals,
      }, { delaySeconds: 1 });
      return;
    }
    await Promise.all([
      db.setSysConfig(FRESHNESS_AUDIT_STATUS_KEYS.status, "success"),
      db.setSysConfig(FRESHNESS_AUDIT_STATUS_KEYS.finishedAt, String(Date.now())),
    ]);
    console.log(JSON.stringify({
      event: "monitor_freshness_audit.complete",
      ...summary,
    }));
  } catch (error) {
    await Promise.all([
      db.setSysConfig(FRESHNESS_AUDIT_STATUS_KEYS.status, "failed"),
      db.setSysConfig(FRESHNESS_AUDIT_STATUS_KEYS.finishedAt, String(Date.now())),
      db.setSysConfig(
        FRESHNESS_AUDIT_STATUS_KEYS.error,
        String(error).slice(0, 1000),
      ),
    ]);
    throw error;
  }
}

function browserShadowGain(originalChars: number, browserChars: number): {
  gainRatio: number;
  usable: boolean;
} {
  const gainRatio = originalChars > 0
    ? Math.round((browserChars / originalChars) * 100) / 100
    : browserChars > 0 ? 1 : 0;
  return {
    gainRatio,
    usable: browserChars >= 500 && browserChars >= Math.max(500, originalChars * 1.25),
  };
}

class BrowserShadowCooldownError extends Error {
  constructor(readonly delaySeconds: number) {
    super(`browser shadow cooldown (${delaySeconds}s)`);
    this.name = "BrowserShadowCooldownError";
  }
}

async function browserShadow(task: BrowserShadowTask, env: QueueEnv): Promise<void> {
  if (!getCloudflareFeatureFlags(env).browserFullTextShadow) return;
  const budgetStub = browserShadowBudget(env);
  const reservationResponse = await budgetStub.fetch("https://browser-shadow-budget/reserve", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestKey: task.urlHash,
      maxPages: positiveInt(env.CLOUDFLARE_BROWSER_FULLTEXT_MAX_PAGES_PER_DAY, 4),
      maxBrowserMs: positiveInt(env.CLOUDFLARE_BROWSER_FULLTEXT_MAX_MS_PER_DAY, 480_000),
      cooldownSeconds: positiveInt(env.CLOUDFLARE_BROWSER_FULLTEXT_COOLDOWN_SECONDS, 75),
    }),
  });
  const reservation = await reservationResponse.json<{
    accepted: boolean;
    token?: string;
    reason?: string;
    retryAfterSeconds?: number;
  }>();
  if (!reservation.accepted || !reservation.token) {
    if (reservation.reason === "cooldown") {
      throw new BrowserShadowCooldownError(
        Math.max(1, Math.min(300, Number(reservation.retryAfterSeconds) || 75)),
      );
    }
    console.log(JSON.stringify({
      event: "browser_fulltext_shadow.skipped",
      urlHash: task.urlHash,
      reason: reservation.reason || "budget_rejected",
    }));
    return;
  }

  const startedAt = Date.now();
  let result: FulltextBrowserResult;
  try {
    const response = await env.FULLTEXT_BROWSER.fetch("https://fulltext-browser/extract", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: task.url,
        maxChars: 20_000,
        timeoutMs: positiveInt(env.CLOUDFLARE_BROWSER_FULLTEXT_TIMEOUT_MS, 22_000),
      }),
    });
    result = await response.json<FulltextBrowserResult>();
    if (!response.ok && !result.error) result.error = `fulltext browser HTTP ${response.status}`;
  } catch (error) {
    result = {
      ok: false,
      status: "failed",
      url: task.url,
      contentChars: 0,
      browserMs: 0,
      durationMs: Date.now() - startedAt,
      error: String(error).slice(0, 300),
    };
  }
  const browserChars = Math.max(0, Number(result.contentChars) || 0);
  const gain = browserShadowGain(task.originalChars, browserChars);
  const summary: BrowserShadowResultSummary = {
    token: reservation.token,
    urlHash: task.urlHash,
    domain: domainOf(task.url) || "unknown",
    sourcePlatform: task.sourcePlatform,
    status: result.status,
    originalChars: task.originalChars,
    browserChars,
    browserMs: Math.max(0, Number(result.browserMs) || 0),
    durationMs: Math.max(0, Number(result.durationMs) || Date.now() - startedAt),
    ...gain,
    httpStatus: result.httpStatus,
    error: result.error,
    finishedAt: Date.now(),
  };
  await budgetStub.fetch("https://browser-shadow-budget/record", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(summary),
  });
  await recordAcceptance(env, "/record-browser", {
    urlHash: summary.urlHash,
    domain: summary.domain,
    sourcePlatform: summary.sourcePlatform,
    status: summary.status,
    originalChars: summary.originalChars,
    browserChars: summary.browserChars,
    browserMs: summary.browserMs,
    durationMs: summary.durationMs,
    gainRatio: summary.gainRatio,
    usable: summary.usable,
    httpStatus: summary.httpStatus,
    error: summary.error,
    finishedAt: summary.finishedAt,
  } satisfies BrowserAcceptanceRecord);
  console.log(JSON.stringify({
    event: "browser_fulltext_shadow.result",
    ...summary,
  }));
}

async function postCycle(task: PostCycleTask, env: QueueEnv): Promise<void> {
  const flags = getCloudflareFeatureFlags(env);
  const record: NotificationAcceptanceRecord = {
    cycleId: task.cycleId,
    profile: task.profile,
    briefingAttempted: false,
    briefingSent: false,
    failureNotificationAttempted: false,
    failureNotificationSent: false,
    finishedAt: Date.now(),
  };
  const errors: string[] = [];
  if (flags.briefing) {
    record.briefingAttempted = true;
    try {
      const result = await sendBriefing(task.briefingItems, {
        keywords: task.keywords,
        sourceCount: task.sourceCount,
        newArticles: task.inserted,
      }, {
        deliveryEnabledOverride: true,
        modeOverride:
          env.CLOUDFLARE_BRIEFING_MODE === "every"
            ? "every"
            : "negative_only",
        dedupKey: `cloudflare_briefing:${task.cycleId}`,
      });
      record.briefingSent = result.sent;
      record.briefingReason = result.reason;
    } catch (error) {
      errors.push(`briefing: ${String(error).slice(0, 200)}`);
    }
  }
  if (flags.failureNotifications && task.failureReason) {
    record.failureNotificationAttempted = true;
    try {
      const title = `Cloudflare 舆情批次异常 · ${task.profile}`;
      const content = `批次 ${task.cycleId} 严重异常：${task.failureReason}。请检查 Worker 状态与日志。`
        + (task.xErrors?.length ? `\nX 采集异常：${task.xErrors[0]}` : "");
      const [telegram, email] = await Promise.all([
        dispatchNotification({
          messageType: "alert",
          title,
          content,
          severity: "high",
          dedupKey: `cloudflare_cycle_failure:${task.cycleId}`,
        }),
        sendEmailAlert(
          title,
          `<p>${content.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</p><p>该通知来自 Cloudflare 独立运行版本。</p>`,
        ),
      ]);
      record.failureNotificationSent = telegram.sent > 0 || email.sent;
    } catch (error) {
      errors.push(`failure notification: ${String(error).slice(0, 200)}`);
    }
  }
  record.finishedAt = Date.now();
  if (errors.length > 0) record.error = errors.join("; ").slice(0, 300);
  await recordAcceptance(env, "/record-notification", record);
  if (flags.realtimeAlerts) {
    try {
      const retried = await retryFailedAnalyses({ deliveryEnabledOverride: true });
      if (retried.attempted > 0) console.log(JSON.stringify({ event: "cloudflare_analysis_retry.result", cycleId: task.cycleId, ...retried }));
    } catch (error) {
      console.error(`[Monitor Queue] analysis retry: ${String(error).slice(0, 300)}`);
    }
  }
  console.log(JSON.stringify({
    event: "cloudflare_post_cycle.result",
    ...record,
  }));
}

async function maintenance(task: MaintenanceTask): Promise<void> {
  if (task.task === "cleanup") {
    const startedAt = Date.now();
    await Promise.all([
      db.setSysConfig(CLEANUP_STATUS_KEYS.status, "running"),
      db.setSysConfig(CLEANUP_STATUS_KEYS.startedAt, String(startedAt)),
      db.setSysConfig(CLEANUP_STATUS_KEYS.error, ""),
    ]);
    try {
      const result = await cleanupOldArticles();
      await Promise.all([
        db.setSysConfig(CLEANUP_STATUS_KEYS.status, "success"),
        db.setSysConfig(CLEANUP_STATUS_KEYS.finishedAt, String(Date.now())),
        db.setSysConfig(CLEANUP_STATUS_KEYS.summary, JSON.stringify(result)),
      ]);
    } catch (error) {
      await Promise.all([
        db.setSysConfig(CLEANUP_STATUS_KEYS.status, "failed"),
        db.setSysConfig(CLEANUP_STATUS_KEYS.finishedAt, String(Date.now())),
        db.setSysConfig(CLEANUP_STATUS_KEYS.error, String(error).slice(0, 1000)),
      ]);
      throw error;
    }
    return;
  }
  if (task.task === "weekly_report") {
    const lastWeek = weeklyPeriodOf(weeklyPeriodOf(task.scheduledTime).startMs - 1);
    await generateMonitorReport("weekly", lastWeek.reportPeriod);
    return;
  }
  const lastMonth = monthlyPeriodOf(monthlyPeriodOf(task.scheduledTime).startMs - 1);
  await generateMonitorReport("monthly", lastMonth.reportPeriod);
}

async function processTask(task: QueueTask, env: QueueEnv): Promise<void> {
  if (task.kind === "bootstrap") return bootstrap(task, env);
  if (task.kind === "discovery") return discover(task, env);
  if (task.kind === "candidate") return candidate(task, env);
  if (task.kind === "freshness_audit") return freshnessAudit(task, env);
  if (task.kind === "binance_probe") return binanceProbe(task, env);
  if (task.kind === "geo_daily_shard" || task.kind === "geo_weekly_shard") {
    return runObservedGeoShard(env, task);
  }
  if (task.kind === "openrouter_preflight") return runOpenRouterPreflight(task, env);
  if (task.kind === "browser_shadow") return browserShadow(task, env);
  if (task.kind === "post_cycle") return postCycle(task, env);
  if (task.kind === "alert_email") {
    const result = await sendEmailAlert(task.subject, task.html, task.text, { relay: false });
    // Thrown so the queue retries; the Resend idempotency key keeps a retry from arriving twice.
    if (!result.sent) throw new Error(`alert email not sent: ${result.error || "unknown"}`);
    return;
  }
  if (task.kind === "brief_request") {
    const brief = await runRequestedBrief();
    if (brief) console.log(JSON.stringify({ event: "daily_brief.requested", id: brief.id, emailed: brief.emailed, emailError: brief.emailError }));
    return;
  }
  if (task.kind === "brief_catchup") {
    const result = await catchUpBrief(task.brief);
    console.log(JSON.stringify({ event: "daily_brief.catchup", brief: task.brief, ...result }));
    return;
  }
  if (task.kind === "brief_send") {
    const result = await deliverScheduledBrief(task.brief);
    console.log(JSON.stringify({ event: "daily_brief.sent", ...result }));
    return;
  }
  if (task.kind === "daily_brief") {
    if (!(await getBriefSettings()).enabled) return;
    // Prepare only; brief_send delivers it at :30.
    const brief = await generateBrief({ kind: task.brief, push: false, email: false });
    console.log(JSON.stringify({ event: "daily_brief", id: brief.id, events: brief.events.length, usage: brief.usage }));
    return;
  }
  if (task.kind === "industry_triage") {
    const summary = await triageIndustry();
    let macroAlerts = 0;
    if ((await getIndustrySettings()).alertsEnabled) macroAlerts = await checkMacroAlerts();
    // 行业快讯 → Telegram: the items this triage just kept.
    const tgFeed = await pushIndustryFeed().catch(error => ({ error: String((error as Error).message).slice(0, 200) }));
    console.log(JSON.stringify({ event: "industry.triage", ...summary, macroAlerts, tgFeed }));
    return;
  }
  if (task.kind === "special_collect") {
    const result = await runScheduledSpecialRound();
    console.log(JSON.stringify({ event: "special.collect", ...result }));
    return;
  }
  if (task.kind === "industry_weekly") {
    // The period that just closed: last Friday–Thursday week, or last calendar month.
    const period = task.report === "monthly"
      ? monthlyPeriodOf(monthlyPeriodOf(task.scheduledTime).startMs - 1)
      : weeklyPeriodOf(weeklyPeriodOf(task.scheduledTime).startMs - 1);
    const report = await generateIndustryReport(period);
    console.log(JSON.stringify({ event: "industry.report", id: report.id, period: report.reportPeriod, events: report.events.length }));
    return;
  }
  if (task.kind === "market_prices") {
    // Prices arrive from the Mac collector (exchanges refuse Cloudflare IPs); here we only alert.
    const summary = await checkMarketAlerts();
    console.log(JSON.stringify({ event: "market_alerts", ...summary }));
    return;
  }
  return maintenance(task);
}

export async function processMonitorQueue(
  batch: MessageBatch<QueueTask>,
  env: QueueEnv,
): Promise<void> {
  if (!env.HYPERDRIVE) throw new Error("HYPERDRIVE binding is required for queued monitor work");
  for (const message of batch.messages) {
    const task = message.body;
    try {
      if (task.kind === "browser_shadow") {
        await processTask(task, env);
      } else {
        await withCloudflareEnv(env, () =>
          withHyperdriveDatabase(env.HYPERDRIVE!, () => processTask(task, env)),
        );
      }
      message.ack();
    } catch (error) {
      const errorText = String(error);
      console.error(`[Monitor Queue] ${task.kind}: ${errorText.slice(0, 500)}`);
      if (errorText.includes("HTTP 409") && (errorText.includes('"stale":true') || errorText.includes('"running":true'))) {
        message.ack();
        continue;
      }
      if (task.kind === "browser_shadow" && error instanceof BrowserShadowCooldownError) {
        message.retry({ delaySeconds: error.delaySeconds });
        continue;
      }
      const finalAttempt = (message.attempts || 1) >= 4;
      if (!finalAttempt) {
        message.retry({ delaySeconds: 30 });
        continue;
      }
      try {
        if (task.kind === "discovery") {
          const state = await withCloudflareEnv(env, () =>
            withHyperdriveDatabase(env.HYPERDRIVE!, () =>
              coordinatorPost<CoordinatorStats>(
                env,
                task.profile,
                "/discovery-done",
                {
                  cycleId: task.cycleId,
                  taskId: task.taskId,
                  discovered: 0,
                  enqueued: 0,
                  failed: true,
                  sourceName: task.sourceName.replace(/_serper$/, ""),
                  diagnostic: {
                    status: "failed",
                    discovered: 0,
                    enqueued: 0,
                    queriesAttempted: task.keywords.length,
                    queriesSucceeded: 0,
                    errors: [errorText.slice(0, 240)],
                    updatedAt: Date.now(),
                  },
                },
              ),
            ),
          );
          if (state.status === "success" || state.status === "partial_failure") {
            await withCloudflareEnv(env, () =>
              withHyperdriveDatabase(env.HYPERDRIVE!, () => syncLegacyStatus(env, state)),
            );
          }
        } else if (task.kind === "candidate") {
          await withCloudflareEnv(env, () =>
            withHyperdriveDatabase(env.HYPERDRIVE!, () =>
              completeCandidate(env, task, { failed: true }),
            ),
          );
        }
      } catch (recordError) {
        console.error(`[Monitor Queue] could not record terminal failure: ${String(recordError).slice(0, 300)}`);
      }
      message.ack();
    }
  }
}

export function shanghaiParts(timestamp: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    minute: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    day: "2-digit",
    month: "2-digit",
    weekday: "short",
  }).formatToParts(new Date(timestamp));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || "";
  const weekdays: Record<string, number> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  };
  return {
    minute: Number(get("minute")),
    hour: Number(get("hour")),
    day: Number(get("day")),
    month: Number(get("month")),
    weekday: weekdays[get("weekday")] ?? 0,
  };
}

export async function enqueueScheduledMonitor(
  scheduledTime: number,
  env: QueueEnv,
): Promise<void> {
  const local = shanghaiParts(scheduledTime);
  const flags = getCloudflareFeatureFlags(env);
  const messages: Array<{ body: QueueTask; delaySeconds?: number }> = [];
  const profile: MonitorProfile | null =
    local.minute === 15 && flags.monitorNews
      ? "monitor_primary_news"
      : local.minute === 40 && flags.monitorSocial
        ? "monitor_primary_social"
        : null;
  if (profile) {
    messages.push({
      body: {
        kind: "bootstrap",
        cycleId: `${profile}:${scheduledTime}`,
        profile,
        scheduledTime,
      },
    });
  }
  if (local.minute === 40) {
    const dailyStartHour = Math.min(
      23,
      positiveInt(env.CLOUDFLARE_GEO_DAILY_START_HOUR, 9),
    );
    if (flags.geoDaily && local.hour >= dailyStartHour) {
      messages.push({ body: { kind: "geo_daily_shard", scheduledTime } });
    }
    const weeklyStartHour = Math.min(
      23,
      positiveInt(env.CLOUDFLARE_GEO_WEEKLY_START_HOUR, 3),
    );
    if (
      flags.openRouterPreflight &&
      (local.hour === 1 || local.hour === 9)
    ) {
      messages.push({ body: { kind: "openrouter_preflight", scheduledTime } });
    }
    if (flags.geoWeekly && local.hour >= weeklyStartHour) {
      messages.push({ body: { kind: "geo_weekly_shard", scheduledTime } });
    }
  }
  if (local.hour === 3 && local.minute === 40) {
    if (flags.cleanup) {
      messages.push({ body: { kind: "maintenance", task: "cleanup", scheduledTime } });
    }
    if (local.weekday === 5 && flags.weeklyReport) {
      messages.push({ body: { kind: "maintenance", task: "weekly_report", scheduledTime } });
    }
    if (local.day === 1 && flags.monthlyReport) {
      messages.push({ body: { kind: "maintenance", task: "monthly_report", scheduledTime } });
    }
    // 行业报告 follow the same calendar as the 舆情 reports (independent of their switches).
    if (local.weekday === 5) {
      messages.push({ body: { kind: "industry_weekly", report: "weekly", scheduledTime }, delaySeconds: 300 });
    }
    if (local.day === 1) {
      messages.push({ body: { kind: "industry_weekly", report: "monthly", scheduledTime }, delaySeconds: 420 });
    }
  }
  if (local.minute === 15) messages.push({ body: { kind: "market_prices", scheduledTime } });
  // Daily briefs: prepared at 09:18 / 17:18 (after the Mac's :05 run and this :15 batch start),
  // sent at 09:30 / 17:30 sharp.
  const brief = local.minute === 15 && (local.hour === 9 || local.hour === 17) ? (local.hour === 9 ? "am" : "pm") : null;
  if (brief) {
    messages.push({ body: { kind: "daily_brief", brief, scheduledTime }, delaySeconds: 180 });
    messages.push({ body: { kind: "brief_send", brief, scheduledTime }, delaySeconds: 900 });
  }
  const catchUp = catchUpKind(local.hour, local.minute);
  if (catchUp) messages.push({ body: { kind: "brief_catchup", brief: catchUp, scheduledTime }, delaySeconds: 180 });
  messages.push({ body: { kind: "brief_request", scheduledTime } });
  messages.push({ body: { kind: "industry_triage", scheduledTime } });
  messages.push({ body: { kind: "special_collect", scheduledTime }, delaySeconds: 600 });
  if (messages.length > 0) await env.MONITOR_QUEUE.sendBatch(messages);
}
