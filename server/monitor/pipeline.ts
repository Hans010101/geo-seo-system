// Orchestrates one monitor cycle across all enabled SocialSources: search → cross-source dedup →
// (fetch router unless the source already gave fullContent) → DeepSeek analyze → persist.
// Budget-guarded (Serper monthly cap; per-cycle article cap). Concurrency 3 with per-domain politeness.
import * as db from "../db";
import { fetchArticle } from "./fetch/router";
import { analyzeArticle, shouldStoreMonitorAnalysis } from "./analyzer";
import * as budget from "./budget";
import { enabledSources } from "./sources/registry";
import { OWN_HANDLE } from "./sources/x-source";
import type { DiscoveredPost } from "./sources/types";
import {
  CHINESE_SOCIAL_SOURCE_NAMES,
  chineseSocialKeywordMatchesText,
} from "./sources/chinese-social-source";
import { isTrustedDiscoveryPublishedAt, verifySourcePublishedAt } from "./source-date";
import { dispatchHighThreatAlert, sendBriefing, alertThresholdMet, type BriefingItem } from "./notify";
import { metricsColumns, postSpread, simHashHex, type SpreadInput } from "./signals";
import { contentRejection, discoveryMatches, firstPartyAnalysis } from "./first-party";
import { foldCopyIntoArticle } from "./spread";
import { filePassedOver } from "../special-intake";
import {
  normalizeUrl,
  sha256,
  monitorContentHash,
  monitorPublishedAtFreshness,
  domainOf,
  hasCJK,
  detectContentLang,
  log,
} from "./util";

const CONCURRENCY = 3;
const PER_DOMAIN_MS = 2000;
const MAX_CONTENT_CHARS = 200_000;

export type MonitorCycleResult = {
  keywords: number;
  serperCalls: number;
  serperBudgetHit: boolean;
  discovered: number;
  newArticles: number;
  inserted: number;
  analyzed: number;
  analysisAttempted: number;
  analysisFailed: number;
  analysisErrors: string[];
  analysisProviderDist: Record<string, number>;
  analysisModelDist: Record<string, number>;
  analysisPromptTokens: number;
  analysisCompletionTokens: number;
  analysisNeurons: number;
  analysisFallbacks: number;
  analysisFallbackReasons: string[];
  engineDist: Record<string, number>; // fetchEngine → count (self/firecrawl/snippet/source_api)
  sourceDist: Record<string, number>; // sourcePlatform → count (web/binance_square)
  fetchCostUsd: number;
  analysisCostUsd: number;
  failed: number;
  ruleNoise: number; // tag-only posts skipped before analysis (signals.ruleNoiseReason)
  foldedCopies: number; // posts counted as a copy of an already stored article
  escalatedAlerts: number; // open alerts raised a level because the post spread
  realtimeAlerts: number; // high-threat alerts created this cycle
  briefingSent: boolean;
  tbs: string;
};

export type MonitorCycleOptions = {
  tbs?: string;
  maxKeywords?: number;
  maxArticles?: number;
  sourceNames?: string[];
  suppressNotifications?: boolean;
  // External pilot input never invokes discovery or the paid full-text router.
  importPosts?: DiscoveredPost[];
  // Imported channels record medium alerts without pushing them.
  alertPushMinSeverity?: "high" | "critical";
};

function toFetchMethod(engine: string): "self" | "firecrawl" | "snippet_only" | null {
  if (engine === "snippet") return "snippet_only";
  if (engine === "self" || engine === "firecrawl") return engine;
  return null; // 'source_api' and future engines have no legacy enum value
}

type FreshItem = {
  hash: string;
  post: DiscoveredPost;
  normUrl: string;
  matched: string[];
  publishedAt: number;
};

