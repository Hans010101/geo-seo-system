import type { DiscoveredPost } from "./sources/types";
import type { MonitorAnalysis } from "./analyzer";
import { ruleNoiseReason } from "./signals";
import { keywordMatchesText, monitorArticleMatchesKeywords } from "./util";

// Posts 孙宇晨 wrote himself (DiscoveredPost.firstParty) are always kept: they are about the monitored
// person whatever they say, so keyword, noise, language and AI-relevance checks don't apply. His retweets are
// other people's text and go through the normal checks.

export function discoveryMatches(post: DiscoveredPost, keyword: string, content: string): boolean {
  return post.firstParty === true || keywordMatchesText(keyword, content);
}

export function contentRejection(
  post: DiscoveredPost, matchedKeywords: string[], title: string, content: string,
): "content_keyword_mismatch" | "rule_noise" | null {
  if (post.firstParty) return null;
  if (!monitorArticleMatchesKeywords(matchedKeywords, title, content)) return "content_keyword_mismatch";
  return ruleNoiseReason(title, content) ? "rule_noise" : null;
}

/** "irrelevant" articles are not stored, so his off-topic posts are filed as low relevance instead. */
export function firstPartyAnalysis<T extends Pick<MonitorAnalysis, "relevance">>(post: DiscoveredPost, analysis: T): T {
  return post.firstParty && analysis.relevance === "irrelevant" ? { ...analysis, relevance: "low" } : analysis;
}

/** His posts come on top of the per-source limit: the same ones return every cycle and must not crowd out others. */
export function limitDiscovered<T extends { post: DiscoveredPost }>(entries: [string, T][], limit: number): [string, T][] {
  return [
    ...entries.filter(([, value]) => value.post.firstParty),
    ...entries.filter(([, value]) => !value.post.firstParty).slice(0, limit),
  ];
}
