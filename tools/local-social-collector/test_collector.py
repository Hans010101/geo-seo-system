"""Offline checks for the parsers: python3 -m pytest tools/local-social-collector (or run directly)."""
import datetime as dt
import importlib.util
import sys
import types
from pathlib import Path

# The parsers don't need Playwright/certifi; stub them so this runs with plain python3.
for name in ("playwright", "playwright.sync_api", "certifi"):
    sys.modules.setdefault(name, types.ModuleType(name))
sys.modules["playwright.sync_api"].sync_playwright = None
sys.modules["certifi"].where = lambda: None
spec = importlib.util.spec_from_file_location("collector", Path(__file__).with_name("collector.py"))
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)

NOW = dt.datetime(2026, 11, 8, 22, 0, tzinfo=c.BJ)
ms = lambda d: int(d.timestamp() * 1000)


def test_display_times():
    assert c.weibo_display_time("34分钟前", NOW) == ms(NOW - dt.timedelta(minutes=34))
    assert c.weibo_display_time("刚刚", NOW) == ms(NOW)
    assert c.weibo_display_time("今天21:06", NOW) == ms(NOW.replace(hour=21, minute=6))
    assert c.weibo_display_time("11月07日 20:13", NOW) == ms(dt.datetime(2026, 11, 7, 20, 13, tzinfo=c.BJ))
    assert c.weibo_display_time("2025年11月08日 20:13", NOW) == ms(dt.datetime(2025, 11, 8, 20, 13, tzinfo=c.BJ))
    jan = dt.datetime(2027, 1, 1, 8, 0, tzinfo=c.BJ)
    assert c.weibo_display_time("12月31日 23:50", jan) == ms(dt.datetime(2026, 12, 31, 23, 50, tzinfo=c.BJ))
    assert c.weibo_display_time("来自 iPhone", NOW) is None


def test_cards_to_posts():
    posts = c.weibo_cards_to_posts([
        {"mid": "5363087622539798", "time": "今天21:06", "user": "DeFi乔", "text": "孙宇晨亲自下场认领了一张床照 收起d", "quoted": ""},
        {"mid": "5363087622539798", "time": "今天21:06", "user": "dup", "text": "dup", "quoted": ""},
        {"mid": "x", "time": "今天21:06", "user": "bad", "text": "bad", "quoted": ""},
        {"mid": "5363075868003567", "time": "34分钟前", "user": "u", "text": "转发", "quoted": "原文 孙宇晨"},
    ], NOW)
    assert [p["url"] for p in posts] == ["https://m.weibo.cn/detail/5363087622539798", "https://m.weibo.cn/detail/5363075868003567"]
    assert posts[0]["text"] == "@DeFi乔：孙宇晨亲自下场认领了一张床照"
    assert posts[1]["text"].endswith("//转发：原文 孙宇晨")
    assert posts[0]["publishedAt"] == ms(NOW.replace(hour=21, minute=6))


def test_mentions():
    assert c.mentions("孙宇晨 HTX", "孙宇晨 回应 htx 传闻")
    assert not c.mentions("孙宇晨 HTX", "孙宇晨 回应传闻")
    assert c.mentions("Justin Sun", "justin sun said")


def test_bilibili_posts():
    posts = c.bili_posts([
        {"bvid": "BV1fnWn6QEh1", "pubdate": 1794135959, "title": '如何评价<em class="keyword">孙宇晨</em>', "author": "某UP", "description": "-"},
        {"bvid": "bad", "pubdate": 1, "title": "x"},
    ])
    assert posts == [{"url": "https://www.bilibili.com/video/BV1fnWn6QEh1", "title": "如何评价孙宇晨",
                      "text": "UP主 某UP：如何评价孙宇晨", "publishedAt": 1794135959000, "metrics": {"authorName": "某UP"}}]


def xhs_note(title, token="t"):
    return {"noteId": "a" * 24, "token": token, "title": title, "text": f"@u：{title}"}


