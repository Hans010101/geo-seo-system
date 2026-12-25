import { describe, expect, it } from "vitest";
import { PLATFORM_OPENROUTER_MODELS } from "@shared/geo-types";
import { OPENROUTER_PRICING } from "@shared/llm-pricing";
import { REASONING_SETTINGS, WEB_SEARCH_PLATFORMS, answerMaxTokens, emptyAnswerError, shouldLimitReasoning, webSearchPlugins } from "./llm-answer";

describe("GEO answer validation", () => {
  it("accepts any visible answer text", () => {
    expect(emptyAnswerError("孙宇晨是波场创始人。", "stop")).toBeNull();
    expect(emptyAnswerError("对不起，我还没有学会回答这个问题。", "stop")).toBeNull();
    expect(emptyAnswerError("长".repeat(3000), "length")).toBeNull();
  });

  it("rejects an answer cut at the limit after only a few characters", () => {
    expect(emptyAnswerError("在区块链领域，“公链”（Layer 1）是承载去中心化应用", "length")).toContain("被截断");
  });

  it("rejects empty answers instead of storing them as successes", () => {
    expect(emptyAnswerError("", "length")).toContain("推理过程耗尽");
    expect(emptyAnswerError("  \n", "stop")).toContain("finish_reason=stop");
    expect(emptyAnswerError("", null)).toContain("finish_reason=unknown");
  });

  it("limits reasoning only when reasoning exhausted the output budget", () => {
    expect(shouldLimitReasoning("length", "")).toBe(true);
    expect(shouldLimitReasoning("stop", "")).toBe(false);
    expect(shouldLimitReasoning("length", "some text")).toBe(true);
    expect(shouldLimitReasoning("length", "长".repeat(3000))).toBe(false);
    expect(shouldLimitReasoning("stop", "some text")).toBe(false);
  });

  it("leaves room for reasoning on OpenRouter and falls back to a shorter limit after a timeout", () => {
    expect(answerMaxTokens("chatgpt", true)).toBe(8_000);
    expect(answerMaxTokens("tongyi", true)).toBe(8_000);
    expect(answerMaxTokens("minimax", true)).toBe(9_000);
    expect(answerMaxTokens("yuanbao", true)).toBe(9_000);
    expect(answerMaxTokens("doubao", true)).toBe(6_000);
    expect(answerMaxTokens("chatgpt", false)).toBe(4_096);
    expect(answerMaxTokens("chatgpt", true, 1_536)).toBe(1_536);
    expect(answerMaxTokens("chatgpt", true, undefined, true)).toBe(4_096);
    expect(answerMaxTokens("yuanbao", true, undefined, true)).toBe(6_000);
  });

  it("searches the web, at low effort, only on the five platforms tried with it", () => {
    expect([...WEB_SEARCH_PLATFORMS].sort()).toEqual(["deepseek", "kimi", "minimax", "tongyi", "zhipu"]);
    expect(webSearchPlugins("kimi")).toEqual({ plugins: [{ id: "web", engine: "exa", max_results: 5 }] });
    expect(webSearchPlugins("chatgpt")).toEqual({});
    for (const platform of WEB_SEARCH_PLATFORMS) expect(REASONING_SETTINGS[platform].effort).toBe("low");
    // These two reject reasoning "none".
    expect([REASONING_SETTINGS.minimax.retryEffort, REASONING_SETTINGS.zhipu.retryEffort]).toEqual(["low", "low"]);
  });

  it("has a price for every platform's model", () => {
    for (const model of Object.values(PLATFORM_OPENROUTER_MODELS)) expect(OPENROUTER_PRICING[model], model).toBeDefined();
  });
});
