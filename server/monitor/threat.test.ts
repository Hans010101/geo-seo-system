import { describe, expect, it } from "vitest";
import { plainLetters } from "./analyzer";
import { assessThreat, reachLevel } from "./threat";

const neg = { sentimentScore: 1, relevance: "high" as const, sourcePlatform: "weibo" };

describe("assessThreat", () => {
  it("keeps an ordinary negative at medium and raises it when it reaches many people", () => {
    expect(assessThreat({ ...neg, spread: {} })).toEqual({ level: "medium", raised: false });
    expect(assessThreat({ ...neg, spread: { authorFollowers: 4_297_000 } })).toEqual({ level: "high", raised: true });
    expect(assessThreat({ ...neg, spread: { similarCount: 15 } }).level).toBe("high");
    expect(assessThreat({ ...neg, spread: { authorFollowers: 150_000 } }).level).toBe("medium");
  });

  it("needs a serious topic as well for moderate reach", () => {
    const spread = { authorFollowers: 260_000 };
    expect(assessThreat({ ...neg, title: "新加坡大案牵出洗钱链条", spread }).level).toBe("high");
    expect(assessThreat({ ...neg, title: "Tron hacked", spread }).level).toBe("high");
    expect(assessThreat({ ...neg, title: "sector rotation", spread }).level).toBe("medium");
  });

  it("lowers posts from tiny accounts unless the claim is serious", () => {
    const spread = { authorFollowers: 25, commentCount: 1 };
    expect(assessThreat({ ...neg, spread }).level).toBe("low");
    expect(assessThreat({ ...neg, title: "孙宇晨被立案调查", spread }).level).toBe("medium");
    expect(assessThreat({ ...neg, relevance: "low", spread }).level).toBe("low"); // still a negative
    expect(reachLevel({ authorFollowers: 0 }, "web")).toBe("unknown");
  });

  it("still follows source authority and never threatens on neutral or irrelevant posts", () => {
    expect(assessThreat({ ...neg, authorityLevel: 9, stance: "hostile" })).toEqual({ level: "high", raised: false });
    expect(assessThreat({ ...neg, sentimentScore: 3, spread: { viewCount: 1e7 } }).level).toBe("none");
    expect(assessThreat({ ...neg, relevance: "irrelevant" }).level).toBe("none");
  });
});

describe("plainLetters", () => {
  it("rewrites styled letters only", () => {
    expect(plainLetters("𝗧𝗥𝗢𝗡 𝐔𝐒𝐃𝐃，好")).toBe("TRON USDD,好");
    expect(plainLetters("孙宇晨，你好")).toBe("孙宇晨，你好");
  });
});