def test_xhs_bodies_are_limited_to_related_notes():
    posts = [xhs_note("孙哥烧烤开业"), xhs_note("孙宇晨预言", token="")] + [xhs_note(f"孙宇晨 {i}") for i in range(7)]
    stats, waits = {}, []
    c.add_xhs_bodies(posts, stats, lambda *_: "正文", pause=waits.append)
    assert stats == {"bodyTried": 5, "bodies": 5} and len(waits) == 5 and min(waits) >= 4
    assert [p["text"].endswith("\n正文") for p in posts] == [False, False] + [True] * 5 + [False] * 2


def test_xhs_body_failure_keeps_the_title_and_a_block_stops():
    def flaky(note_id, token):
        raise TimeoutError("slow")
    post, stats = xhs_note("波场"), {}
    c.add_xhs_bodies([post], stats, flaky, pause=lambda _: None)
    assert post["text"] == "@u：波场" and stats["bodyErrors"] == ["slow"]

    calls = []
    def blocked(note_id, token):
        calls.append(note_id)
        raise c.NeedsUser("blocked")
    try:
        c.add_xhs_bodies([xhs_note("波场"), xhs_note("波场")], {}, blocked, pause=lambda _: None)
        assert False
    except c.NeedsUser:
        assert len(calls) == 1


def test_xhs_newest_first():
    notes = lambda *seconds: [{"noteId": f"{0x6b2c0000 + s:08x}" + "0" * 16} for s in seconds]
    assert c.xhs_newest_first(notes(90, 80, 70, 71, 60, 50, 40))
    assert not c.xhs_newest_first(notes(90, 10, 50, 5, 60, 1, 80))
    assert c.xhs_newest_first([])


def test_xhs_blocked_pages():
    site = "https://www.xiaohongshu.com"
    assert "安全验证" in c.xhs_blocked(site + "/website-login/captcha?x=1")
    assert "未登录" in c.xhs_blocked(site + "/website-login/error?redirectPath=/website-login/captcha")
    assert "限制" in c.xhs_blocked(site + "/explore/x", "检测到异常访问,为保障账号安全本次访问已被限制")
    assert c.xhs_blocked(site + "/404", "当前笔记暂时无法浏览") is None
    assert c.xhs_desc("看法#孙宇晨[话题]# #波场[话题]#") == "看法#孙宇晨  #波场"


def test_xhs_times_and_posts():
    assert c.xhs_time("3小时前", NOW) == ms(NOW - dt.timedelta(hours=3))
    assert c.xhs_time("昨天 21:05", NOW) == ms(dt.datetime(2026, 11, 7, 21, 5, tzinfo=c.BJ))
    assert c.xhs_time("2天前 上海", NOW) == ms(NOW - dt.timedelta(days=2, minutes=1))
    assert c.xhs_time("11-05", NOW) == ms(dt.datetime(2026, 11, 5, 12, tzinfo=c.BJ))
    payload = {"data": {"items": [
        {"id": "6720a1b2000000001b012345", "model_type": "note", "note_card": {
            "display_title": "孙宇晨又上热搜", "user": {"nickname": "小红"},
            "corner_tag_info": [{"type": "publish_time", "text": "5分钟前"}]}},
        {"id": "hot", "model_type": "hot_query"},
    ]}}
    posts = c.xhs_posts([payload], NOW)
    assert posts == [{"url": "https://www.xiaohongshu.com/explore/6720a1b2000000001b012345", "title": "孙宇晨又上热搜",
                      "text": "@小红：孙宇晨又上热搜", "publishedAt": ms(NOW - dt.timedelta(minutes=5)),
                      "metrics": {"authorName": "小红"}, "noteId": "6720a1b2000000001b012345", "token": ""}]
    assert c.xhs_guest_flag([{"data": {"guest": False}}]) is False
    assert c.xhs_guest_flag([]) is None



