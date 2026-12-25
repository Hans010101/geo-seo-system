// 行业动态 / 宏观仪表的只读接口（GET /api/read/*，Bearer 口令 MUSE_READ_TOKEN），供 Muse「全球金融简报」用脚本读取。
// 只做查询，不写任何表；口令与专项同步的写入口令分开。
import { z } from "zod";
import { getSysConfig } from "./db";
import { INDUSTRY_FETCH_KEY, INDUSTRY_TRIAGE_KEY, recentIndustry } from "./industry";
import { getMacroNumbers } from "./industry-metrics";

export const READ_LIMIT = 500;

/** Empty / missing values fall back to the default; anything else out of range is a 400. */
const intParam = (min: number, max: number, fallback: number) =>
  z.preprocess(v => (v === undefined || v === "" ? fallback : Number(v)), z.number().int().min(min).max(max));

export const industryQuery = z.object({
  hours: intParam(1, 72, 24),
  min_importance: intParam(1, 5, 1),
});

const configTime = async (key: string): Promise<number | null> => {
  try {
    const at = JSON.parse((await getSysConfig(key)) || "null")?.at;
    return typeof at === "number" ? at : null;
  } catch { return null; }
};

/**
 * Items published in the last N hours, newest first. Items show up only after triage, sometimes hours
 * after publishedAt, so callers re-read the whole window and dedupe by id instead of keeping a time cursor.
 */
export async function readIndustry(input: z.infer<typeof industryQuery>, now = Date.now()) {
  const [items, fetchedAt, triagedAt] = await Promise.all([
    recentIndustry(now - input.hours * 3_600_000, input.min_importance, READ_LIMIT + 1),
    configTime(INDUSTRY_FETCH_KEY),
    configTime(INDUSTRY_TRIAGE_KEY),
  ]);
  return {
    hours: input.hours, truncated: items.length > READ_LIMIT, fetched_at: fetchedAt, triaged_at: triagedAt,
    items: items.slice(0, READ_LIMIT).map(i => ({
      id: i.id, url: i.url, title: i.title, summary: i.summary, published_at: i.publishedAt,
      source: i.sourceLabel, sources: i.sourceList, source_count: i.sourceCount,
      category: i.category, category_label: i.categoryLabel, importance: i.importance,
      entities: i.entities, tron: i.tron, tron_note: i.tronNote,
    })),
  };
}

export async function readMacro(now = Date.now()) {
  const { macro, fng, fed } = await getMacroNumbers(now);
  return {
    macro: macro.map(m => ({
      symbol: m.symbol, name: m.name, unit: m.unit, price: m.price, at: m.at,
      change_1d: m.change1d, change_7d: m.change7d, change_30d: m.change30d,
    })),
    fear_greed: fng[fng.length - 1] ?? null,
    fed,
  };
}
