// Threat level of a negative post: sentiment intensity × source authority × relevance, shifted by source
// stance, by how far the post reaches, and by whether its title names a legal/security matter.
// Reach was added 2026-12-24: without it nearly every negative post scored 10 ("medium") — 1 "high" in
// 4,012 negatives over 30 days. Calibrated on those posts: about one "high" a day.
import type { SpreadInput } from "./signals";

export type ThreatLevel = "high" | "medium" | "low" | "none";
export type ThreatRelevance = "high" | "medium" | "low" | "irrelevant";

export type ThreatInput = {
  sentimentScore: number;
  relevance: ThreatRelevance;
  authorityLevel?: number | null;
  stance?: string | null;
  title?: string | null;
  sourcePlatform?: string | null;
  spread?: SpreadInput | null;
};

const RELEVANCE_WEIGHT: Record<ThreatRelevance, number> = { high: 1, medium: 0.7, low: 0.4, irrelevant: 0 };
const REACH_POINTS = { wide: 3, some: 1.5, unknown: 0, tiny: -4.5 } as const;
const SERIOUS_POINTS = 1.5;
/** Copies that make a post widespread on their own. */
export const WIDE_SIMILAR = 15;

const SERIOUS_TOPIC =
  /起诉|诉讼|立案|被捕|逮捕|拘留|通缉|监管|制裁|洗钱|非法集资|冻结|调查|罚款|诈骗|欺诈|传销|盗币|被盗|黑客|漏洞|攻击|跑路|暴雷|脱锚|\b(?:SEC|lawsuits?|sue[ds]?|indict\w*|fraud\w*|launder\w*|sanction\w*|hack\w*|exploit\w*|depeg\w*|investigat\w*|arrest\w*)\b/i;

/** The legal/security words a title contains, lower-cased. */
export function seriousTopics(title: string | null | undefined): string[] {
  return (title || "").match(new RegExp(SERIOUS_TOPIC.source, "gi"))?.map((word) => word.toLowerCase()) ?? [];
}

/** Platforms whose posts carry a real follower count; web pages report 0 for sites without accounts. */
const ACCOUNT_PLATFORMS = new Set([
  "weibo", "x", "xiaohongshu", "bilibili", "douyin", "kuaishou", "tieba", "zhihu", "binance_square", "gate_square",
]);

export function reachLevel(s: SpreadInput | null | undefined, sourcePlatform?: string | null): keyof typeof REACH_POINTS {
  if (!s) return "unknown";
  const copies = s.similarCount ?? 0;
  const interactions = (s.commentCount ?? 0) + (s.shareCount ?? 0);
  const likes = s.likeCount ?? 0;
  const views = s.viewCount ?? 0;
  const followers = s.authorFollowers ?? 0;
  if (copies >= WIDE_SIMILAR || interactions >= 500 || likes >= 2_000 || views >= 300_000 || followers >= 1_000_000) return "wide";
  if (copies >= 5 || interactions >= 100 || likes >= 500 || views >= 50_000 || followers >= 100_000 || s.authorVerified === "org") return "some";
  const tiny = s.authorFollowers != null && followers < 1_000 && interactions < 10 && likes < 20 && views < 2_000 && copies < 2;
  return tiny && ACCOUNT_PLATFORMS.has(sourcePlatform || "") ? "tiny" : "unknown";
}

function levelOf(score: number): ThreatLevel {
  if (score >= 13) return "high";
  if (score >= 6) return "medium";
  return score > 0 ? "low" : "none";
}

/** `raised`: "high" comes from reach or topic, not from the source itself. */
export function assessThreat(input: ThreatInput): { level: ThreatLevel; raised: boolean } {
  const intensity = input.sentimentScore <= 2 ? 3 - input.sentimentScore : 0; // 1→2, 2→1; only negatives threaten
  if (intensity === 0 || input.relevance === "irrelevant") return { level: "none", raised: false };
  let base = intensity * (input.authorityLevel ?? 5) * RELEVANCE_WEIGHT[input.relevance];
  if (input.stance === "hostile") base += 3;
  else if (input.stance === "friendly") base -= 2;

  const serious = intensity === 2 && SERIOUS_TOPIC.test(input.title || "");
  let reach = reachLevel(input.spread, input.sourcePlatform);
  if (reach === "tiny" && serious) reach = "unknown"; // a serious claim is not discounted for a small author
  // A small author lowers a post to "low" at most: it stays visible as a negative.
  const score = Math.max(base + REACH_POINTS[reach] + (serious ? SERIOUS_POINTS : 0), base > 0 ? 0.1 : base);
  const level = levelOf(score);
  return { level, raised: level === "high" && levelOf(base) !== "high" };
}

const RANK: Record<ThreatLevel, number> = { none: 0, low: 1, medium: 2, high: 3 };
export function threatRank(level: string | null | undefined): number {
  return RANK[(level || "none") as ThreatLevel] ?? 0;
}