def test_percent_posts():
    items = [
        {"url": "https://www.douyin.com/share/video/7706063586551958793", "titleAll": "孙宇晨 北大学霸",
         "content": "孙宇晨 这世界既残酷也温柔", "pubTime": 1794207755000, "author": "可爱的广告君", "platform": "抖音",
         "docType": "short_video"},
        {"url": "http://mp.weixin.qq.com/s/abc", "title": "<em>波场</em>新动态", "content": "", "pubTime": 1794207000000,
         "author": "", "platform": None, "source": "微信", "docType": "weixin"},
        {"url": "https://www.douyin.com/share/video/7706063586551958793", "pubTime": 1794207755000},
        {"url": "ftp://x", "pubTime": 1},
        {"url": "https://www.toutiao.com/a1", "title": "火币", "content": "火币", "pubTime": "", "platform": "今日头条"},
        {"url": "https://www.example-news.cn/a.html", "title": "标题", "content": "正文", "pubTime": 1794200000000,
         "platform": "网易", "docType": "news", "forwardContent": "原文"},
    ]
    posts = c.percent_posts(items)
    assert [p["platform"] for p in posts] == ["douyin", "wechat", "web"]
    assert posts[0]["text"] == "【抖音】@可爱的广告君：孙宇晨 这世界既残酷也温柔"
    assert posts[1]["url"] == "https://mp.weixin.qq.com/s/abc" and posts[1]["title"] == "波场新动态"
    assert posts[1]["text"] == "【微信】波场新动态"
    assert posts[2]["text"].endswith("//转发：原文")


def test_geno_records():
    raw = [{"id": "01a1bdad-ad97-7206-9d9f-5f78289785da", "platform": "https://x.aliyuncs.com/static/images/doubao.png",
            "content": "回答", "intentType": 3, "brandMentioned": None, "brandRank": None, "brandSentiment": "negative",
            "competitors": [{"name": "以太坊"}, "Solana", 3], "referenceSources": [{"code": "百度百科"}, {"icon": "x"}],
            "referenceSourceCount": 23, "queryTime": "2026-11-09 08:20:38", "question": "波场TRON合规吗？"},
           {"id": "", "queryTime": "2026-11-09 08:20:38", "question": "q"},
           {"id": "x1", "queryTime": "bad", "question": "q"}]
    records = c.geno_records(raw)
    assert len(records) == 1
    r = records[0]
    assert r["platform"] == "doubao" and r["references"] == ["百度百科"] and r["referenceCount"] == 23
    assert r["competitors"] == ["以太坊", "Solana"] and r["sentiment"] == "negative"
    assert r["queryTime"] == ms(dt.datetime(2026, 11, 9, 8, 20, 38, tzinfo=c.BJ))



def test_market_rows():
    h = 3600_000
    t0 = 1793491200000  # whole hour
    assert c.kline_rows("TRX", [[t0, "0.317", "0", "0", "0.3165"], ["bad"], [t0 + h, "0", "0", "0", "0"]]) == [
        {"symbol": "TRX", "ts": t0, "price": 0.3165}]
    assert c.kline_rows("TRX", {"code": -1121}) == []
    rows = c.chart_rows("USDD", {"prices": [[t0 + 60_000, 0.998], [t0 + 50 * 60_000, 0.999], [t0 + h + 5, -1]],
                                 "market_caps": [[t0 + 50 * 60_000, 5e8]], "total_volumes": []})
    assert rows == [{"symbol": "USDD", "ts": t0, "price": 0.999, "marketCap": 5e8, "volume": None}]
    snap = c.snapshot_rows([{"id": "hyperliquid", "current_price": 74.1, "market_cap": 2.5e10, "total_volume": 3e8,
                             "last_updated": "2026-11-01T00:42:10.000Z"}, {"id": "shiba-inu", "current_price": 1,
                             "last_updated": "2026-11-01T00:42:10.000Z"}])
    assert snap == [{"symbol": "HYPE", "ts": t0, "price": 74.1, "marketCap": 2.5e10, "volume": 3e8}]



