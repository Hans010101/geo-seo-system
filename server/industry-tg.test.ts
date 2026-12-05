import { describe, expect, it } from "vitest";
import { feedMessages, itemHtml, type TgFeedRow } from "./industry-tg";

const BJ = (iso: string) => Date.parse(`${iso}+08:00`);
const row = (over: Partial<TgFeedRow> = {}): TgFeedRow => ({
  id: "a1", source: "odaily", url: "https://www.odaily.news/zh-CN/newsflash/1?a=1&b=2", summary: "BTC 跌破 <44000> 美元",
  title: "raw", publishedAt: BJ("2026-12-05T07:10:00"), category: "market", importance: 5, tron: 0, tronNote: null,
  sources: "odaily,chaincatcher,techflow", ...over,
});

describe("industry → Telegram", () => {
  it("formats an item: mark and bold for 4–5, time · tag · linked sources, TRON note; escapes HTML", () => {
    expect(itemHtml(row())).toBe(
      '🔴 <b>BTC 跌破 &lt;44000&gt; 美元</b>\n07:10 · 行情数据 · <a href="https://www.odaily.news/zh-CN/newsflash/1?a=1&amp;b=2">Odaily · ChainCatcher 等 3 家</a>');
    expect(itemHtml(row({ importance: 4, sources: "odaily" }))).toMatch(/^🟠 <b>/);
    expect(itemHtml(row({ importance: 3, tron: 1, tronNote: "涉及 USDT", sources: null })))
      .toBe('BTC 跌破 &lt;44000&gt; 美元\n07:10 · 行情数据 · <a href="https://www.odaily.news/zh-CN/newsflash/1?a=1&amp;b=2">Odaily</a>\n🟡 TRON：涉及 USDT');
  });

  it("puts the newest first and splits long batches under Telegram's limit", () => {
    const one = feedMessages([row({ id: "old", publishedAt: BJ("2026-12-05T07:00:00") }), row({ id: "new", publishedAt: BJ("2026-12-05T08:00:00") })]);
    expect(one).toHaveLength(1);
    expect(one[0].ids).toEqual(["new", "old"]);
    expect(one[0].title).toBe("📰 行业快讯 · 2 条");
    const many = feedMessages(Array.from({ length: 40 }, (_, i) => row({ id: `x${i}`, summary: "长".repeat(120), publishedAt: BJ("2026-12-05T08:00:00") - i * 60_000 })));
    expect(many.length).toBeGreaterThan(1);
    expect(many.every(m => m.html.length <= 3500)).toBe(true);
    expect(many.flatMap(m => m.ids)).toHaveLength(40);
    expect(many[0].title).toMatch(/（1\/\d）$/);
  });
});
