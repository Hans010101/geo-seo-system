import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({
  listOpenAlertEvents: vi.fn(), createAlert: vi.fn(), raiseAlertEvent: vi.fn(), getSysConfig: vi.fn(),
  findRecentAlertByDedupKey: vi.fn(), getMonitorSourceRuleByDomain: vi.fn(),
}));
const push = vi.hoisted(() => ({ sendEmailAlert: vi.fn() }));
vi.mock("../db", () => dbMocks);
vi.mock("../_core/notification", () => ({ dispatchNotification: vi.fn() }));
vi.mock("./email-alert", () => ({ sendEmailAlert: push.sendEmailAlert, buildAlertEmailHtml: () => "" }));
vi.mock("./penetration", () => ({
  CITATION_WINDOW_DAYS: 30, getSourcePenetration: vi.fn(async () => []),
  getDomainAiCitation: vi.fn(async () => ({ aiPlatforms: 0, platformList: [], citationCount: 0, domain: "", matchLevel: "domain" })),
}));

import { eventEntities, eventMatch, findAlertEvent } from "./alert-event";
import { dispatchHighThreatAlert } from "./notify";

const post = (title: string, entities: string) => ({ title, summary: `摘要。\n关键实体: ${entities}` });
const bank = post("孙宇晨又在X上整活了，竟敢碰瓷招商银行", "孙宇晨、招商银行、社交媒体");

describe("eventMatch", () => {
  it("ignores the monitored subjects and words that name no event", () => {
    expect(eventEntities(bank.summary)).toEqual(["招商银行"]);
    expect(eventEntities("没有实体")).toEqual([]);
    expect(eventMatch(post("孙宇晨割韭菜", "孙宇晨、割韭菜"), post("孙宇晨又割韭菜", "孙宇晨、割韭菜、安全"))).toBe(0);
  });

  it("joins posts that name the same thing in the title or share two entities", () => {
    expect(eventMatch(post("老百姓信招商银行是因为能取出钱", "孙宇晨、招商银行"), bank)).toBeGreaterThan(0);
    expect(eventMatch(post("Justin Sun refiles lawsuit", "WLFI、加州州法院"), post("孙宇晨重新起诉", "wlfi、加州州法院"))).toBeGreaterThan(0);
    expect(eventMatch(post("孙宇晨碰瓷京东", "京东、沉默"), bank)).toBe(0);
  });

  it("keeps a new legal matter apart from gossip about the same person", () => {
    const gossip = post("曾颖吐槽孙宇晨", "孙宇晨、曾颖");
    expect(eventMatch(post("曾颖：孙宇晨涉嫌非法集资、洗钱", "孙宇晨、曾颖"), gossip)).toBe(0);
    expect(eventMatch(post("孙宇晨劝曾颖删帖", "孙宇晨、曾颖"), gossip)).toBeGreaterThan(0);
  });
});

describe("merging alerts", () => {
  const alert = (threatLevel: string) => ({
    url: "https://weibo.com/1", urlHash: "h", domain: "weibo.com", sentimentScore: 1, threatLevel, ...bank,
  });
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.createAlert.mockResolvedValue(50);
    dbMocks.getSysConfig.mockResolvedValue(null);
    push.sendEmailAlert.mockResolvedValue({ sent: true });
    dbMocks.listOpenAlertEvents.mockResolvedValue([{ id: 7, severity: "medium", ...bank }]);
  });

  it("files a further ordinary post under the event without another message", async () => {
    await dispatchHighThreatAlert(alert("medium"), { deliveryEnabledOverride: true });
    expect(dbMocks.createAlert.mock.calls[0][0].eventId).toBe(7);
    expect(push.sendEmailAlert).not.toHaveBeenCalled();
  });

  it("still announces a serious post and raises the event", async () => {
    await dispatchHighThreatAlert(alert("high"), { deliveryEnabledOverride: true });
    expect(dbMocks.raiseAlertEvent).toHaveBeenCalledWith(7, "critical", expect.stringContaining("招商银行"));
    expect(push.sendEmailAlert).toHaveBeenCalledTimes(1);
  });

  it("names the raised level in the subject when reach made a medium post serious", async () => {
    await dispatchHighThreatAlert({ ...alert("medium"), spread: { authorFollowers: 593_000 } as any }, { deliveryEnabledOverride: true, pushMinSeverity: "high" });
    expect(push.sendEmailAlert.mock.calls[0][0]).toContain("【负面舆情·预警高】");
  });

  it("opens an event for the first post, and when the lookup fails", async () => {
    dbMocks.listOpenAlertEvents.mockResolvedValue([]);
    await dispatchHighThreatAlert(alert("medium"), { deliveryEnabledOverride: true });
    expect(dbMocks.createAlert.mock.calls[0][0].eventId).toBeNull();
    expect(push.sendEmailAlert).toHaveBeenCalledTimes(1);
    dbMocks.listOpenAlertEvents.mockRejectedValue(new Error("d1"));
    expect(await findAlertEvent(bank)).toBeNull();
  });
});