def test_metrics_from_sources():
    mblog = {"id": "5369881472009817", "text": "孙宇晨：有人质疑我的财富量级", "created_at": "Fri Nov 27 15:00:00 +0800 2026",
             "attitudes_count": 75, "comments_count": 14, "reposts_count": 12,
             "user": {"screen_name": "丰塞卡go特", "followers_count": "2.4万", "verified": True, "verified_type": 3}}
    post = c.weibo_posts({"ok": 1, "data": {"cards": [{"mblog": mblog}]}})[0]
    assert post["metrics"] == {"authorName": "丰塞卡go特", "authorFollowers": "2.4万", "authorVerified": "org",
                               "likeCount": 75, "commentCount": 14, "shareCount": 12}
    assert c.weibo_act_counts(["收藏", "转发 12", "评论", "赞 1.2万"]) == {"shareCount": "12", "commentCount": 0, "likeCount": "1.2万"}
    item = {"url": "https://m.weibo.cn/detail/1", "pubTime": 1795763870000, "content": "孙宇晨 测试", "author": "蒲欣然r",
            "platform": "微博", "fansCount": 11831, "verified": "个人认证", "likeCount": 0, "replyCount": 3,
            "repostCount": 1, "similarityNumber": 4}
    assert c.percent_posts([item])[0]["metrics"] == {"authorName": "蒲欣然r", "authorFollowers": 11831, "authorVerified": "person",
                                                     "likeCount": 0, "commentCount": 3, "shareCount": 1, "vendorSimilar": 4}
    assert c.percent_verified("机构认证") == "org" and c.percent_verified("未认证") is None
    video = {"bvid": "BV1bMtP6hE6S", "pubdate": 1787910984, "title": "孙宇晨", "author": "福睿达-Fred", "play": 718971, "like": 9236, "review": 919}
    assert c.bili_posts([video])[0]["metrics"] == {"authorName": "福睿达-Fred", "viewCount": 718971, "likeCount": 9236, "commentCount": 919}
    assert c.metrics_of(authorName="", likeCount=None) is None

def test_deliver_keeps_unfinished_posts():
    import sqlite3
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE sent (urlHash TEXT PRIMARY KEY, platform TEXT, url TEXT, status TEXT, at INTEGER)")
    posts = [{"url": f"https://example.com/{n}", "title": "t", "text": "x", "publishedAt": 1} for n in range(3)]
    replies = [(200, {"status": "inserted"}), (200, {"replay": True, "status": "processing"}), (500, {"status": "retry"}),
               (200, {"status": "inserted"}), (200, {"status": "filtered_or_duplicate"})]
    original, c.post_json = c.post_json, lambda *_: replies.pop(0)
    try:
        first = {"sent": 0, "outcomes": {}, "errors": []}
        c.deliver({}, db, "percent", posts, first)
        assert (first["sent"], first["unsent"], first["errors"]) == (1, 2, ["ingest HTTP 500"])
        second = {"sent": 0, "outcomes": {}, "errors": []}
        c.deliver({}, db, "percent", posts, second)  # only the two unfinished posts go out again
        assert second["sent"] == 2 and "unsent" not in second and not replies
    finally:
        c.post_json = original


def test_industry_feed_parsing():
    import industry
    xml = """<rss><channel><item><title><![CDATA[ Tether 冻结 2100 万枚 USDT ]]></title>
    <link>https://www.chaincatcher.com/article/1</link><pubDate>Wed, 11 Nov 2026 02:47:53 +0100</pubDate>
    <description><![CDATA[<p>Tether &amp; 执法机构</p>]]></description></item>
    <item><title>no date</title><link>https://x.test/2</link></item></channel></rss>"""
    items = industry.parse_feed("chaincatcher", xml)
    assert items == [{"source": "chaincatcher", "url": "https://www.chaincatcher.com/article/1", "title": "Tether 冻结 2100 万枚 USDT",
                      "excerpt": "Tether & 执法机构", "publishedAt": 1794361673000}]


def test_industry_yahoo_rows_whole_hours():
    import industry
    payload = {"chart": {"result": [{"timestamp": [1794321000, 1794324600, 1794328200],
                                     "indicators": {"quote": [{"close": [4.91, None, 4.95]}]}}]}}
    rows = industry.yahoo_rows("US10Y", payload)
    assert [r["ts"] % 3600_000 for r in rows] == [0, 0]
    assert [r["price"] for r in rows] == [4.91, 4.95]


def test_industry_binance_items():
    import industry
    payload = {"data": {"catalogs": [{"catalogId": 48, "articles": [{"code": "abc", "title": "Binance Will List X", "releaseDate": 1794300000000}]},
                                     {"catalogId": 51, "articles": [{"code": "api", "title": "API update", "releaseDate": 1794300000000}]}]}}
    assert industry.binance_items(payload) == [{"source": "binance", "url": "https://www.binance.com/zh-CN/support/announcement/detail/abc",
                                                "title": "[币安上币] Binance Will List X", "excerpt": "", "publishedAt": 1794300000000}]


