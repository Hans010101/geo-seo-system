import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), getKey: vi.fn(), hasBudget: vi.fn(), queuedUsage: vi.fn(), usage: vi.fn(),
}));
vi.mock("../../db", () => ({
  getGlobalApiKeyByName: mocks.getKey,
  getSysConfig: vi.fn(async () => null),
}));
vi.mock("../budget", () => ({
  hasXBudget: mocks.hasBudget, addQueuedXUsage: mocks.queuedUsage, addXUsage: mocks.usage,
  X_USD_PER_TWEET: 0.00007,
}));
vi.mock("../util", async (importOriginal) => ({
  ...await importOriginal<typeof import("../util")>(),
  fetchWithTimeout: mocks.fetch,
  log: { warn: vi.fn(), info: vi.fn() },
}));
import { __resetXCache, getXErrors, xSource } from "./x-source";

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const tweet = { id: "1", text: "孙宇晨谈波场 TRON 最新发展", author: { userName: "justinsuntron" }, likeCount: 5 };

describe("X collection error reporting", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-13T08:00:00Z"));
    vi.clearAllMocks();
    __resetXCache();
    mocks.getKey.mockResolvedValue({ apiKey: "test-secret" });
    mocks.hasBudget.mockReturnValue(true);
    mocks.fetch.mockImplementation(async () => response({ tweets: [] }));
  });
  afterEach(() => vi.useRealTimers());

  it("shares one successful pull and bills complete pages, not repeated keyword matches", async () => {
    mocks.fetch.mockImplementation(async () => response({ tweets: [tweet] }));
    await expect(xSource.search("孙宇晨", { budgetReserved: true })).resolves.toHaveLength(1);
    await expect(xSource.search("Justin Sun", { budgetReserved: true })).resolves.toHaveLength(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
    expect(mocks.queuedUsage).toHaveBeenCalledTimes(1);
    expect(mocks.queuedUsage).toHaveBeenCalledWith(4);
    expect(getXErrors()).toEqual([]);
  });

  it("calls GetXAPI with its own key, paths and parameters", async () => {
    await xSource.search("孙宇晨");
    expect(mocks.getKey).toHaveBeenCalledWith("GetXAPI");
    const calls = mocks.fetch.mock.calls.map(([url, init]) => ({ url: new URL(url), init }));
    expect(calls[0].url.href).toBe("https://api.getxapi.com/twitter/user/tweets?userName=justinsuntron");
    expect(calls.slice(1).map(({ url }) => [url.pathname, url.searchParams.get("product")])).toEqual([
      ["/twitter/tweet/advanced_search_v2", "Latest"], ["/twitter/tweet/advanced_search_v2", "Top"], ["/twitter/tweet/advanced_search_v2", "Top"],
    ]);
    expect(calls[1].url.searchParams.get("q")).toMatch(/"孙宇晨".* since_time:\d+$/);
    for (const { init } of calls) expect(init.headers).toEqual({ Authorization: "Bearer test-secret" });
  });

  it("marks the founder's own posts, but not his retweets or other people's posts", async () => {
    const own = (id: string, text: string) => ({ ...tweet, id, text });
    mocks.fetch.mockImplementation(async (url: string) => response({ tweets: url.includes("/user/tweets")
      ? [own("1", "gm"), own("2", "RT @Cointelegraph: TRON surpasses 421 million accounts")]
      : [{ ...tweet, id: "3", author: { userName: "someone" } }] }));
    const posts = await xSource.search("孙宇晨");
    expect(posts.map((p) => [p.url.split("/").pop(), p.firstParty])).toEqual([["1", true], ["2", undefined], ["3", undefined]]);
  });

  it("does not mistake a shutdown notice that mentions balances for an empty balance", async () => {
    mocks.fetch.mockImplementation(async () => response({
      status: "error", code: "service_discontinued", message: "Refunds for eligible unused paid balances are expected to begin",
    }, 410));
    await expect(xSource.search("孙宇晨")).rejects.toThrow("接口已停用");
    expect(getXErrors().join()).not.toContain("余额");
  });

  it("reports insufficient balance instead of successful empty results", async () => {
    mocks.fetch.mockImplementation(async () => response({ error: "Insufficient credits test-secret" }, 402));
    await expect(xSource.search("孙宇晨")).rejects.toThrow("余额不足");
    await expect(xSource.search("TRON")).rejects.toThrow("余额不足");
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
    expect(getXErrors()).toHaveLength(4);
    expect(getXErrors().join()).not.toContain("test-secret");
    expect(mocks.usage).toHaveBeenCalledTimes(1);
    expect(mocks.usage).toHaveBeenCalledWith(0);
  });

  it.each([429, 503])("retries a call the provider was too busy for (HTTP %s)", async (status) => {
    mocks.fetch.mockResolvedValueOnce(response({ error: "Please try again shortly." }, status))
      .mockImplementation(async () => response({ tweets: [tweet] }));
    const search = xSource.search("孙宇晨");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(search).resolves.toHaveLength(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(5);
    expect(getXErrors()).toEqual([]);
  });

  it("retries after the short failure cache expires", async () => {
    mocks.fetch.mockImplementation(async () => response({}, 500));
    await expect(xSource.search("孙宇晨")).rejects.toThrow("接口返回错误");
    vi.advanceTimersByTime(8 * 60 * 1000 + 1);
    mocks.fetch.mockImplementation(async () => response({ tweets: [tweet] }));
    await expect(xSource.search("孙宇晨")).resolves.toHaveLength(1);
    expect(getXErrors()).toEqual([]);
  });

  it("rejects malformed API responses but accepts genuine empty tweet arrays", async () => {
    mocks.fetch.mockImplementation(async () => response({ tweet_count: 0 }));
    await expect(xSource.search("孙宇晨")).rejects.toThrow("缺少 tweets 数组");
    __resetXCache();
    mocks.fetch.mockImplementation(async () => response({ tweets: [] }));
    await expect(xSource.search("孙宇晨")).resolves.toEqual([]);
    expect(getXErrors()).toEqual([]);
  });

  it("retains successful search results and exposes partial failures for the queue alarm", async () => {
    mocks.fetch.mockImplementation(async (url: string) => url.includes("/user/tweets")
      ? response({}, 429) : response({ tweets: [tweet] }));
    const search = xSource.search("孙宇晨");
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(search).resolves.toHaveLength(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(6); // timeline ×3, then the three search lanes
    expect(getXErrors()).toEqual([expect.stringContaining("接口限流")]);
    expect(mocks.usage).toHaveBeenCalledTimes(1);
    expect(mocks.usage).toHaveBeenCalledWith(3);
  });

  it("makes missing credentials and the local budget visible without paid requests", async () => {
    mocks.getKey.mockResolvedValue(null);
    await expect(xSource.search("孙宇晨")).rejects.toThrow("未配置 API Key");
    mocks.getKey.mockResolvedValue({ apiKey: "test-secret" });
    mocks.hasBudget.mockReturnValue(false);
    await expect(xSource.search("孙宇晨")).rejects.toThrow("额度已用完");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
