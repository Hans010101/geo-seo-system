import { describe, expect, it } from "vitest";
import { contentRejection, discoveryMatches, firstPartyAnalysis, limitDiscovered } from "./first-party";
import type { DiscoveredPost } from "./sources/types";

const post = (firstParty?: boolean): DiscoveredPost =>
  ({ url: "https://x.com/i/status/1", title: "", sourceName: "x", sourcePlatform: "x", ...(firstParty ? { firstParty } : {}) });

describe("founder's own posts", () => {
  it("skip keyword and noise checks that still apply to everyone else", () => {
    const text = "我们要长期主义";
    expect(discoveryMatches(post(true), "孙宇晨", text)).toBe(true);
    expect(discoveryMatches(post(), "孙宇晨", text)).toBe(false);
    expect(contentRejection(post(true), ["孙宇晨"], text, text)).toBeNull();
    expect(contentRejection(post(), ["孙宇晨"], text, text)).toBe("content_keyword_mismatch");
    expect(contentRejection(post(true), ["孙宇晨"], "#孙宇晨", "#孙宇晨")).toBeNull();
    expect(contentRejection(post(), ["孙宇晨"], "#孙宇晨", "#孙宇晨")).toBe("rule_noise");
  });
  it("are stored as low relevance when the analyzer calls them irrelevant", () => {
    expect(firstPartyAnalysis(post(true), { relevance: "irrelevant" })).toEqual({ relevance: "low" });
    expect(firstPartyAnalysis(post(true), { relevance: "high" })).toEqual({ relevance: "high" });
    expect(firstPartyAnalysis(post(), { relevance: "irrelevant" })).toEqual({ relevance: "irrelevant" });
  });
  it("don't use up the per-source limit", () => {
    const entries = [["a", { post: post() }], ["own", { post: post(true) }], ["b", { post: post() }], ["c", { post: post() }]] as [string, { post: DiscoveredPost }][];
    expect(limitDiscovered(entries, 2).map(([key]) => key)).toEqual(["own", "a", "b"]);
  });
});