export async function runMonitorCycle(opts?: MonitorCycleOptions): Promise<MonitorCycleResult> {
  const tbsOverride = opts?.tbs;
  await budget.beginCycle();
  const configuredMaxPerCycle = budget.maxArticlesPerCycle();
  const maxPerCycle = Math.max(
    1,
    Math.min(configuredMaxPerCycle, opts?.maxArticles ?? configuredMaxPerCycle),
  );
  const allKeywords = await db.listMonitorKeywords(true);
  const keywords = allKeywords.slice(0, Math.max(1, opts?.maxKeywords ?? allKeywords.length));
  const allowedSources = opts?.sourceNames?.length ? new Set(opts.sourceNames) : null;
  const srcs = opts?.importPosts !== undefined
    ? [{ name: "agent_reach", search: async () => opts.importPosts! }]
    : enabledSources().filter((source) => !allowedSources || allowedSources.has(source.name));

  // 1) Every enabled source × every active keyword → aggregate unique posts (cross-source, by norm-url).
  let serperCalls = 0;
  let serperBudgetHit = false;
  let serperExhausted = false;
  const discovered = new Map<string, { post: DiscoveredPost; normUrl: string; matched: Set<string> }>();
  for (const kw of keywords) {
    const zh = hasCJK(kw.keyword);
    const kwTbs = tbsOverride ?? (kw.priority >= 8 ? "qdr:d" : "qdr:w");
    for (const source of srcs) {
      // Budget applies to Serper only (币安 API is free).
      if (source.name === "serper") {
        if (serperExhausted) continue;
        if (!(await budget.hasSerperBudget())) {
          serperExhausted = true;
          serperBudgetHit = true;
          log.warn("Serper monthly budget exhausted; skipping remaining Serper searches");
          continue;
        }
      }
      try {
        const posts = await source.search(kw.keyword, { tbs: kwTbs, num: 20, gl: zh ? "cn" : "us", hl: zh ? "zh-cn" : "en" });
        if (source.name === "serper") serperCalls++;
        for (const p of posts) {
          if (!p.url) continue;
          const content = `${p.title || ""} ${p.fullContent || p.contentSnippet || ""}`;
          if (!(CHINESE_SOCIAL_SOURCE_NAMES.includes(source.name)
            ? chineseSocialKeywordMatchesText(kw.keyword, content)
            : discoveryMatches(p, kw.keyword, content))) continue;
          const normUrl = normalizeUrl(p.url);
          const h = sha256(normUrl);
          const existing = discovered.get(h);
          if (existing) existing.matched.add(kw.keyword);
          else discovered.set(h, { post: p, normUrl, matched: new Set([kw.keyword]) });
        }
      } catch (e: any) {
        log.error(`source ${source.name} failed for "${kw.keyword}": ${String(e?.message || e).slice(0, 160)}`);
      }
    }
  }
  log.info(`Search done: ${keywords.length} keywords × ${srcs.length} sources → ${discovered.size} unique posts (serperCalls ${serperCalls})`);

  // 2) Drop already-stored URLs, unverifiable/missing dates, items outside the strict seven-day
  // publication window, and non-中英文 content before spending fetch/AI resources.
  const now = Date.now();
  const fresh: FreshItem[] = [];
  const langSkips: Record<string, number> = {};
  const freshnessSkips: Record<string, number> = {};
  for (const [h, v] of Array.from(discovered)) {
    if (await db.getMonitorArticleByUrlHash(h)) continue;
    const p = v.post;
    let publishedAt = p.publishedAt ?? null;
    if (
      (p.sourceName === "serper" || p.sourceName.endsWith("_serper")) &&
      !isTrustedDiscoveryPublishedAt(p.sourceName, p.fetchEngineHint, publishedAt, now)
    ) {
      const verification = await verifySourcePublishedAt(p.url);
      if (verification.status !== "verified" || verification.publishedAt == null) {
        freshnessSkips.missing = (freshnessSkips.missing || 0) + 1;
        continue;
      }
      publishedAt = verification.publishedAt;
    }
    const freshness = monitorPublishedAtFreshness(publishedAt, now);
    if (freshness !== "fresh") {
      freshnessSkips[freshness] = (freshnessSkips[freshness] || 0) + 1;
      continue;
    }
    const { lang, allowed } = detectContentLang(`${p.title || ""} ${p.fullContent || p.contentSnippet || ""}`);
    if (!allowed && !p.firstParty) {
      langSkips[lang] = (langSkips[lang] || 0) + 1;
      continue;
    }
    fresh.push({
      hash: h,
      post: p,
      normUrl: v.normUrl,
      matched: Array.from(v.matched),
      publishedAt: Number(publishedAt),
    });
    if (fresh.length >= maxPerCycle) {
      log.warn(`Reached per-cycle cap (${maxPerCycle}); ${discovered.size - fresh.length}+ new posts deferred`);
      break;
    }
  }
  const freshnessSkipTotal = Object.values(freshnessSkips).reduce((a, b) => a + b, 0);
  if (freshnessSkipTotal > 0) {
    log.info(`Freshness filter: skipped ${freshnessSkipTotal} posts ${JSON.stringify(freshnessSkips)}`);
  }
  const langSkipTotal = Object.values(langSkips).reduce((a, b) => a + b, 0);
  if (langSkipTotal > 0) log.info(`Language filter: skipped ${langSkipTotal} non-中英文 posts ${JSON.stringify(langSkips)}`);
  log.info(`Dedup done: ${fresh.length} new posts to process (cap ${maxPerCycle})`);

  const stats: MonitorCycleResult = {
    keywords: keywords.length, serperCalls, serperBudgetHit, discovered: discovered.size,
    newArticles: fresh.length, inserted: 0, analyzed: 0,
    analysisAttempted: 0, analysisFailed: 0, analysisErrors: [],
    analysisProviderDist: {}, analysisModelDist: {},
    analysisPromptTokens: 0, analysisCompletionTokens: 0, analysisNeurons: 0,
    analysisFallbacks: 0, analysisFallbackReasons: [],
    engineDist: {}, sourceDist: {},
    fetchCostUsd: 0, analysisCostUsd: 0, failed: 0,
    ruleNoise: 0, foldedCopies: 0, escalatedAlerts: 0, realtimeAlerts: 0, briefingSent: false,
    tbs: tbsOverride ?? "auto(d/w)",
  };
  const briefingItems: BriefingItem[] = []; // relevance high/medium, collected for the briefing

  // 3) Fetch (only if the source didn't give fullContent) + analyze + persist.
  const lastByDomain = new Map<string, number>();
  const politeWait = async (domain: string) => {
    const now = Date.now();
    const wait = Math.max(0, PER_DOMAIN_MS - (now - (lastByDomain.get(domain) || 0)));
    lastByDomain.set(domain, now + wait);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < fresh.length) {
      const cur = fresh[cursor++];
      const p = cur.post;
      const domain = domainOf(p.url);
      try {
        let contentMd: string;
        let title: string;
        let fetchEngine: string;
        let fetchStatus: "full" | "partial" | "failed";
        let fetchCostUsd = 0;

        if (opts?.importPosts !== undefined) {
          contentMd = (p.contentSnippet || "").slice(0, MAX_CONTENT_CHARS);
          title = p.title;
          // Mac-browser posts and 百分点 imports are full post text, not the pilot's partial public reads.
          fetchEngine = p.fetchEngineHint === "local_browser" || p.fetchEngineHint === "percent"
            ? p.fetchEngineHint : "agent_reach_public";
          fetchStatus = "partial";
        } else if (p.fullContent && p.fullContent.length > 0) {
          // Source (e.g. 币安广场 API, Gate list render) already returned full text → skip the fetch router.
          contentMd = p.fullContent.slice(0, MAX_CONTENT_CHARS);
          title = p.title || contentMd.slice(0, 80);
          fetchEngine = p.fetchEngineHint || "source_api"; // Gate stamps 'gate_firecrawl'
          fetchStatus = "full";
          fetchCostUsd = p.fetchCostUsdHint || 0; // Gate attributes its 1-credit list-render cost here
        } else {
          if (domain) await politeWait(domain);
          const fr = await fetchArticle(p.url, p.contentSnippet || "");
          contentMd = fr.contentMd ? fr.contentMd.slice(0, MAX_CONTENT_CHARS) : "";
          title = fr.title || p.title || "";
          fetchEngine = fr.engine;
          fetchStatus = (fr.status || (fr.success ? "full" : "failed")) as any;
          fetchCostUsd = fr.costUsd || 0;
        }
        stats.engineDist[fetchEngine] = (stats.engineDist[fetchEngine] || 0) + 1;
        stats.sourceDist[p.sourcePlatform] = (stats.sourceDist[p.sourcePlatform] || 0) + 1;
        stats.fetchCostUsd += fetchCostUsd;

        const rejection = contentRejection(p, cur.matched, title, contentMd);
        if (rejection === "content_keyword_mismatch") {
          log.info(`Keyword verification: skipped unrelated fetched content ${p.url}`);
          continue;
        }

        if (rejection) {
          stats.ruleNoise++;
          log.info(`Rule noise: skipped ${p.url}`);
          continue;
        }

        const rawContentHash = contentMd ? sha256(contentMd) : "";
        const contentHash = contentMd ? monitorContentHash(contentMd) : "";
        const simHash = contentMd ? simHashHex(contentMd) : null;
        const duplicate = contentMd
          ? await db.getRecentMonitorArticleDuplicate({ contentHashes: [rawContentHash, contentHash], title, simHash })
          : undefined;
        if (duplicate) {
          // Same (or nearly the same) text under another URL: count it as spread of the stored article.
          const fold = await foldCopyIntoArticle(duplicate.id, p, {
            deliveryEnabledOverride: opts?.suppressNotifications ? false : undefined,
            pushMinSeverity: opts?.alertPushMinSeverity,
          });
          await filePassedOver(p, cur, title, contentMd);
          if (fold.folded) stats.foldedCopies++;
          if (fold.escalated) stats.escalatedAlerts++;
          log.info(`Content dedup (${duplicate.match}): ${p.url} counted as a copy of #${duplicate.id}`);
          continue;
        }

        let analysis = null;
        if (contentMd.length > 0) {
          stats.analysisAttempted++;
          try {
            analysis = firstPartyAnalysis(p, await analyzeArticle({ url: p.url, title, contentMd, snippet: p.contentSnippet || "", fetchStatus, sourcePlatform: p.sourcePlatform, spread: postSpread(p.metrics) }));
          } catch (e: any) {
            stats.analysisFailed++;
            const message = String(e?.message || e).slice(0, 240);
            if (stats.analysisErrors.length < 3) stats.analysisErrors.push(message);
            log.error(`Analyze failed ${p.url}: ${message}`);
          }
        }

        const id = shouldStoreMonitorAnalysis(analysis) ? await db.createMonitorArticle({
          url: cur.normUrl.slice(0, 768),
          urlHash: cur.hash,
          domain: domain ? domain.slice(0, 128) : null,
          title: (title || "").slice(0, 512) || null,
          contentMd: contentMd || null,
          contentHash: contentHash || null,
          simHash,
          ...metricsColumns(p.metrics, p.author),
          publishedAt: cur.publishedAt,
          firstSeenAt: Date.now(),
          fetchEngine,
          fetchMethod: toFetchMethod(fetchEngine) as any,
          fetchStatus: fetchStatus as any,
          fetchCostUsd: String(fetchCostUsd),
          sourcePlatform: p.sourcePlatform,
          matchedKeywords: cur.matched,
          sentimentScore: analysis?.sentimentScore ?? null,
          relevance: analysis?.relevance ?? null,
          relevanceReason: analysis?.relevanceReason ?? null,
          threatLevel: analysis?.threatLevel ?? null,
          analysisSummary: analysis?.summary ?? null,
          analyzedAt: analysis ? Date.now() : null,
          promptTokens: analysis?.promptTokens ?? null,
          completionTokens: analysis?.completionTokens ?? null,
          costUsd: analysis?.costUsd != null ? String(analysis.costUsd) : null,
        }) : null;
        if (id) stats.inserted++;
        else if (analysis) await filePassedOver(p, cur, title, contentMd, analysis);
        if (analysis) {
          stats.analyzed++;
          stats.analysisCostUsd += analysis.costUsd || 0;
          stats.analysisProviderDist[analysis.provider] = (stats.analysisProviderDist[analysis.provider] || 0) + 1;
          stats.analysisModelDist[analysis.model] = (stats.analysisModelDist[analysis.model] || 0) + 1;
          stats.analysisPromptTokens += analysis.promptTokens || 0;
          stats.analysisCompletionTokens += analysis.completionTokens || 0;
          stats.analysisNeurons += analysis.neurons || 0;
          if (analysis.fallbackReason) {
            stats.analysisFallbacks++;
            if (
              stats.analysisFallbackReasons.length < 3 &&
              !stats.analysisFallbackReasons.includes(analysis.fallbackReason)
            ) {
              stats.analysisFallbackReasons.push(analysis.fallbackReason);
            }
          }
          // Collect high/medium relevance for the briefing (low/irrelevant excluded → no noise).
          if (analysis.relevance === "high" || analysis.relevance === "medium") {
            briefingItems.push({
              title: title || "",
              url: p.url,
              sourcePlatform: p.sourcePlatform,
              domain: domain || null,
              relevance: analysis.relevance,
              sentimentScore: analysis.sentimentScore,
              threatLevel: analysis.threatLevel,
            });
          }
          // Threat ≥ configured threshold (default 'medium') → immediate real-time alert (deduped by urlHash).
          if (id && !opts?.suppressNotifications && await alertThresholdMet(analysis.threatLevel)) {
            try {
              const res = await dispatchHighThreatAlert({
                url: p.url,
                urlHash: cur.hash,
                title: title || "",
                domain: domain || null,
                sentimentScore: analysis.sentimentScore,
                summary: analysis.summary,
                threatLevel: analysis.threatLevel,
                threatRaised: analysis.threatRaised,
                spread: postSpread(p.metrics),
              }, opts?.alertPushMinSeverity ? { pushMinSeverity: opts.alertPushMinSeverity } : undefined);
              if (res.created) stats.realtimeAlerts++;
            } catch (e: any) {
              log.error(`High-threat alert failed ${p.url}: ${String(e?.message || e).slice(0, 120)}`);
            }
          }
        }
      } catch (e: any) {
        stats.failed++;
        log.error(`Pipeline item failed ${p.url}: ${String(e?.message || e).slice(0, 160)}`);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, fresh.length || 1) }, () => worker()));
  stats.fetchCostUsd = Math.round(stats.fetchCostUsd * 1_000_000) / 1_000_000;
  stats.analysisCostUsd = Math.round(stats.analysisCostUsd * 1_000_000) / 1_000_000;
  stats.analysisNeurons = Math.round(stats.analysisNeurons * 1000) / 1000;

  // Briefing after the cycle (gated by sysConfig; default OFF until enabled on a test channel).
  if (!opts?.suppressNotifications && opts?.importPosts === undefined) {
    try {
      const b = await sendBriefing(briefingItems, { keywords: keywords.length, sourceCount: srcs.length, newArticles: stats.inserted });
      stats.briefingSent = b.sent;
    } catch (e: any) {
      log.error(`Briefing dispatch failed: ${String(e?.message || e).slice(0, 160)}`);
    }
  }

  log.info(`Monitor cycle complete: ${JSON.stringify(stats)}`);
  return stats;
}

