// What goes into each downloadable report (laid out by reportDoc.ts): a cover with the key figures and
// 本期要点 written from the numbers, then one section per topic, all from the stored report data.
import { PLATFORM_LABELS, SEVERITY_LABELS, SOURCE_TYPE_LABELS } from "@shared/geo-types";
import { periodRangeLabel } from "@shared/report-period";
import { FETCH_ENGINE_LABELS, SOURCE_PLATFORM_META, STANCE_META } from "./monitorLabels";
import { esc, RED, type DocBlock, type ReportDoc } from "./reportDoc";

const BJ = 8 * 3_600_000;
const bjDateTime = (ms: number) => new Date(ms + BJ).toISOString().slice(0, 16).replace("T", " ");
const bjShort = (ms: number) => new Date(ms + BJ).toISOString().slice(5, 16).replace("T", " ");
const int = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? "—" : Math.round(n).toLocaleString("en-US"));
const fix = (n: number | null | undefined, d = 1) => (n == null || !Number.isFinite(Number(n)) ? "—" : Number(n).toFixed(d));
const signed = (n: number, text: string) => `${n > 0 ? "+" : ""}${text}`;
const pctOf = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);

/** Change versus last period, coloured by whether up is good ("good"), bad ("bad") or neither. */
function change(cur: number | null | undefined, prev: number | null | undefined, opts: { unit?: "count" | "pct" | "pp" | "score"; upIs?: "good" | "bad" | "neutral" } = {}) {
  if (cur == null || prev == null || !Number.isFinite(cur) || !Number.isFinite(prev)) return { text: "—", cls: "" };
  const diff = cur - prev;
  const unit = opts.unit ?? "count";
  let text: string;
  if (unit === "pp") text = Math.abs(diff) < 0.05 ? "持平" : `${signed(diff, fix(diff))} 个百分点`;
  else if (unit === "score") text = Math.abs(diff) < 0.005 ? "持平" : signed(diff, fix(diff, 2));
  else if (unit === "pct") text = prev === 0 ? (cur === 0 ? "持平" : "新增") : diff === 0 ? "持平" : `${signed(diff, fix((diff / prev) * 100))}%`;
  else text = diff === 0 ? "持平" : signed(diff, int(diff));
  const upIs = opts.upIs ?? "neutral";
  const cls = diff === 0 || upIs === "neutral" ? "" : (diff > 0) === (upIs === "good") ? "good" : "bad";
  return { text, cls };
}

function cover(kicker: string, title: string, period: string, generatedAt: number | null | undefined, extra = "") {
  return `<div class="rd-kicker">${esc(kicker)}</div>
    <div class="rd-title">${esc(title)}</div>
    <div class="rd-meta">报告周期：${esc(period)}${generatedAt ? `　·　生成于 ${bjDateTime(generatedAt)}（北京时间）` : ""}</div>
    <div class="rd-rule"></div>${extra}`;
}

type Kpi = { label: string; value: string; delta?: { text: string; cls: string }; small?: boolean };
const kpis = (items: Kpi[], four = false) =>
  `<div class="rd-kpis${four ? " four" : ""}">${items.map(k => `<div class="rd-kpi"><div class="l">${esc(k.label)}</div>
    <div class="v${k.small ? " sm" : ""}">${esc(k.value)}</div>${k.delta ? `<div class="d">较上期 <span class="${k.delta.cls}">${esc(k.delta.text)}</span></div>` : ""}</div>`).join("")}</div>`;

const points = (items: string[]) => `<ul class="rd-points">${items.filter(Boolean).map(t => `<li>${esc(t)}</li>`).join("")}</ul>`;
const bar = (share: number, max = 100, width = 150, gray = false) =>
  `<span class="rd-bar${gray ? " gray" : ""}" style="width:${Math.max(2, Math.round((share / (max || 1)) * width))}px"></span>`;
const tag = (text: string, color: string) => `<span class="rd-tag" style="background:${color}">${esc(text)}</span>`;
const heading = (title: string, sub?: string, newPage?: boolean): DocBlock => ({ kind: "heading", title, sub, newPage });
const html = (h: string): DocBlock => ({ kind: "html", html: h });

// ---------------------------------------------------------------- GEO

