import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(), getConfig: vi.fn(), setConfig: vi.fn(), getKey: vi.fn(), hasBudget: vi.fn(), queuedUsage: vi.fn(), usage: vi.fn(),
}));
vi.mock("../../db", () => ({
  getGlobalApiKeyByName: mocks.getKey,
  getSysConfig: mocks.getConfig,
  setSysConfig: mocks.setConfig,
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
import { __resetXCache, getXErrors, isCampaignPost, xSource } from "./x-source";

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const tweet = { id: "1", text: "孙宇晨谈波场 TRON 最新发展", author: { userName: "justinsuntron" }, likeCount: 5 };

describe("X collection error reporting", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-13T09:00:00Z"));
    vi.clearAllMocks();
    __resetXCache();
    mocks.getKey.mockResolvedValue({ apiKey: "test-secret" });
    mocks.hasBudget.mockReturnValue(true);
    mocks.getConfig.mockResolvedValue(null);
    mocks.fetch.mockImplementation(async () => response({ tweets: [] }));
  });
  afterEach(() => vi.useRealTimers());

  it("shares one successful pull and bills complete pages, not repeated keyword matches", async () => {
    mocks.fetch.mockImplementation(async () => response({ tweets: [tweet] }));
    await expect(xSource.search("孙宇晨", { budgetReserved: true })).resolves.toHaveLength(1);
    await expect(xSource.search("Justin Sun", { budgetReserved: true })).resolves.toHaveLength(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(5);
    expect(mocks.queuedUsage).toHaveBeenCalledTimes(1);
    expect(mocks.queuedUsage).toHaveBeenCalledWith(5);
    expect(getXErrors()).toEqual([]);
  });

  it("calls GetXAPI with its own key, paths and parameters", async () => {
    await xSource.search("孙宇晨");
    expect(mocks.getKey).toHaveBeenCalledWith("GetXAPI");
    const calls = mocks.fetch.mock.calls.map(([url, init]) => ({ url: new URL(url), init }));
    expect(calls[0].url.href).toBe("https://api.getxapi.com/twitter/user/tweets?userName=justinsuntron");
    expect(calls.slice(1).map(({ url }) => [url.pathname, url.searchParams.get("product")])).toEqual([
      ["/twitter/tweet/advanced_search_v2", "Latest"], ["/twitter/tweet/advanced_search_v2", "Top"],
      ["/twitter/tweet/advanced_search_v2", "Top"], ["/twitter/tweet/advanced_search_v2", "Latest"],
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
    expect(mocks.fetch).toHaveBeenCalledTimes(5);
    expect(getXErrors()).toHaveLength(5);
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
    expect(mocks.fetch).toHaveBeenCalledTimes(6);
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
    expect(mocks.fetch).toHaveBeenCalledTimes(7); // timeline ×3, then the four search lanes
    expect(getXErrors()).toEqual([expect.stringContaining("接口限流")]);
    expect(mocks.usage).toHaveBeenCalledTimes(1);
    expect(mocks.usage).toHaveBeenCalledWith(4);
  });

  const since = () => mocks.fetch.mock.calls.slice(1).map(([url]) => {
    const u = new URL(url);
    return [u.searchParams.get("product"), (Date.now() / 1000 - Number(/since_time:(\d+)/.exec(u.searchParams.get("q")!)![1])) / 3600];
  });

  it("searches new posts since the last pull and popular posts of 48 hours", async () => {
    mocks.getConfig.mockImplementation(async (key: string) => key === "monitor_x_last_success_at" ? String(Date.now() - 2 * 3_600_000) : null);
    await xSource.search("孙宇晨");
    expect(since()).toEqual([["Latest", 2 + 1 / 6], ["Top", 48], ["Top", 48], ["Latest", 2 + 1 / 6]]);
    expect(mocks.setConfig).toHaveBeenCalledWith("monitor_x_last_success_at", String(Date.now()));
  });

  it("leaves the 48-hour Top searches out of the rounds on even hours", async () => {
    vi.setSystemTime(Date.now() + 3_600_000);
    mocks.getConfig.mockImplementation(async (key: string) => key === "monitor_x_last_success_at" ? String(Date.now() - 3_600_000) : null);
    await xSource.search("孙宇晨");
    expect(since().map(([product]) => product)).toEqual(["Latest", "Latest"]);
  });

  it("reaches back over an outage, at most 7 days, and keeps the mark when a search fails", async () => {
    mocks.getConfig.mockImplementation(async (key: string) => key === "monitor_x_last_success_at" ? String(Date.now() - 30 * 86_400_000) : null);
    mocks.fetch.mockImplementation(async (url: string) => response({ tweets: [] }, url.includes("Top") ? 500 : 200));
    await xSource.search("孙宇晨");
    expect(since().every(([, hours]) => hours === 168)).toBe(true);
    expect(mocks.setConfig).not.toHaveBeenCalled();
  });

  it("follows the cursor for new Chinese posts, limits one author to two and drops campaign posts", async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
      const u = new URL(url);
      const first = u.searchParams.get("product") === "Latest" && u.searchParams.get("q")!.startsWith("(");
      if (!first) return response({ tweets: [] });
      const page = Number(u.searchParams.get("cursor") || 0);
      return response({ has_more: true, next_cursor: String(page + 1), tweets: [
        { id: `${page}a`, text: "孙宇晨又上热搜了大家怎么看", author: { userName: "same" } },
        { id: `${page}b`, text: "孙宇晨 𝗧𝗥𝗢𝗡 𝗚𝗮𝘀𝗙𝗿𝗲𝗲 𝗣𝗮𝘆𝗺𝗲𝗻𝘁𝘀", author: { userName: `c${page}` } },
        { id: `${page}c`, text: "波场和孙宇晨的最新消息整理", author: { userName: `u${page}` } },
      ] });
    });
    const posts = await xSource.search("孙宇晨");
    expect(mocks.fetch).toHaveBeenCalledTimes(7); // timeline, 3 pages, three other lanes
    expect(posts.map((p) => p.url.split("/").pop())).toEqual(["0a", "0c", "1a", "1c", "2c"]);
    expect(posts.map((p) => p.rank)).toEqual([0, 1, 2, 3, 4]);
  });

  it("keeps a styled post that people actually read", () => {
    const text = "𝗧𝗥𝗢𝗡 𝗚𝗮𝘀𝗙𝗿𝗲𝗲 𝗣𝗮𝘆𝗺𝗲𝗻𝘁𝘀";
    expect(isCampaignPost(text, 3)).toBe(true);
    expect(isCampaignPost(text, 400)).toBe(false);
    expect(isCampaignPost("TRON gas free payments", 0)).toBe(false);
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
