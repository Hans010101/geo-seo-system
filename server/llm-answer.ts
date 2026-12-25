// GEO answers must contain visible text. Reasoning models (e.g. Doubao Seed on OpenRouter) can spend
// the whole output budget on hidden reasoning and return an empty message with finish_reason
// "length"; storing that as a successful answer silently corrupts every GEO metric downstream.
export function emptyAnswerError(content: string, finishReason: string | null | undefined): string | null {
  if (reasoningExhausted(finishReason, content)) {
    return content.trim().length > 0
      ? `模型只返回了 ${content.trim().length} 字就被截断：输出上限几乎被推理过程耗尽（finish_reason=length）`
      : "模型未返回正文：输出上限被推理过程耗尽（finish_reason=length）";
  }
  if (content.trim().length > 0) return null;
  return `模型未返回正文（finish_reason=${finishReason || "unknown"}）`;
}

/**
 * Cut at the output limit with (almost) no visible text: the budget went to hidden reasoning. 2026-11-19
 * Kimi K2.6 returned 42 characters for 4,096 tokens and DeepSeek a one-line fragment; both used to be
 * stored as successful answers. A real answer cut at the limit is thousands of characters long.
 */
export const MIN_CUT_ANSWER_CHARS = 300;
function reasoningExhausted(finishReason: string | null | undefined, content: string): boolean {
  return finishReason === "length" && content.trim().length < MIN_CUT_ANSWER_CHARS;
}

// After a reasoning-exhausted answer, retry with low reasoning effort so the visible answer fits.
export function shouldLimitReasoning(finishReason: string | null | undefined, content: string): boolean {
  return reasoningExhausted(finishReason, content);
}

// Platforms whose OpenRouter model reasons by default and, at default effort, tends to spend the output
// budget on hidden reasoning. 2026-11-12: seed-2-1-turbo returned empty answers even with effort "low"
// (it does not support reasoning_effort) and ignored reasoning.max_tokens; doubao now runs on
// seed-2.0-lite, which supports reasoning_effort, with low effort and room for the answer.
export const REASONING_SETTINGS: Readonly<Record<string, {
  maxTokens: number;
  effort: "minimal" | "low" | "medium";
  /** Effort after an answer lost to reasoning; "minimal" unless the model lists other levels. */
  retryEffort?: "none" | "low";
}>> = {
  doubao: { maxTokens: 6_000, effort: "low" },
  // 2026-12-17: Yuanbao (tencent/hy4) reasons by default; low effort matches the app's default fast answers.
  yuanbao: { maxTokens: 9_000, effort: "low" },
  wenxin: { maxTokens: 9_000, effort: "low" },
  // 2026-12-25 upgrade: all five default to high or max effort. In the 5-question trial, low effort with web
  // search answered 25/25 (longest 6,842 tokens / 96 s). MiniMax and GLM cannot switch reasoning off.
  kimi: { maxTokens: 8_000, effort: "low", retryEffort: "none" },
  deepseek: { maxTokens: 8_000, effort: "low", retryEffort: "none" },
  tongyi: { maxTokens: 8_000, effort: "low", retryEffort: "none" },
  minimax: { maxTokens: 9_000, effort: "low", retryEffort: "low" },
  zhipu: { maxTokens: 8_000, effort: "low", retryEffort: "low" },
};

// Platforms that answer with live web search (OpenRouter's Exa plugin, $0.007 per answer), as their apps do.
// Without it neither the old nor the new models knew that the SEC case closed in March 2026; with it all five did.
// The five results are the same for every platform, so their cited sources overlap by construction.
export const WEB_SEARCH_PLATFORMS: ReadonlySet<string> = new Set(["kimi", "deepseek", "minimax", "tongyi", "zhipu"]);
export function webSearchPlugins(platform: string): { plugins?: { id: "web"; engine: "exa"; max_results: number }[] } {
  return WEB_SEARCH_PLATFORMS.has(platform) ? { plugins: [{ id: "web", engine: "exa", max_results: 5 }] } : {};
}

// Output limit for one answer. 2026-12-24: 53 of 372 answers were cut at the old 4,096 (ChatGPT 13/31,
// Tongyi 12/31) because hidden reasoning counts too. After a timeout the retry goes back to the old, faster limit.
const BASE_MAX_TOKENS = 4_096;
const OPENROUTER_MAX_TOKENS = 8_000;

export function answerMaxTokens(platform: string, isOpenRouter: boolean, requested?: number, timedOut = false): number {
  if (requested != null) return Math.min(BASE_MAX_TOKENS, Math.max(256, requested));
  const configured = REASONING_SETTINGS[platform]?.maxTokens;
  if (timedOut) return Math.min(configured ?? BASE_MAX_TOKENS, 6_000);
  if (configured) return configured;
  return isOpenRouter ? OPENROUTER_MAX_TOKENS : BASE_MAX_TOKENS;
}