type PlatformRow = { platform: string; sentimentAvg: number | null; collectionCount: number; citationCountAvg: number | null; topDomains?: { domain: string; count: number }[] };
type GeoSummary = {
  overallSentimentAvg?: number; friendlySourceRate?: number; targetFactsCoverage?: number; ourContentRate?: number;
  alertCount?: number; totalCollections?: number; platformBreakdown?: PlatformRow[];
  previous?: GeoSummary | null; previousPeriod?: string;
};
export type GeoReportLike = {
  reportWeek: string; reportPeriod?: string | null; generatedAt?: number | null;
  summaryMetrics?: unknown; questionDetails?: unknown; citationAnalysis?: unknown; alertsSummary?: unknown;
};
type GeoAlert = { alertType?: string; severity?: string; title?: string; description?: string | null; relatedQuestionId?: string | null; relatedPlatform?: string | null; createdAt?: string | number };

const ALERT_TYPE_LABELS: Record<string, string> = {
  sentiment_drop: "情绪下降", new_negative_source: "新负面来源", coverage_decline: "覆盖下降", fact_missing: "事实缺失", negative_article: "负面文章",
};
const platformName = (p: string) => (PLATFORM_LABELS as Record<string, string>)[p] || p;
const kindTitle = (kind: string) => (kind === "自定义" ? "报告" : kind);

function platformTable(rows: PlatformRow[]): DocBlock {
  return {
    kind: "table",
    cols: [{ label: "平台", width: "18%" }, { label: "采集量", width: "12%", align: "right" }, { label: "情绪均分", width: "13%", align: "right" }, { label: "平均引用数", width: "14%", align: "right" }, { label: "主要引用来源（次数）" }],
    rows: rows.map(p => [
      `<b>${esc(platformName(p.platform))}</b>`, int(p.collectionCount), fix(p.sentimentAvg, 2), fix(p.citationCountAvg, 2),
      (p.topDomains || []).slice(0, 3).map(d => `${esc(d.domain)} <span class="rd-muted">${d.count}</span>`).join("<br>") || "—",
    ]),
  };
}