/** A failed analysis is tried again after each cycle for this long. */
const RETRY_WINDOW_MS = 36 * 3_600_000;
const RETRY_PER_CYCLE = 5;

async function analyzeStored(id: number) {
  const a = await db.getMonitorArticleById(id);
  if (!a) return null;
  const result = await analyzeArticle({
    url: a.url,
    title: a.title,
    contentMd: a.contentMd || "",
    snippet: "",
    fetchStatus: (a.fetchStatus as any) || "full",
    sourcePlatform: a.sourcePlatform,
    spread: a as SpreadInput,
  });
  // The founder's own posts stay visible whatever they are about (first-party.ts).
  const own = a.sourcePlatform === "x" && a.url.toLowerCase().includes(`/${OWN_HANDLE}/`);
  const analysis = own && result.relevance === "irrelevant" ? { ...result, relevance: "low" as const } : result;
  await db.updateMonitorArticle(id, {
    sentimentScore: analysis.sentimentScore,
    relevance: analysis.relevance,
    relevanceReason: analysis.relevanceReason,
    threatLevel: analysis.threatLevel,
    analysisSummary: analysis.summary,
    analyzedAt: Date.now(),
    promptTokens: analysis.promptTokens,
    completionTokens: analysis.completionTokens,
    costUsd: analysis.costUsd != null ? String(analysis.costUsd) : null,
  });
  return { article: a, analysis };
}

