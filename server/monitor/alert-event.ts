// Alerts about one event (孙宇晨 × 招商银行, the WLFI lawsuit, …) hang under the first alert instead of each
// taking a line in the alert center. Matching uses the key entities the analyzer wrote for each article.
// Calibrated 2026-12-24 on a week of real alerts: 271 alerts → 173 events.
import * as db from "../db";
import { seriousTopics } from "./threat";
import { log } from "./util";

/** Posts are compared with events opened in this window only, so a merged alert never outlives its event. */
export const EVENT_WINDOW_HOURS = 72;

/** The monitored subjects themselves: every alert has them. */
const SUBJECT = /^(?:孙宇晨|孙哥|孙割|孙学|孙先生|波场|火币|htx|huobi|tron|trx|usdd|justin ?sun|.*(?:tron\/trx|孙宇晨).*)$/;

/** Words the analyzer lists as entities although they name no event. */
const GENERIC = new Set((
  "微博 抖音 微信 公众号 知乎 小红书 b站 哔哩哔哩 快手 百度贴吧 贴吧 今日头条 新浪网 新浪 腾讯网 网易 搜狐 推特 twitter x telegram youtube 百度 " +
  "热搜 流量 营销 投资 投资人 投资者 项目 项目方 言论 碰瓷 退款 负面评价 官司 起诉 诉讼 信任 成功 爱情 感情 婚姻 关系 财产 人设 形象 坏人 骗子 " +
  "诈骗 欺诈 传销 洗钱 冻结 崩盘 创业 创业者 艺术 游戏 价格 韭菜 割韭菜 收割 吐槽 批评 评论 回复 回应 话语 舆论 声誉 网暴 员工 博主 网友 粉丝 " +
  "前女友 女友 女的 男的 安全 安全感 价值 价值观 意义 反思 套路 现金 黄金 视频 短视频 直播 文章 长文 动态 社交媒体 币圈 币价 股价 虚拟货币 虚拟币 " +
  "加密货币 加密项目 加密 数字货币 区块链 稳定币 比特币 btc 以太坊 eth usdt 链上数据 ai 人工智能 中国 美国 香港 新加坡 北大 首富 富豪 炒作 争议 " +
  "隐私 风口 访谈 模仿 资本 财富 金钱 股市 股票 交易所"
).split(" "));

type Post = { title: string | null; summary: string | null };

export function eventEntities(summary: string | null | undefined): string[] {
  const list = /关键实体[:：]\s*(.+)/.exec(summary || "")?.[1] ?? "";
  return Array.from(new Set(list.split(/[、,，;；]/).map((e) => e.trim().toLowerCase())))
    .filter((e) => e.length >= 2 && e.length <= 24 && !e.startsWith("#") && !SUBJECT.test(e) && !GENERIC.has(e));
}

/** How strongly a post belongs to an event; 0 = a different event. */
export function eventMatch(post: Post, event: Post): number {
  const own = eventEntities(post.summary);
  const theirs = eventEntities(event.summary);
  const title = (post.title || "").toLowerCase();
  const eventTitle = (event.title || "").toLowerCase();
  const text = `${title} ${(post.summary || "").toLowerCase()}`;
  const shared = theirs.filter((e) => text.includes(e)).length;
  const inTitles = Array.from(new Set([...own, ...theirs])).filter((e) => title.includes(e) && eventTitle.includes(e)).length;
  if (shared < 2 && inTitles === 0) return 0;
  // A new legal or security matter gets its own line unless the posts clearly overlap.
  if (shared < 2) {
    const known = new Set(seriousTopics(event.title));
    if (seriousTopics(post.title).some((topic) => !known.has(topic))) return 0;
  }
  return shared + inTitles;
}

/** The open event a new alert belongs to; the newest wins a tie. Never blocks an alert: errors mean "new event". */
export async function findAlertEvent(post: Post): Promise<{ id: number; severity: string } | null> {
  try {
    if (eventEntities(post.summary).length === 0 && !post.title) return null;
    let best: { id: number; severity: string; score: number } | null = null;
    for (const event of await db.listOpenAlertEvents(EVENT_WINDOW_HOURS)) {
      const score = eventMatch(post, event);
      if (score > (best?.score ?? 0)) best = { id: event.id, severity: event.severity, score };
    }
    return best && { id: best.id, severity: best.severity };
  } catch (e: any) {
    log.warn(`Alert event lookup failed: ${String(e?.message || e).slice(0, 160)}`);
    return null;
  }
}