export function geoReportDoc(r: GeoReportLike, kind: string): ReportDoc {
  const cur = (r.summaryMetrics || {}) as GeoSummary;
  const prev = cur.previous || null;
  const period = periodRangeLabel(r.reportPeriod || r.reportWeek);
  const title = `GEO 监测${kindTitle(kind)}`;
  const platforms = cur.platformBreakdown || [];
  const cells = (Array.isArray(r.questionDetails) ? r.questionDetails : []) as { questionId: string; platform: string; avgScore: number | null }[];
  const questions = Array.from(new Set(cells.map(c => c.questionId))).sort();
  const topCited = ((r.citationAnalysis as { topCited?: { domain: string; url?: string; title?: string | null; sourceType?: string; citationCount: number }[] })?.topCited || []).slice(0, 20);
  const alerts = (Array.isArray(r.alertsSummary) ? r.alertsSummary : []) as GeoAlert[];

  const ranked = platforms.filter(p => p.sentimentAvg != null).sort((a, b) => Number(b.sentimentAvg) - Number(a.sentimentAvg));
  const ourTop = topCited.filter(t => t.sourceType === "our_content").length;
  const highAlerts = alerts.filter(a => a.severity === "high" || a.severity === "critical").length;
  const sent = change(cur.overallSentimentAvg, prev?.overallSentimentAvg, { unit: "score", upIs: "good" });
  const pp = (k: keyof GeoSummary, upIs: "good" | "bad" = "good") => change(cur[k] as number, prev?.[k] as number, { unit: "pp", upIs });

  const blocks: DocBlock[] = [
    html(cover("TRON GEO · AI 平台监测", title, period, r.generatedAt) + kpis([
      { label: "采集记录", value: int(cur.totalCollections), delta: prev ? change(cur.totalCollections, prev.totalCollections) : undefined },
      { label: "整体情绪均分（5 分制）", value: fix(cur.overallSentimentAvg, 2), delta: prev ? sent : undefined },
      { label: "预警数", value: int(cur.alertCount), delta: prev ? change(cur.alertCount, prev.alertCount, { upIs: "bad" }) : undefined },
      { label: "友好来源率", value: `${fix(cur.friendlySourceRate)}%`, delta: prev ? pp("friendlySourceRate") : undefined },
      { label: "目标事实覆盖率", value: `${fix(cur.targetFactsCoverage)}%`, delta: prev ? pp("targetFactsCoverage") : undefined },
      { label: "自有内容引用率", value: `${fix(cur.ourContentRate)}%`, delta: prev ? pp("ourContentRate") : undefined },
    ])),
    heading("本期要点"),
    html(points([
      `本期共采集 ${int(cur.totalCollections)} 条回答，覆盖 ${platforms.length} 个 AI 平台、${questions.length} 个监测问题${prev ? `；上期 ${int(prev.totalCollections)} 条` : ""}。`,
      `整体情绪均分 ${fix(cur.overallSentimentAvg, 2)}${prev ? `，较上期${sent.text === "持平" ? "持平" : ` ${sent.text}`}` : ""}${ranked.length > 1 ? `；最高为 ${platformName(ranked[0].platform)}（${fix(ranked[0].sentimentAvg, 2)}），最低为 ${platformName(ranked[ranked.length - 1].platform)}（${fix(ranked[ranked.length - 1].sentimentAvg, 2)}）` : ""}。`,
      `目标事实覆盖率 ${fix(cur.targetFactsCoverage)}%、友好来源率 ${fix(cur.friendlySourceRate)}%、自有内容引用率 ${fix(cur.ourContentRate)}%${prev ? `，较上期分别 ${pp("targetFactsCoverage").text}、${pp("friendlySourceRate").text}、${pp("ourContentRate").text}` : ""}。`,
      topCited[0] ? `被引用最多的来源是 ${topCited[0].domain}（${topCited[0].citationCount} 次，${SOURCE_TYPE_LABELS[topCited[0].sourceType || ""] || "未分类"}）；引用前 20 中自有内容 ${ourTop} 条。` : "",
      `本期预警 ${int(cur.alertCount)} 条${prev ? `（上期 ${int(prev.alertCount)} 条）` : ""}${alerts.length ? `，明细列出 ${alerts.length} 条，其中高等级 ${highAlerts} 条` : ""}。`,
    ])),
  ];

  if (prev) {
    const row = (label: string, k: keyof GeoSummary, fmt: (v: number) => string, c: { text: string; cls: string }) =>
      [label, fmt(cur[k] as number), fmt(prev[k] as number), `<span class="${c.cls}">${esc(c.text)}</span>`];
    blocks.push(heading("与上期对照", `上期：${cur.previousPeriod || "—"}`), {
      kind: "table",
      cols: [{ label: "指标", width: "34%" }, { label: "本期", align: "right" }, { label: "上期", align: "right" }, { label: "变化", align: "right" }],
      rows: [
        row("采集记录", "totalCollections", v => `${int(v)} 条`, change(cur.totalCollections, prev.totalCollections)),
        row("整体情绪均分", "overallSentimentAvg", v => fix(v, 2), sent),
        row("友好来源率", "friendlySourceRate", v => `${fix(v)}%`, pp("friendlySourceRate")),
        row("目标事实覆盖率", "targetFactsCoverage", v => `${fix(v)}%`, pp("targetFactsCoverage")),
        row("自有内容引用率", "ourContentRate", v => `${fix(v)}%`, pp("ourContentRate")),
        row("预警数", "alertCount", v => `${int(v)} 条`, change(cur.alertCount, prev.alertCount, { upIs: "bad" })),
      ],
    });
  }

  blocks.push(heading("各平台表现", `本期 ${platforms.length} 个平台，合计 ${int(cur.totalCollections)} 条回答；情绪均分为 1–5 分，平均引用数为每条回答引用的来源数。`, true), platformTable(platforms));
  if (prev?.platformBreakdown?.length) {
    blocks.push(heading("上期各平台表现", `上期：${cur.previousPeriod || "—"}，合计 ${int(prev.totalCollections)} 条回答。`), platformTable(prev.platformBreakdown));
  }

  if (topCited.length) {
    blocks.push(heading("引用来源 Top 20", "按被引次数排序；类型为来源对 TRON 的立场分类。", true), {
      kind: "table",
      cols: [{ label: "#", width: "6%" }, { label: "来源", width: "28%" }, { label: "页面", width: "36%" }, { label: "类型", width: "15%" }, { label: "引用次数", width: "15%", align: "right" }],
      rows: topCited.map((t, i) => [
        String(i + 1).padStart(2, "0"), `<b>${esc(t.domain)}</b>`,
        `<span class="rd-muted">${esc(t.title || (t.url || "").replace(/^https?:\/\/(www\.)?/, "").slice(0, 60) || "—")}</span>`,
        esc(SOURCE_TYPE_LABELS[t.sourceType || ""] || "未分类"), int(t.citationCount),
      ]),
    });
  }

  if (questions.length && platforms.length) {
    const cols = platforms.map(p => p.platform);
    const score = new Map(cells.map(c => [`${c.questionId}|${c.platform}`, c.avgScore]));
    const cell = (v: number | null | undefined) => {
      if (v == null) return `<span class="rd-muted">—</span>`;
      const bg = v < 3 ? "#fde7d3" : v >= 4 ? "#dcfce7" : "transparent";
      return `<span style="display:block;background:${bg};border-radius:3px;padding:1px 0">${Number(v.toFixed(1))}</span>`;
    };
    blocks.push(heading("问题评分矩阵", `${questions.length} 个问题 × ${cols.length} 个平台，每格为该问题在该平台本期回答的平均情绪分（橙色低于 3 分，绿色 4 分及以上）。`, true), {
      kind: "table", compact: true,
      cols: [{ label: "问题", width: "15%" }, ...cols.map(p => ({ label: platformName(p), align: "center" as const }))],
      rows: questions.map(q => [`<b>${esc(q)}</b>`, ...cols.map(p => cell(score.get(`${q}|${p}`)))]),
    });
  }

  if (alerts.length) {
    blocks.push(heading("预警记录", `本期预警 ${int(cur.alertCount)} 条，以下为明细 ${alerts.length} 条（北京时间）。`, true), {
      kind: "table",
      cols: [{ label: "时间", width: "14%" }, { label: "平台 / 问题", width: "20%" }, { label: "等级 · 类型", width: "18%" }, { label: "说明" }],
      rows: alerts.map(a => {
        const t = typeof a.createdAt === "number" ? a.createdAt : Date.parse(String(a.createdAt || ""));
        const sev = SEVERITY_LABELS[a.severity || ""] || a.severity || "—";
        return [
          Number.isFinite(t) ? bjShort(t) : "—",
          `${esc(platformName(a.relatedPlatform || ""))}<br><span class="rd-muted">${esc(a.relatedQuestionId || "")}</span>`,
          `<span class="${a.severity === "high" || a.severity === "critical" ? "bad" : ""}">${esc(sev)}</span> · ${esc(ALERT_TYPE_LABELS[a.alertType || ""] || a.alertType || "")}`,
          `${esc(a.title || "")}${a.description ? `<br><span class="rd-muted">${esc(a.description)}</span>` : ""}`,
        ];
      }),
    });
  }

  return { title, period, fileName: `GEO${kindTitle(kind)}_${r.reportPeriod || r.reportWeek}.pdf`, blocks };
}