def test_industry_telegram_parsing():
    import industry
    page = """<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message_text js-message_text" dir="auto">
    WLFI Plunges Over 59% &#036;6.3B<br/><br/>According to Binance market data, WLFI fell. — <a href="https://wublockchain.xyz/news/news-21830" target="_blank">Link</a></div>
    <a class="tgme_widget_message_date" href="https://t.me/wublockchainenglish/26981"><time datetime="2026-11-28T06:15:43+00:00" class="time">06:15</time></a></div>
    <div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message_text js-message_text" dir="auto">Short note only</div>
    <a class="tgme_widget_message_date" href="https://t.me/wublockchainenglish/26982"><time datetime="2026-11-28T07:12:16+00:00" class="time">07:12</time></a></div>
    <div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message_photo"></div>
    <a class="tgme_widget_message_date" href="https://t.me/wublockchainenglish/26983"><time datetime="2026-11-28T07:20:00+00:00"></time></a></div>"""
    assert industry.parse_telegram("wublock", page) == [
        {"source": "wublock", "url": "https://wublockchain.xyz/news/news-21830", "title": "WLFI Plunges Over 59% $6.3B",
         "excerpt": "According to Binance market data, WLFI fell.", "publishedAt": 1795846543000},
        {"source": "wublock", "url": "https://t.me/wublockchainenglish/26982", "title": "Short note only",
         "excerpt": "", "publishedAt": 1795849936000},
    ]


def test_slow_platforms_rest_between_rounds():
    at = lambda hour: int(dt.datetime(2027, 1, 1, hour, 5, tzinfo=c.BJ).timestamp() * 1000)
    assert c.due_later(at(9)) == () and c.due_later(at(3)) == ()
    assert set(c.due_later(at(10))) == set(c.due_later(at(23))) == {"xiaohongshu", "genoptima"}


def test_topic_searches():
    """New words first; what was found is filed and, when recent, also sent to the general feed; a refused batch is tried again."""
    import sqlite3
    assert c.next_queries(["a", "b", "c"], {"a": 5, "b": 3}, 2) == ["c", "b"]
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE sent (urlHash TEXT PRIMARY KEY, platform TEXT, url TEXT, status TEXT, at INTEGER)")
    now = 1_798_780_000_000
    post = lambda n, hours, text: {"url": f"https://m.weibo.cn/detail/{n}", "title": text, "text": text, "publishedAt": now - hours * 3600_000}
    found = {"孙割 讨好人格": [post(1, 2, "学习孙割，不做讨好人格"), post(2, 60, "孙割 不做讨好人格"), post(3, 2, "今天不做讨好人格"), post(4, 200, "孙割 讨好人格")],
             "孙哥 讨好人格": [post(5, 1, "学习孙哥，不做讨好人格")]}
    calls, asked = [], []

    def reply(cfg, path, body):
        calls.append((path, body))
        if path == "/special/posts":
            return (500, {}) if "孙哥" in body["posts"][0]["text"] else (200, {"added": {"t": 2}})
        return 200, {"status": "inserted"}

    def search(query, since):
        asked.append((query, since))
        return found[query]
    saved = c.post_json, c.time.sleep
    try:
        c.post_json, c.time.sleep = reply, lambda _: None
        state = {"topicSearched": {"tieba": {"x": 1}, "weibo": {"孙哥 讨好人格": now - 7200_000, "已归档": 1}}}
        stats = c.collect_topics({}, db, state, now, "weibo", list(found), search)
    finally:
        c.post_json, c.time.sleep = saved
    assert asked == [("孙割 讨好人格", now - c.TOPIC_WINDOW_MS), ("孙哥 讨好人格", now - 3 * 3600_000)]
    assert [p["url"][-1] for p in calls[0][1]["posts"]] == ["1", "2"]
    assert [b["url"][-1] for path, b in calls if path == "/ingest"] == ["1"]
    assert stats["filed"] == 2 and len(stats["errors"]) == 1
    assert state["topicSearched"] == {"tieba": {"x": 1}, "weibo": {"孙割 讨好人格": now, "孙哥 讨好人格": now - 7200_000}}