// Re-run the analyzer on an already-stored article (using its saved content) under the current prompt.
export async function reanalyzeArticle(id: number): Promise<boolean> {
  return (await analyzeStored(id)) != null;
}

/** Analyses stored articles whose first analysis failed, and raises the alerts they missed. */
export async function retryFailedAnalyses(options?: { deliveryEnabledOverride?: boolean }) {
  const stats = { attempted: 0, analyzed: 0, alerts: 0 };
  for (const id of await db.listUnanalyzedArticleIds(Date.now() - RETRY_WINDOW_MS, RETRY_PER_CYCLE)) {
    stats.attempted++;
    try {
      const done = await analyzeStored(id);
      if (!done) continue;
      stats.analyzed++;
      const { article, analysis } = done;
      if (!await alertThresholdMet(analysis.threatLevel)) continue;
      const alert = await dispatchHighThreatAlert({
        url: article.url,
        urlHash: article.urlHash,
        title: article.title || "",
        domain: article.domain,
        sentimentScore: analysis.sentimentScore,
        summary: analysis.summary,
        threatLevel: analysis.threatLevel,
        threatRaised: analysis.threatRaised,
        spread: article as SpreadInput,
      }, { ...options, pushMinSeverity: "high" }); // late, and possibly from a channel whose medium alerts are not pushed
      if (alert.created) stats.alerts++;
    } catch (e: any) {
      log.warn(`Retry analysis ${id} failed: ${String(e?.message || e).slice(0, 160)}`);
    }
  }
  return stats;
}