// ---------------------------------------------------------------- 舆情

type Counts = Record<string, number>;
export type MonitorReportLike = {
  reportType: "weekly" | "monthly"; reportPeriod: string; generatedAt?: number | null;
  reportData: {
    periodLabel?: string;
    overview: { total: number; effective: number; bySource: Counts; sentiment: Counts; threat: Counts; relevance: Counts };
    sources: { topDomains: { domain: string; articles: number; negatives: number; stance: string | null }[]; hostileActivity: { domain: string; articles: number; negatives: number }[]; newDomains: string[] };
    threats: {
      highThreatList: { title: string | null; domain: string | null; url: string; sentimentScore: number | null }[];
      topNegatives: { title: string | null; domain: string | null; url: string; sentimentScore: number | null; threatLevel?: string | null }[];
      compare: { prevPeriodLabel: string; curPeriodLabel?: string; partial?: boolean; total: number; prevTotal: number; negatives: number; prevNegatives: number; highThreat: number; prevHighThreat: number };
    };
    penetration: { citedDomainsCount: number; amplified: { domain: string; aiPlatforms: number; aiCitations: number; negatives: number; stance: string | null }[]; newlyAmplifiedHostile: { domain: string; aiPlatforms: number; firstCitedAt: number }[] };
    costs: { analysisUsd: number; fetchUsd: number; totalUsd: number; byEngine: Record<string, { articles: number; fetchUsd: number }> };
    market?: {
      trx: number | null; tronIndex: number | null; benchmark: number | null; excess: number | null;
      tokens?: { symbol: string; change: number | null }[]; usddMin: number | null; usddMax: number | null;
      worstDay?: { day: string; excess: number } | null; bestDay?: { day: string; excess: number } | null;
    } | null;
  };
};