def test_topic_floor():
    """Posts from before a search's floor are not filed."""
    now = 1_798_780_000_000
    posts = [{"url": f"https://tieba.baidu.com/p/{n}", "title": "孙割 不做讨好人格", "text": "孙割 不做讨好人格的帖子", "publishedAt": at} for n, at in ((1, now - 7200_000), (2, now - 60_000))]
    filed, saved = [], (c.post_json, c.time.sleep, c.deliver)
    try:
        c.post_json, c.time.sleep, c.deliver = (lambda cfg, path, body: (filed.extend(p["url"][-1] for p in body["posts"]), (200, {"added": {}}))[1]), lambda _: None, lambda *a: None
        c.collect_topics({}, None, {"topicFloor": {"tieba": {"孙割 讨好人格": now - 3600_000}}}, now, "tieba", ["孙割 讨好人格"], lambda q, s: posts)
        assert filed == ["2"]
    finally:
        c.post_json, c.time.sleep, c.deliver = saved


def test_topic_search_reads_few_notes():
    """小红书 results are titles: a few related notes are opened for the topic's words, each once, and a security check stops it."""
    now = 1_798_780_000_000
    note = lambda n, title: {"url": f"https://www.xiaohongshu.com/explore/{n}", "title": title, "text": title, "publishedAt": now - 3600_000, "noteId": n, "token": "t"}
    notes = [note("a", "孙割 语录"), note("b", "学习孙割，不做讨好人格"), note("c", "无关的笔记"), note("d", "孙割 又来"), note("e", "孙割 三"), note("f", "孙割 四")]
    filed, opened = [], []
    saved = c.post_json, c.time.sleep, c.deliver
    try:
        c.post_json, c.time.sleep, c.deliver = (lambda cfg, path, body: (filed.extend(p["url"][-1] for p in body["posts"]), (200, {"added": {}}))[1]), lambda _: None, lambda *a: None
        state = {}
        run = lambda at, body: c.collect_topics({}, None, state, at, "xiaohongshu", ["孙割 讨好人格"], lambda q, s: [dict(n) for n in notes], False, body)
        run(now, lambda n, token: opened.append(n) or "学习孙割，不做讨好人格")
        assert opened == ["a", "d", "e"] and filed == ["a", "b", "d", "e"]

        def wall(n, token):
            raise c.NeedsUser("小红书要求安全验证")
        stats = run(now + 7200_000, wall)
        assert stats["errors"] and state["xhsBodyPausedUntil"] > now and state["topicSearched"]["xiaohongshu"]["孙割 讨好人格"] == now
    finally:
        c.post_json, c.time.sleep, c.deliver = saved


def test_topics_from_percent():
    """Every 百分点 post with a topic's words goes to the topics, whatever its mood; the platform's label does not count as a word."""
    now = 1_798_780_000_000
    rules = [[["孙割", "孙宇晨"], ["微信", "腾讯"]]]
    item = lambda n, label, text: {"url": f"https://www.douyin.com/share/video/{n}", "title": text, "content": text, "platform": label, "pubTime": str(now - 1000)}
    windows, sent = [], []
    saved = c.percent_query, c.post_json
    try:
        def query(page, base, start, end, sensitive, offset=0, limit=500):
            windows.append((start, end, sensitive))
            return {"monitorLists": [item(1, "抖音", "孙宇晨说微信长不了"), item(2, "微信", "孙宇晨的新年计划"), item(3, "抖音", "微信更新了新功能"),
                                     {**item(4, "网页", "孙宇晨上太空了"), "author": "腾讯视频"}]} if end == now else {}
        c.percent_query = query
        c.post_json = lambda cfg, path, body: (sent.extend(body["posts"]), (200, {"added": {"t": 1}}))[1]
        state = {}
        assert c.topics_from_percent({}, None, {}, state, now, rules, False) == {"topicSeen": 4, "topicHits": 1, "filed": 1}
        assert [(p["url"][-1], p["platform"], p["channel"]) for p in sent] == [("1", "douyin", "percent")]
        assert len(windows) == 7 and not any(w[2] for w in windows) and windows[-1][0] == now - c.TOPIC_WINDOW_MS
        windows.clear()
        c.topics_from_percent({}, None, {}, state, now + 3600_000, rules, False)
        assert len(windows) == 2 and windows[-1][0] == now + 3600_000 - c.WINDOW_MS
        sent.clear()
        c.percent_query = lambda page, base, start, end, sensitive, offset=0, limit=500: {"monitorLists": [
            {**item(7, "微信", "孙宇晨说微信长不了，迟到的"), "pubTime": str(now - 5 * 3600_000), "createTime": str(now + 1000)},
            {**item(8, "微信", "孙宇晨说微信长不了，旧的"), "pubTime": str(now - 5 * 3600_000), "createTime": str(now - 4 * 3600_000)}]} if end == now + 3600_000 else {}
        c.topics_from_percent({}, None, {}, state, now + 3600_000, rules, False)
        assert [p["url"][-1] for p in sent] == ["7"]  # published hours ago, but 百分点 has only just stored it
        c.percent_query = query
        windows.clear()
        c.topics_from_percent({}, None, {}, state, now + 3600_000, rules + [[["btw"]]], False)
        assert len(windows) == 7  # a new topic looks back again
        sent.clear()
        c.percent_query = lambda page, base, start, end, sensitive, offset=0, limit=500: {"monitorLists": [
            {**item(5, "抖音", "孙宇晨又说微信长不了"), "pubTime": str(now - 2 * 86400_000)}, {**item(6, "抖音", "BTW 解锁暴跌的消息"), "pubTime": str(now - 2 * 86400_000)}]} if end == now + 3600_000 else {}
        state = {"percentTopics": {c.rule_key(rules[0]): now}}
        c.topics_from_percent({}, None, {}, state, now + 3600_000, rules + [[["btw"]]], False)
        assert [p["url"][-1] for p in sent] == ["6"]  # but the old posts of the other topics stay out
        assert len(state["percentTopics"]) == 2
    finally:
        c.percent_query, c.post_json = saved


def test_percent_feed_takes_late_posts():
    """The general feed goes by the time 百分点 stored a post, not by when it was published."""
    now = 1_798_780_000_000
    item = lambda n, published, stored: {"url": f"https://mp.weixin.qq.com/s/{n}", "title": "孙宇晨", "content": "孙宇晨的文章", "platform": "微信",
                                         "pubTime": str(published), "createTime": str(stored)}
    got, windows = [], []
    saved = c.percent_session, c.percent_list, c.deliver, c.percent_day_stats, c.post_json
    try:
        c.percent_session, c.percent_day_stats = lambda page: {}, lambda *a: {"sensitiveByPlatform": {}, "complete": False}
        c.percent_list = lambda page, base, start, end, sensitive=True: (windows.append(start), [
            item("late", now - 9 * 3600_000, now - 600_000), item("old", now - 9 * 3600_000, now - 8 * 3600_000)])[1]
        c.deliver, c.post_json = lambda cfg, db, platform, posts, stats: got.extend(p["url"][-4:] for p in posts), lambda *a: (200, {})
        c.collect_percent(None, {}, None, {"percentSuccessAt": now - 3600_000}, now, False)
        assert got == ["late"] and windows[0] == now - c.WINDOW_MS + 3600_000
    finally:
        c.percent_session, c.percent_list, c.deliver, c.percent_day_stats, c.post_json = saved