function distBox(title: string, counts: Counts, labels: Record<string, string>, colors: Record<string, string>) {
  const keys = Object.keys(labels).filter(k => (counts[k] ?? 0) > 0);
  const total = keys.reduce((s, k) => s + (counts[k] || 0), 0);
  return `<div class="rd-box"><h4>${esc(title)}</h4><div class="rd-dist">${keys.map(k => {
    const share = pctOf(counts[k], total);
    return `<span>${esc(labels[k])}</span><span class="b"><i style="width:${Math.max(1.5, share)}%;background:${colors[k] || "#9ca3af"}"></i></span><span class="n">${int(counts[k])} · ${share > 0 && share < 0.1 ? "<0.1" : fix(share)}%</span>`;
  }).join("")}</div></div>`;
}
const pctMove = (n: number) => `${n > 0 ? "+" : ""}${fix(n, 2)}%`;
const moveCls = (n: number | null) => (n == null ? "" : n >= 0 ? "good" : "bad");

export function monitorReportDoc(r: MonitorReportLike): ReportDoc {
  const d = r.reportData;
  const cmp = d.threats.compare;
  const kind = r.reportType === "weekly" ? "周报" : "月报";
  const title = `舆情监测${kind}`;
  const period = periodRangeLabel(r.reportPeriod);
  const s = d.overview.sentiment;
  const sources = Object.entries(d.overview.bySource).sort((a, b) => b[1] - a[1]);
  const srcName = (k: string) => SOURCE_PLATFORM_META[k]?.label || k;
  const srcTotal = sources.reduce((n, [, v]) => n + v, 0);
  const totalChg = change(cmp.total, cmp.prevTotal, { unit: "pct" });
  const negChg = change(cmp.negatives, cmp.prevNegatives, { unit: "pct", upIs: "bad" });
  const highChg = change(cmp.highThreat, cmp.prevHighThreat, { upIs: "bad" });
  const top = d.sources.topDomains[0];
  const amp = d.penetration.amplified[0];
  const m = d.market;

  const blocks: DocBlock[] = [
    html(cover("TRON GEO · 舆情监测", title, period, r.generatedAt) + kpis([
      { label: "新增文章", value: int(d.overview.total), delta: totalChg },
      { label: "有效舆情（高+中相关）", value: int(d.overview.effective) },
      { label: "负面", value: int(s.negative), delta: negChg },
      { label: "高威胁", value: int(cmp.highThreat), delta: highChg },
      { label: "正面", value: int(s.positive) },
      { label: "本期采集成本", value: `$${fix(d.costs.totalUsd, 4)}`, small: true },
    ])),
    heading("本期要点"),
    html(points([
      `本期新增文章 ${int(d.overview.total)} 篇，较上期 ${totalChg.text}（上期 ${int(cmp.prevTotal)} 篇）；其中有效舆情（高、中相关）${int(d.overview.effective)} 篇。`,
      `负面 ${int(s.negative)} 篇，占有效舆情 ${fix(pctOf(s.negative || 0, d.overview.effective))}%，较上期 ${negChg.text}；正面 ${int(s.positive)} 篇，中性 ${int(s.neutral)} 篇。`,
      `高威胁 ${int(cmp.highThreat)} 篇（上期 ${int(cmp.prevHighThreat)} 篇），中威胁 ${int(d.overview.threat.medium)} 篇，低威胁 ${int(d.overview.threat.low)} 篇。`,
      sources.length ? `来源平台以 ${sources.slice(0, 3).map(([k, v]) => `${srcName(k)}（${int(v)} 篇，${fix(pctOf(v, srcTotal))}%）`).join("、")} 为主。` : "",
      top ? `最活跃信源为 ${top.domain}（${int(top.articles)} 篇，其中负面 ${int(top.negatives)} 篇）。` : "",
      d.sources.hostileActivity.length ? `敌对信源本期有 ${d.sources.hostileActivity.length} 个出现动态：${d.sources.hostileActivity.map(h => `${h.domain}（${h.articles} 篇，负面 ${h.negatives}）`).join("、")}。` : "敌对信源本期无动态。",
      `本期活跃信源中 ${d.penetration.citedDomainsCount} 个已被 AI 平台引用${amp ? `，其中 ${amp.domain} 覆盖 ${amp.aiPlatforms} 个平台、被引 ${amp.aiCitations} 次` : ""}${d.penetration.newlyAmplifiedHostile.length ? `；新进入 AI 引用的风险信源 ${d.penetration.newlyAmplifiedHostile.length} 个` : "；无新进入 AI 引用的风险信源"}。`,
      m && m.trx != null ? `市场方面，TRX 本期 ${pctMove(m.trx)}，大盘参照 ${m.benchmark == null ? "—" : pctMove(m.benchmark)}，超额收益 ${m.excess == null ? "—" : pctMove(m.excess)}。` : "",
    ])),
    heading("与上期对照", `上期：${cmp.prevPeriodLabel}${cmp.partial ? `（本期未结束，对比上期同期 ${cmp.curPeriodLabel || ""}）` : ""}`),
    {
      kind: "table",
      cols: [{ label: "指标", width: "34%" }, { label: "本期", align: "right" }, { label: "上期", align: "right" }, { label: "变化", align: "right" }],
      rows: [
        ["新增文章", int(cmp.total), int(cmp.prevTotal), totalChg],
        ["负面", int(cmp.negatives), int(cmp.prevNegatives), negChg],
        ["高威胁", int(cmp.highThreat), int(cmp.prevHighThreat), highChg],
      ].map(([a, b, c, ch]) => [a as string, b as string, c as string, `<span class="${(ch as { cls: string }).cls}">${esc((ch as { text: string }).text)}</span>`]),
    },
    heading("情绪、威胁与相关度结构", "情绪按有效舆情统计；威胁与相关度按全部文章统计。", true),
    html(`<div class="rd-grid3">${distBox("情绪", s, { positive: "正面", neutral: "中性", negative: "负面", unanalyzed: "未分析" }, { positive: "#16a34a", neutral: "#9ca3af", negative: RED, unanalyzed: "#d1d5db" })}
      ${distBox("威胁等级", d.overview.threat, { high: "高", medium: "中", low: "低", none: "无", unanalyzed: "未分析" }, { high: RED, medium: "#ea580c", low: "#ca8a04", none: "#9ca3af", unanalyzed: "#d1d5db" })}
      ${distBox("相关度", d.overview.relevance, { high: "高", medium: "中", low: "低", irrelevant: "无关", unanalyzed: "未分析" }, { high: RED, medium: "#ea580c", low: "#9ca3af", irrelevant: "#d1d5db", unanalyzed: "#d1d5db" })}</div>`),
    heading("来源平台分布", `共 ${sources.length} 个来源平台，${int(srcTotal)} 篇。`),
    {
      kind: "table",
      cols: [{ label: "平台", width: "22%" }, { label: "篇数", width: "14%", align: "right" }, { label: "占比", width: "12%", align: "right" }, { label: "" }],
      rows: sources.map(([k, v]) => [esc(srcName(k)), int(v), `${fix(pctOf(v, srcTotal))}%`, bar(v, sources[0][1], 300)]),
    },
    heading("活跃信源 Top 10", "按文章数排序。", true),
    {
      kind: "table",
      cols: [{ label: "#", width: "6%" }, { label: "信源", width: "34%" }, { label: "文章", width: "13%", align: "right" }, { label: "负面", width: "13%", align: "right" }, { label: "负面占比", width: "16%", align: "right" }, { label: "立场", align: "center" }],
      rows: d.sources.topDomains.map((t, i) => [
        String(i + 1).padStart(2, "0"), `<b>${esc(t.domain)}</b>`, int(t.articles), int(t.negatives), `${fix(pctOf(t.negatives, t.articles))}%`,
        t.stance && STANCE_META[t.stance] ? tag(STANCE_META[t.stance].label, STANCE_META[t.stance].color) : `<span class="rd-muted">—</span>`,
      ]),
    },
    html(`<div class="rd-grid2" style="margin-top:22px">
      <div class="rd-box"><h4>敌对信源动态</h4>${d.sources.hostileActivity.length ? `<ul>${d.sources.hostileActivity.map(h => `<li><b>${esc(h.domain)}</b>　${h.articles} 篇${h.negatives ? ` · <span class="bad">负面 ${h.negatives}</span>` : ""}</li>`).join("")}</ul>` : `<span class="rd-muted">本期敌对信源无动态</span>`}</div>
      <div class="rd-box"><h4>本期新出现信源（${d.sources.newDomains.length}）</h4>${d.sources.newDomains.length ? d.sources.newDomains.map(n => `<span class="rd-chip">${esc(n)}</span>`).join("") : `<span class="rd-muted">无</span>`}</div></div>`),
    heading("GEO 穿透", `本期活跃信源中 ${d.penetration.citedDomainsCount} 个已被 AI 平台引用。`),
  ];
  if (d.penetration.amplified.length) {
    blocks.push({
      kind: "table",
      cols: [{ label: "信源", width: "34%" }, { label: "AI 平台数", align: "right" }, { label: "AI 引用次数", align: "right" }, { label: "本期负面", align: "right" }, { label: "立场", align: "center" }],
      rows: d.penetration.amplified.map(a => [`<b>${esc(a.domain)}</b>`, int(a.aiPlatforms), int(a.aiCitations), int(a.negatives),
        a.stance && STANCE_META[a.stance] ? tag(STANCE_META[a.stance].label, STANCE_META[a.stance].color) : `<span class="rd-muted">—</span>`]),
      note: d.penetration.newlyAmplifiedHostile.length
        ? `本期新进入 AI 引用的风险信源：${d.penetration.newlyAmplifiedHostile.map(x => `${x.domain}（${x.aiPlatforms} 个平台）`).join("、")}`
        : "本期无新进入 AI 引用的风险信源。",
    });
  }
  const watch = [
    ...d.threats.highThreatList.map(t => ({ ...t, kind: "高威胁" })),
    ...d.threats.topNegatives.map(t => ({ ...t, kind: "负面" })),
  ];
  if (watch.length) {
    blocks.push(heading("需关注清单", `高威胁 ${d.threats.highThreatList.length} 篇 · 负面 Top ${d.threats.topNegatives.length}；情绪分 1–5，越低越负面。`, true), {
      kind: "table",
      cols: [{ label: "类型", width: "11%" }, { label: "标题" }, { label: "来源", width: "20%" }, { label: "情绪分", width: "10%", align: "right" }],
      rows: watch.map(t => [tag(t.kind, t.kind === "高威胁" ? RED : "#ea580c"), esc(t.title || t.url), `<span class="rd-muted">${esc(t.domain || "—")}</span>`, fix(t.sentimentScore, 0)]),
    });
  }
  if (m) {
    const card = (label: string, v: number | null) => `<div class="rd-kpi"><div class="l">${esc(label)}</div><div class="v sm ${moveCls(v)}">${v == null ? "—" : pctMove(v)}</div></div>`;
    const tokens = m.tokens || [];
    const half = Math.ceil(tokens.length / 2);
    blocks.push(
      heading("市场表现", "期间涨跌幅；大盘参照为主流币等权。"),
      html(`<div class="rd-kpis four" style="margin-top:0">${card("TRX", m.trx)}${card("TRON 生态指数", m.tronIndex)}${card("大盘参照", m.benchmark)}${card("TRX 超额收益", m.excess)}</div>`),
    );
    if (tokens.length) {
      const cellPair = (t?: { symbol: string; change: number | null }) => (t ? [`<b>${esc(t.symbol)}</b>`, `<span class="${moveCls(t.change)}">${t.change == null ? "—" : pctMove(t.change)}</span>`] : ["", ""]);
      blocks.push({
        kind: "table",
        cols: [{ label: "代币", width: "25%" }, { label: "涨跌幅", width: "25%", align: "right" }, { label: "代币", width: "25%" }, { label: "涨跌幅", align: "right" }],
        rows: Array.from({ length: half }, (_, i) => [...cellPair(tokens[i]), ...cellPair(tokens[i + half])]),
        note: [
          m.worstDay ? `跑输大盘最多：${m.worstDay.day}（${fix(m.worstDay.excess, 2)}%）` : "",
          m.bestDay ? `跑赢最多：${m.bestDay.day}（${pctMove(m.bestDay.excess)}）` : "",
          m.usddMin != null && m.usddMax != null ? `USDD 区间 $${fix(m.usddMin, 4)}–$${fix(m.usddMax, 4)}` : "",
        ].filter(Boolean).join("；"),
      });
    }
  }
  const engines = Object.entries(d.costs.byEngine).sort((a, b) => b[1].articles - a[1].articles);
  blocks.push(heading("采集方式与成本", `合计 $${fix(d.costs.totalUsd, 4)}（分析 $${fix(d.costs.analysisUsd, 4)} · 抓取 $${fix(d.costs.fetchUsd, 4)}）。`), {
    kind: "table",
    cols: [{ label: "采集方式", width: "40%" }, { label: "篇数", align: "right" }, { label: "抓取费用", align: "right" }],
    rows: engines.map(([k, v]) => [esc(FETCH_ENGINE_LABELS[k] || k), int(v.articles), `$${fix(v.fetchUsd, 4)}`]),
  });
  return { title, period, fileName: `舆情${kind}_${r.reportPeriod}.pdf`, blocks };
}

// ---------------------------------------------------------------- 行业

export type IndustryReportLike = {
  from: number; to: number; generatedAt: number; reportPeriod?: string; kind?: string; partial?: boolean;
  headline: string; overview: string;
  sections: { category: string; label: string; points: string[] }[];
  competitors: { key: string; label: string; text: string }[];
  tron: string[]; watch: string[];
  events: { summary: string; category: string; importance: number; source: string; publishedAt: number; tronNote: string }[];
  numbers: { label: string; value: string; change: string }[];
};

export function industryReportDoc(r: IndustryReportLike): ReportDoc {
  const kind = r.kind || "周报";
  const title = `行业${kindTitle(kind)}`;
  const rawPeriod = r.reportPeriod || `${new Date(r.from + BJ).toISOString().slice(0, 10)} ~ ${new Date(r.to - 1 + BJ).toISOString().slice(0, 10)}`;
  const period = periodRangeLabel(rawPeriod);
  const long = r.to - r.from > 10 * 86_400_000;
  const next = kind === "月报" ? "下月" : kind === "周报" ? "下周" : "后续";
  const chgCls = (c: string) => (c.startsWith("+") ? "good" : c.startsWith("-") ? "bad" : "rd-muted");

  const blocks: DocBlock[] = [
    html(cover("TRON GEO · 行业研究", title, period + (r.partial ? `（截至 ${bjDateTime(r.to)}，周期未结束）` : ""), r.generatedAt,
      `<div class="rd-lead">${esc(r.headline)}</div><p class="rd-p">${esc(r.overview)}</p>`)),
  ];
  if (r.numbers.length) {
    blocks.push(heading("关键数据", `变化为${long ? "近 30 天" : "近 7 天"}。`), html(`<div class="rd-grid3">${r.numbers.map(n =>
      `<div class="rd-kpi" style="padding:11px 14px"><div class="l">${esc(n.label)}</div><div class="v sm">${esc(n.value)}</div><div class="d"><span class="${chgCls(n.change)}">${esc(n.change)}</span></div></div>`).join("")}</div>`));
  }
  if (r.sections.length) {
    blocks.push(heading("分类要点", undefined, true));
    r.sections.forEach(s => blocks.push(html(`<div class="rd-box" style="margin-bottom:12px"><h4>${esc(s.label)}</h4><ul>${s.points.map(p => `<li>${esc(p)}</li>`).join("")}</ul></div>`)));
  }
  if (r.competitors.length) {
    blocks.push(heading("竞品动向"), {
      kind: "table",
      cols: [{ label: "对象", width: "16%" }, { label: "动向与对 TRON 的含义" }],
      rows: r.competitors.map(c => [`<b>${esc(c.label)}</b>`, esc(c.text)]),
    });
  }
  if (r.tron.length || r.watch.length) {
    blocks.push(heading("对 TRON 的影响与关注"), html(`<div class="rd-grid2">
      <div class="rd-box warm"><h4>对 TRON 的影响</h4><ul>${r.tron.map(p => `<li>${esc(p)}</li>`).join("")}</ul></div>
      <div class="rd-box cool"><h4>${next}关注</h4><ul>${r.watch.map(p => `<li>${esc(p)}</li>`).join("")}</ul></div></div>`));
  }
  if (r.events.length) {
    blocks.push(heading("重要事件", `${r.events.length} 条，按时间先后（北京时间）；级别 5 为最高。`, true), {
      kind: "table",
      cols: [{ label: "时间", width: "13%" }, { label: "事件" }, { label: "分类", width: "13%" }, { label: "级别", width: "8%", align: "center" }],
      rows: [...r.events].sort((a, b) => a.publishedAt - b.publishedAt).map(e => [
        bjShort(e.publishedAt),
        `${esc(e.summary)}${e.tronNote ? `<br><span class="rd-muted">与 TRON：${esc(e.tronNote)}</span>` : ""}<br><span class="rd-muted">${esc(e.source)}</span>`,
        esc(e.category), `<span class="${e.importance >= 5 ? "bad" : ""}">${e.importance}</span>`,
      ]),
    });
  }
  return { title, period, fileName: `${title}_${rawPeriod.replace(/\s/g, "")}.pdf`, blocks };
}