def test_records_from_percent():
    """百分点's record is photographed only for exactly the same post; a post it lacks is looked up again hours later."""
    now = 1_798_780_000_000
    assert c.same_post("https://mp.weixin.qq.com/s?__biz=a%3D%3D&idx=1&mid=22&sn=abc") == c.same_post("http://mp.weixin.qq.com/s?__biz=a==&mid=22&idx=1&sn=abc&scene=1")
    assert c.same_post("https://xiaohongshu.com/explore/6b34f6ff000000000202d75f") == "6b34f6ff000000000202d75f"
    assert c.same_post("https://haokan.baidu.com/v?vid=5065830290599549408") != c.same_post("https://haokan.baidu.com/v?vid=5065830290599549409")
    assert c.same_post("https://channels.weixin.qq.com/web/pages/feed?feedID=export/UzFfBgAAxJaoSBplI0LKkszT4DCL_Q") == c.same_post(
        "https://channels.weixin.qq.com/mobile/commonFinderJsApi.html?api=openFinderView&extInfo=%7B%22feedID%22%3A+%22export%2FUzFfBgAAxJaoSBplI0LKkszT4DCL_Q%22%7D")
    assert c.longest_run("@某人: 孙宇晨，曾颖的七年账") == "曾颖的七年账"
    post = lambda n, platform="微信公众号", author=None: {"url": f"https://mp.weixin.qq.com/s?__biz=a&mid=1&sn={n}", "title": "孙宇晨的事", "author": author, "platform": platform, "publishedAt": now}
    record = lambda n: {"url": f"http://mp.weixin.qq.com/s?__biz=a&sn={n}&mid=1", "docId": n, "pubTime": str(now), "nodeId": 1}

    class Page:
        opened = []
        def goto(self, url, **_): self.opened.append(url)
        def wait_for_selector(self, *_, **__): pass
        def wait_for_timeout(self, _): pass
    asked, sent = [], []
    saved = c.missing_shots, c.percent_query, c.card_picture, c.send_picture
    try:
        c.missing_shots = lambda cfg: [post("x1"), post("x2", author="张三（粉丝3万）"), post("x3"), post("x4", "X")]

        def query(page, body, start, end, sensitive, offset=0, limit=500):
            scope = body["searchScope"]
            asked.append((scope["type"], scope["text"]))
            return {"monitorLists": [record("x1"), record("copy")] if scope["type"] == "title" else [record("x2")]}
        c.percent_query, c.card_picture = query, lambda page, selector: b"jpeg"
        c.send_picture = lambda cfg, url, status, image: sent.append((url[-2:], status)) or 200
        state = {}
        assert c.records_from_percent({}, Page(), {}, state, now) == {"records": 2, "recordsTried": 3, "recordsLeft": 2}
        assert sent == [("x1", "record"), ("x2", "record")] and ("author", "张三") in asked and "docId=x2" in Page.opened[1]
        assert [u[-2:] for u in state["recordMisses"]] == ["x3"]
        c.missing_shots = lambda cfg: [post("x3")]
        assert c.records_from_percent({}, Page(), {}, state, now + 3600_000)["recordsTried"] == 0
        assert c.records_from_percent({}, Page(), {}, state, now + 13 * 3600_000)["recordsTried"] == 1
    finally:
        c.missing_shots, c.percent_query, c.card_picture, c.send_picture = saved


def test_xhs_pictures():
    """小红书 notes 百分点 lacks: two a round, each tried once in two days."""
    now = 1_798_780_000_000
    url = lambda n: f"https://xiaohongshu.com/explore/{n * 24}"
    sent, searched = [], []
    saved = c.missing_shots, c.search_xhs, c.xhs_note_body, c.card_picture, c.send_picture, c.time.sleep
    try:
        c.missing_shots = lambda cfg: [{"url": url(n), "title": "孙宇晨", "platform": "小红书"} for n in "abcd"]
        c.search_xhs = lambda page, text: searched.append(text) or [{"noteId": "a" * 24, "token": "t"}]
        c.xhs_note_body, c.card_picture, c.time.sleep = lambda *a: "正文", lambda *a: b"jpeg", lambda _: None
        c.send_picture = lambda cfg, u, status, image: sent.append((u, status)) or 200
        state = {"recordMisses": {url(n): now for n in "abc"}}
        assert c.xhs_pictures({}, None, state, now) == {"found": 1, "shots": 1, "errors": []}
        assert sent == [(url("a"), "ok")] and len(searched) == 2
        c.xhs_pictures({}, None, state, now + 7200_000)
        assert len(searched) == 3  # only c is left; d was not looked up in 百分点 yet
    finally:
        c.missing_shots, c.search_xhs, c.xhs_note_body, c.card_picture, c.send_picture, c.time.sleep = saved


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
    print("ok")
