#!/usr/bin/env python3
"""TRON GEO local collector for the always-on Mac: Weibo, Tieba, Bilibili and Xiaohongshu searches,
plus two vendor systems the team subscribes to (百分点 Mediaforce sentiment, 智推时代 GenOptima GEO).

Runs a plain headless Google Chrome with its own profile (logged in to Weibo and Xiaohongshu once
by QR scan; Bilibili and Tieba need no login),
searches each keyword for the newest posts and forwards those published in the last 48 hours to
the geo-agent-reach-pilot ingest worker, which runs them through the normal monitor pipeline
(dedup, relevance, AI analysis, alerts). Each run also posts a heartbeat that the cron worker
turns into an outage alert when a platform stays silent.

百分点 sensitive posts go through the same /ingest pipeline (plus a daily totals snapshot);
GenOptima AI answers are mirrored as-is to /external-geo. Both are read with the user's own login,
through the requests their web pages already make; no credential is stored by this script.

Commands:
  collector.py run              one collection run (launchd: hourly 7-23, then 1/3/5 o'clock)
  collector.py login weibo      open a visible Chrome window and wait for a QR-code login
  collector.py login xiaohongshu
  collector.py login percent    百分点 Mediaforce (WeChat QR / SMS code, entered by the user).
                                The account is shared: a login elsewhere signs this one out, so
                                it needs logging in again every few days unless it gets its own account.
  collector.py login genoptima  智推时代 GenOptima (SMS code, entered by the user)
  collector.py login-browser    plain Chrome with all login pages (GenOptima's slider rejects automated windows)
  collector.py status           show the last run and the Weibo login state

It never solves CAPTCHAs or security checks: when a platform shows one, the run records the
error for that platform and moves on.
"""
import argparse
import datetime as dt
import fcntl
import hashlib
import html
import json
import random
import re
import sqlite3
import ssl
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import certifi
from playwright.sync_api import sync_playwright

ROOT = Path.home() / "Library/Application Support/TronGeo/local-social-collector"
PROFILE = ROOT / "chrome-profile"
KEYWORDS = ("孙宇晨", "波场", "TRON", "Justin Sun", "孙哥", "孙割", "孙宇晨 火币", "孙宇晨 HTX")
TIEBA_KEYWORDS = ("孙宇晨", "波场", "孙割", "孙宇晨 HTX")
BILI_KEYWORDS = tuple(k for k in KEYWORDS if k != "TRON")  # on Bilibili "TRON" is mostly e-tron/M-Tron noise
XHS_KEYWORDS = ("孙宇晨", "波场", "孙哥", "孙割", "Justin Sun")  # fewer searches on the strictest site
# Hourly rounds leave these two alone in between: 小红书 is the strictest site, GenOptima delivers a few batches a day.
SLOW_PLATFORMS = ("xiaohongshu", "genoptima")
SLOW_HOURS = (3, 9, 11, 13, 15, 17, 19, 21)
XHS_BODIES_PER_RUN = 5  # note pages opened per round; searches only return titles
XHS_BODY_TERMS = ("孙宇晨", "波场", "孙割", "Justin Sun", "TRON")  # "孙哥" alone is mostly someone else
XHS_BODY_PAUSE_MS = 24 * 3600_000  # after a security check, titles only for a day
WINDOW_MS = 48 * 3600_000
# Searches with the 专项处置 topics' own words per round and site, longest-waiting first; about 4 minutes together.
TOPIC_SEARCHES = {"weibo": 15, "tieba": 6, "bilibili": 6, "xiaohongshu": 3}
TOPIC_NAMES = {"weibo": "微博", "tieba": "贴吧", "bilibili": "B站", "xiaohongshu": "小红书"}
XHS_TOPIC_BODIES = 3  # note pages opened per round because the words may stand in the body
TOPIC_WINDOW_MS = 7 * 24 * 3600_000  # a topic looks back this far
WEIBO_MAX_PAGES = 4  # newest-first pages per keyword; enough to cover the 21:00→03:00→09:00 gaps
BILI_MAX_PAGES = 2
STATE = ROOT / "state.json"
BJ = dt.timezone(dt.timedelta(hours=8))
SSL_CONTEXT = ssl.create_default_context(cafile=certifi.where())
sys.path.insert(0, str(Path(__file__).resolve().parent))
import industry  # noqa: E402  (lives next to this file)
WEIBO_LOGIN_URL = "https://passport.weibo.com/sso/signin?entry=miniblog&source=miniblog&url=https%3A%2F%2Fweibo.com%2F"


VENDORS = ("percent", "genoptima")


class NeedsUser(Exception):
    """The platform wants a login or a human check; record it and skip the platform."""


def now_ms():
    return int(time.time() * 1000)


def log(event, **fields):
    line = json.dumps({"at": dt.datetime.now(BJ).isoformat(timespec="seconds"), "event": event, **fields}, ensure_ascii=False)
    print(line, flush=True)


def config():
    data = json.loads((ROOT / "config.json").read_text())
    if not data.get("endpoint") or not data.get("token"):
        raise SystemExit("config.json needs endpoint and token")
    return data


def strip_html(text):
    text = re.sub(r"<br\s*/?>", "\n", text or "", flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    return re.sub(r"[ \t ]+", " ", html.unescape(text)).strip()


def metrics_of(**fields):
    """Engagement/author fields for the ingest worker; drops empty values (the worker re-validates)."""
    out = {k: v for k, v in fields.items() if v not in (None, "", [], {})}
    return out or None


def weibo_verified(user):
    """Weibo verified_type: 0 = 个人认证 (orange V), 1-7 = 机构 (blue V), 200+ = 达人 (personal)."""
    if not user.get("verified"):
        return None
    vt = user.get("verified_type")
    return "person" if vt in (0, None) or (isinstance(vt, int) and vt >= 200) else "org"


def title_of(text, limit=60):
    first = next((line.strip() for line in text.splitlines() if line.strip()), text.strip())
    return first[:limit] + ("…" if len(first) > limit else "")


# ---------------------------------------------------------------- Weibo
def weibo_time(value):
    """m.weibo.cn created_at, e.g. 'Sat Nov 08 20:13:00 +0800 2026'."""
    try:
        return int(dt.datetime.strptime(value, "%a %b %d %H:%M:%S %z %Y").timestamp() * 1000)
    except (TypeError, ValueError):
        return None


def weibo_posts(payload):
    if not isinstance(payload, dict) or payload.get("ok") != 1:
        raise NeedsUser(f"微博接口未返回数据（ok={payload.get('ok') if isinstance(payload, dict) else '?'}），可能需要重新登录")
    cards = []
    for card in (payload.get("data") or {}).get("cards") or []:
        cards.append(card)
        cards.extend(card.get("card_group") or [])
    posts = []
    for card in cards:
        mblog = card.get("mblog") if isinstance(card, dict) else None
        if not mblog or not mblog.get("id"):
            continue
        text = strip_html(mblog.get("text"))
        retweet = mblog.get("retweeted_status") or {}
        if retweet.get("text"):
            text = f"{text}\n//转发：{strip_html(retweet.get('text'))}"
        profile = mblog.get("user") or {}
        user = profile.get("screen_name") or ""
        posts.append({
            "url": f"https://m.weibo.cn/detail/{mblog['id']}",
            "title": title_of(text) or f"{user} 的微博",
            "text": (f"@{user}：" if user else "") + text,
            "publishedAt": weibo_time(mblog.get("created_at")),
            "metrics": metrics_of(
                authorName=user, authorFollowers=profile.get("followers_count"), authorVerified=weibo_verified(profile),
                likeCount=mblog.get("attitudes_count"), commentCount=mblog.get("comments_count"),
                shareCount=mblog.get("reposts_count")),
        })
    return posts


WEIBO_REALTIME = "https://s.weibo.com/realtime?q={}&rd=realtime&tw=realtime&Refer=weibo_realtime&page={}"
WEIBO_CARDS_JS = """() => Array.from(document.querySelectorAll('div.card-wrap[mid]')).map(card => {
  const from = card.querySelector('div.from a[href*="weibo.com/"]') || card.querySelector('div.from a');
  const full = card.querySelector('p.txt[node-type="feed_list_content_full"]');
  const txt = full || card.querySelector('p.txt[node-type="feed_list_content"]') || card.querySelector('p.txt');
  const quoted = card.querySelector('div.card-comment p.txt');
  const act = Array.from(card.querySelectorAll('div.card-act li')).map(li => li.innerText.replace(/\\s+/g, ' ').trim());
  return { mid: card.getAttribute('mid'), time: from ? from.textContent.trim() : '',
           user: (card.querySelector('a.name') || {}).textContent || '',
           text: txt ? txt.innerText.trim() : '', quoted: quoted ? quoted.innerText.trim() : '', act };
})"""


def weibo_display_time(text, now=None):
    """Desktop search times: 刚刚 / 5秒前 / 34分钟前 / 今天21:06 / 11月08日 20:13 / 2025年11月08日 20:13."""
    now = now or dt.datetime.now(BJ)
    text = (text or "").strip()
    m = re.match(r"(\d+)\s*(秒|分钟)前", text)
    if text.startswith("刚刚"):
        return int(now.timestamp() * 1000)
    if m:
        delta = dt.timedelta(seconds=int(m.group(1))) if m.group(2) == "秒" else dt.timedelta(minutes=int(m.group(1)))
        return int((now - delta).timestamp() * 1000)
    m = re.match(r"今天\s*(\d{1,2}):(\d{2})", text)
    if m:
        return int(now.replace(hour=int(m.group(1)), minute=int(m.group(2)), second=0, microsecond=0).timestamp() * 1000)
    m = re.match(r"(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})", text)
    if m:
        year = int(m.group(1) or now.year)
        stamp = dt.datetime(year, int(m.group(2)), int(m.group(3)), int(m.group(4)), int(m.group(5)), tzinfo=BJ)
        if not m.group(1) and stamp > now + dt.timedelta(days=1):
            stamp = stamp.replace(year=year - 1)  # "12月31日" seen in early January
        return int(stamp.timestamp() * 1000)
    return None


def weibo_act_counts(act):
    """Desktop card footer ['转发 12', '评论 3', '赞 1.2万'] → counts; a bare label means 0."""
    out = {}
    for label, key in (("转发", "shareCount"), ("评论", "commentCount"), ("赞", "likeCount")):
        for item in act or []:
            if label in item:
                m = re.search(r"(\d+(?:\.\d+)?万?)", item)
                out[key] = m.group(1) if m else 0
                break
    return out


def weibo_cards_to_posts(cards, now=None):
    posts, seen = [], set()
    for card in cards:
        mid = str(card.get("mid") or "")
        if not mid.isdigit() or mid in seen:
            continue
        seen.add(mid)
        text = re.sub(r"\s*收起\s*d?$", "", (card.get("text") or "").replace("\u200b", "")).strip()
        if card.get("quoted"):
            text = f"{text}\n//转发：{card['quoted'].strip()}"
        user = (card.get("user") or "").strip()
        posts.append({
            # Same canonical form as earlier imports and the cloud worker, so dedup still works.
            "url": f"https://m.weibo.cn/detail/{mid}",
            "title": title_of(text) or f"{user} 的微博",
            "text": (f"@{user}：" if user else "") + text,
            "publishedAt": weibo_display_time(card.get("time"), now),
            "metrics": metrics_of(authorName=user, **weibo_act_counts(card.get("act"))),
        })
    return posts


def mobile_first_page(page, context, keyword):
    # Visiting the mobile home page refreshes the short-lived m.weibo.cn visitor tokens first.
    page.goto("https://m.weibo.cn/", wait_until="domcontentloaded", timeout=45_000)
    page.wait_for_timeout(2500)
    return weibo_page(context, keyword, 1)


def search_weibo(page, context, keyword, since_ms):
    """Desktop real-time search (uses the weibo.com login), newest first, paging back until a page
    reaches `since_ms` (the last successful run). Falls back to the mobile API's first page."""
    posts = []
    for number in range(1, WEIBO_MAX_PAGES + 1):
        page.goto(WEIBO_REALTIME.format(urllib.parse.quote(keyword), number), wait_until="domcontentloaded", timeout=45_000)
        page.wait_for_timeout(2000)
        if "passport.weibo.com" in page.url or "login" in page.url:
            if number == 1:
                try:
                    return mobile_first_page(page, context, keyword)
                except NeedsUser:
                    raise NeedsUser("微博网页版要求登录，需要重新扫码登录")
            break
        batch = weibo_cards_to_posts(page.evaluate(WEIBO_CARDS_JS))
        posts.extend(batch)
        stamps = [p["publishedAt"] for p in batch if p["publishedAt"]]
        if not batch or not stamps or min(stamps) <= since_ms:
            break
        time.sleep(random.uniform(2, 4))
    if not posts:
        return mobile_first_page(page, context, keyword)
    return posts


def weibo_page(context, keyword, page):
    containerid = f"100103type=61&q={keyword}&t="  # type=61 = 实时（newest first）
    query = {"containerid": containerid, "page_type": "searchall"}
    if page > 1:
        query["page"] = page
    url = "https://m.weibo.cn/api/container/getIndex?" + urllib.parse.urlencode(query)
    response = context.request.get(url, headers={"Referer": "https://m.weibo.cn/", "Accept": "application/json"}, timeout=30_000)
    if response.status in (401, 403, 418, 432):
        raise NeedsUser(f"微博返回 HTTP {response.status}，需要重新扫码登录")
    try:
        payload = response.json()
    except Exception:
        raise NeedsUser("微博返回了非数据页面（多半是登录页），需要重新扫码登录")
    return weibo_posts(payload)


# ---------------------------------------------------------------- Bilibili
BILI_SEARCH = "https://search.bilibili.com/video?keyword={}&order=pubdate&page={}"
# The search page is server-rendered into its Pinia store; collect every video object in it.
BILI_VIDEOS_JS = """() => { const found = []; const seen = new Set();
  const walk = (o, d) => { if (!o || d > 9) return;
    if (Array.isArray(o)) { o.forEach(x => walk(x, d + 1)); return; }
    if (typeof o !== 'object') return;
    if (typeof o.bvid === 'string' && typeof o.pubdate === 'number') {
      if (!seen.has(o.bvid)) { seen.add(o.bvid); found.push({ bvid: o.bvid, pubdate: o.pubdate, title: o.title || '',
        author: o.author || '', description: o.description || '', play: o.play, like: o.like, review: o.review }); }
      return; }
    Object.values(o).forEach(x => walk(x, d + 1)); };
  walk(window.__pinia, 0); return found; }"""


def bili_posts(videos):
    posts = []
    for video in videos:
        bvid = str(video.get("bvid") or "")
        if not re.fullmatch(r"BV[0-9A-Za-z]{10}", bvid) or not video.get("pubdate"):
            continue
        title = strip_html(video.get("title"))
        desc = strip_html(video.get("description"))
        desc = "" if desc in ("-", title) else desc
        author = (video.get("author") or "").strip()
        posts.append({
            "url": f"https://www.bilibili.com/video/{bvid}",
            "title": title or f"{author} 的视频",
            "text": (f"UP主 {author}：" if author else "") + title + (f"\n{desc}" if desc else ""),
            "publishedAt": int(video["pubdate"]) * 1000,
            "metrics": metrics_of(authorName=author, viewCount=video.get("play"), likeCount=video.get("like"),
                                  commentCount=video.get("review")),
        })
    return posts


def search_bilibili(page, keyword, since_ms):
    posts = []
    for number in range(1, BILI_MAX_PAGES + 1):
        page.goto(BILI_SEARCH.format(urllib.parse.quote(keyword), number), wait_until="domcontentloaded", timeout=45_000)
        page.wait_for_timeout(2500)
        if "验证" in page.title() or "risk" in page.url:
            raise NeedsUser("B站要求安全验证，稍后再试")
        batch = bili_posts(page.evaluate(BILI_VIDEOS_JS))
        posts.extend(batch)
        stamps = [p["publishedAt"] for p in batch]
        if not stamps or min(stamps) <= since_ms:
            break
        time.sleep(random.uniform(2, 4))
    return posts


# ---------------------------------------------------------------- Xiaohongshu
XHS_HOME = "https://www.xiaohongshu.com/explore"
XHS_SEARCH = "https://www.xiaohongshu.com/search_result?keyword={}&source=web_search_result_notes"


def xhs_time(text, now=None):
    """Note card times: 刚刚 / 5分钟前 / 3小时前 / 昨天 21:05 / 2天前 / 11-05 / 2025-11-05 (may carry a place)."""
    now = now or dt.datetime.now(BJ)
    text = (text or "").strip()
    if text.startswith("刚刚"):
        return int(now.timestamp() * 1000)
    m = re.match(r"(\d+)\s*(分钟|小时|天)前", text)
    if m:
        unit = {"分钟": "minutes", "小时": "hours", "天": "days"}[m.group(2)]
        delta = dt.timedelta(**{unit: int(m.group(1))})
        if unit == "days":
            delta += dt.timedelta(minutes=1)  # "2天前" is at least 48h old: keep it outside the window
        return int((now - delta).timestamp() * 1000)
    m = re.match(r"(今天|昨天)\s*(\d{1,2}):(\d{2})", text)
    if m:
        day = now - dt.timedelta(days=1 if m.group(1) == "昨天" else 0)
        return int(day.replace(hour=int(m.group(2)), minute=int(m.group(3)), second=0, microsecond=0).timestamp() * 1000)
    m = re.match(r"(?:(\d{4})-)?(\d{1,2})-(\d{1,2})", text)
    if m:
        stamp = dt.datetime(int(m.group(1) or now.year), int(m.group(2)), int(m.group(3)), 12, tzinfo=BJ)
        return int(stamp.timestamp() * 1000)
    return None


def xhs_posts(payloads, now=None):
    posts, seen = [], set()
    for payload in payloads:
        items = ((payload or {}).get("data") or {}).get("items") or [] if isinstance(payload, dict) else []
        for item in items:
            card = item.get("note_card") if isinstance(item, dict) else None
            note_id = str(item.get("id") or "") if card else ""
            if not re.fullmatch(r"[0-9a-f]{24}", note_id) or note_id in seen:
                continue
            seen.add(note_id)
            corner = next((c.get("text") for c in card.get("corner_tag_info") or []
                           if isinstance(c, dict) and c.get("type") == "publish_time"), None)
            title = strip_html(card.get("display_title") or card.get("title"))
            desc = strip_html(card.get("desc"))
            user = ((card.get("user") or {}).get("nickname") or (card.get("user") or {}).get("nick_name") or "").strip()
            interact = card.get("interact_info") or {}
            posts.append({
                # No xsec_token: it changes per search and would break URL dedup.
                "url": f"https://www.xiaohongshu.com/explore/{note_id}",
                "title": title or title_of(desc) or f"{user} 的笔记",
                "text": (f"@{user}：" if user else "") + (title or "") + (f"\n{desc}" if desc and desc != title else ""),
                "publishedAt": xhs_time(corner, now) if corner else (int(card["time"]) if str(card.get("time") or "").isdigit() else None),
                "metrics": metrics_of(authorName=user, likeCount=interact.get("liked_count"),
                                      commentCount=interact.get("comment_count"), shareCount=interact.get("shared_count")),
                "noteId": note_id, "token": str(item.get("xsec_token") or ""),  # only for opening the note; never sent
            })
    return posts


def xhs_guest_flag(payloads):
    """True/False from the page's own /user/me response; None when it was not seen."""
    for payload in payloads:
        data = (payload or {}).get("data") if isinstance(payload, dict) else None
        if isinstance(data, dict) and "guest" in data:
            return bool(data["guest"])
    return None


def capture_json(page, needle):
    store = []

    def on_response(response):
        if needle in response.url and "json" in (response.headers.get("content-type") or ""):
            try:
                store.append(response.json())
            except Exception:
                pass
    page.on("response", on_response)
    return store, lambda: page.remove_listener("response", on_response)


def sort_xhs_newest(page):
    """Hover 筛选 and pick 排序依据 → 最新 so results are newest first; best effort."""
    try:
        page.locator("div.filter").first.hover(timeout=5000)
        page.wait_for_timeout(1200)
        # The panel's own "最新" comes after a covered copy of the tag, which cannot be clicked.
        page.get_by_text("最新", exact=True).filter(visible=True).last.click(timeout=5000)
        page.wait_for_timeout(3500)
        return True
    except Exception:
        return False


def xhs_newest_first(posts):
    """Whether results look sorted by time; a note id starts with its creation second in hex."""
    times = [int(p["noteId"][:8], 16) for p in posts]
    pairs = list(zip(times, times[1:]))
    return len(pairs) < 5 or sum(a >= b for a, b in pairs) >= 0.8 * len(pairs)


# The search page keeps its results in the Vue store (camelCase); read it after sorting.
XHS_FEEDS_JS = """() => { const s = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.search;
  const f = s && s.feeds; const arr = f && (f._value || f.value || f._rawValue || f);
  if (!Array.isArray(arr)) return [];
  return arr.map(x => { const n = x.noteCard || x.note_card || {}; const u = n.user || {};
    const i = n.interactInfo || n.interact_info || {};
    return { id: x.id, xsec_token: x.xsecToken || x.xsec_token || '', note_card: { display_title: n.displayTitle || n.display_title || '', desc: n.desc || '',
      user: { nickname: u.nickname || u.nickName || u.nick_name || '' },
      interact_info: { liked_count: i.likedCount || i.liked_count || '', comment_count: i.commentCount || i.comment_count || '',
                       shared_count: i.sharedCount || i.shared_count || '' },
      corner_tag_info: n.cornerTagInfo || n.corner_tag_info || [] } }; }); }"""


def search_xhs(page, keyword):
    me, stop_me = capture_json(page, "/user/me")
    try:
        page.goto(XHS_SEARCH.format(urllib.parse.quote(keyword)), wait_until="domcontentloaded", timeout=45_000)
        page.wait_for_timeout(4000)
        if "website-login/captcha" in page.url or "验证" in page.title():
            raise NeedsUser("小红书要求安全验证，稍后再试或手动打开一次")
        if xhs_guest_flag(me) is True or "login" in page.url:
            raise NeedsUser("小红书未登录，需要运行 collector.py login xiaohongshu 扫码")
        # Each list has recent notes the other lacks (the newest-first one lags by hours), so take both.
        page.mouse.wheel(0, 2500)
        page.wait_for_timeout(2500)
        default = {"data": {"items": page.evaluate(XHS_FEEDS_JS)}}
        page.mouse.wheel(0, -6000)
        page.wait_for_timeout(800)
        newest = {"data": {"items": page.evaluate(XHS_FEEDS_JS)}} if sort_xhs_newest(page) else {}
        if not xhs_newest_first(xhs_posts([newest])):
            newest = {}
        if not newest:
            log("xhs_sort_failed", keyword=keyword)  # the site changed its filter panel?
        return xhs_posts([newest, default])
    finally:
        stop_me()


def xhs_desc(text):
    """Note body without the topic markers (#孙宇晨[话题]# → #孙宇晨)."""
    return re.sub(r"\[话题\]#?", " ", strip_html(text)).strip()


def xhs_blocked(url, text=""):
    """Why Xiaohongshu refused the page, or None. Judged by path: login URLs carry captcha in their query."""
    path = urllib.parse.urlparse(url).path
    if path.startswith("/website-login/captcha"):
        return "小红书要求安全验证，稍后再试或手动打开一次"
    if path.startswith("/website-login"):
        return "小红书未登录，需要运行 collector.py login xiaohongshu 扫码"
    if re.search(r"异常访问|安全限制|访问频繁|安全验证", text or ""):
        return "小红书限制了访问，暂停抓正文"
    return None


XHS_NOTE_JS = """id => { const s = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.note;
  const m = s && s.noteDetailMap; const map = m && (m._value || m.value || m._rawValue || m);
  const n = map && map[id] && map[id].note; return n && n.noteId ? (n.desc || '') : null; }"""


def xhs_note_body(page, note_id, token):
    """The note's own text, or None when the note is gone. Raises NeedsUser when the site blocks us."""
    page.goto(f"{XHS_HOME}/{note_id}?" + urllib.parse.urlencode({"xsec_token": token, "xsec_source": "pc_search"}),
              wait_until="domcontentloaded", timeout=30_000)
    page.wait_for_timeout(random.randint(3000, 5000))
    reason = xhs_blocked(page.url)
    desc = None if reason else page.evaluate(XHS_NOTE_JS, note_id)
    if desc is None:
        reason = reason or xhs_blocked(page.url, page.evaluate("() => document.body ? document.body.innerText.slice(0, 2000) : ''"))
        if reason:
            raise NeedsUser(reason)
        return None
    return xhs_desc(desc)


def add_xhs_bodies(posts, stats, fetch, pause=time.sleep):
    """Open a few related new notes and append their text; the title alone is kept when that fails."""
    for post in posts:
        if stats.get("bodyTried", 0) >= XHS_BODIES_PER_RUN:
            return
        if not post.get("token") or not any(mentions(term, post["title"]) for term in XHS_BODY_TERMS):
            continue
        pause(random.uniform(4, 8))
        stats["bodyTried"] = stats.get("bodyTried", 0) + 1
        try:
            body = fetch(post["noteId"], post["token"])
        except NeedsUser:
            raise
        except Exception as error:
            stats.setdefault("bodyErrors", []).append(str(error)[:120])
            continue
        if body and body not in post["text"]:
            post["text"] += "\n" + body
            stats["bodies"] = stats.get("bodies", 0) + 1


# ---------------------------------------------------------------- Tieba
TIEBA_SEARCH_PAGE = "https://tieba.baidu.com/f/search/res?ie=utf-8&qw={}&rn=20&sm=1"
TIEBA_API = ("https://tieba.baidu.com/mo/q/search/multsearch?rn=20&st=1&word={}&needbrand=1&sug_type=2"
             "&pn=1&come_from=search&subapp_type=pc&_client_type=20")


def tieba_posts(payload):
    if not isinstance(payload, dict) or payload.get("no") not in (0, "0"):
        raise NeedsUser(f"贴吧搜索返回异常：{str((payload or {}).get('error') if isinstance(payload, dict) else payload)[:80]}")
    posts = []
    for card in (payload.get("data") or {}).get("card_list") or []:
        data = card.get("data") if isinstance(card, dict) else None
        if not isinstance(data, dict) or not str(data.get("tid") or "").isdigit():
            continue
        stamp = data.get("create_time") or data.get("time")
        stamp = int(stamp) * 1000 if str(stamp or "").isdigit() else None
        title = strip_html(data.get("title"))
        content = strip_html(data.get("content"))
        forum = data.get("forum_name") or ""
        posts.append({
            "url": f"https://tieba.baidu.com/p/{data['tid']}",
            "title": title or title_of(content),
            "text": (f"【{forum}吧】" if forum else "") + (f"{title}\n{content}" if content else title),
            "publishedAt": stamp,
        })
    return posts


def search_tieba(page, keyword):
    page.goto(TIEBA_SEARCH_PAGE.format(urllib.parse.quote(keyword)), wait_until="domcontentloaded", timeout=40_000)
    page.wait_for_timeout(1500)
    if "安全验证" in page.title():
        raise NeedsUser("百度安全验证拦截，稍后再试")
    payload = page.evaluate(
        "u => fetch(u, {credentials: 'include'}).then(r => r.json()).catch(e => ({no: -1, error: String(e)}))",
        TIEBA_API.format(urllib.parse.quote(keyword)))
    return tieba_posts(payload)


def mentions(keyword, text):
    """Every part of the keyword appears in the post (search engines also match names/hidden text)."""
    lowered = (text or "").lower()
    return all(part.lower() in lowered for part in keyword.split())


# ---------------------------------------------------------------- 百分点 Mediaforce
PERCENT_LOGIN = "https://mf.percent.cn/user/login"
PERCENT_MONITOR = "https://mf.percent.cn/monitor"
PERCENT_MAX_PAGES = 4  # 500 folded items per page; a day has ~400 sensitive ones
PERCENT_PLATFORM_NAMES = {
    "抖音": "douyin", "快手": "kuaishou", "知乎": "zhihu", "小红书": "xiaohongshu", "微博": "weibo",
    "微信": "wechat", "哔哩哔哩": "bilibili", "B站": "bilibili", "bilibili": "bilibili", "百度贴吧": "tieba", "贴吧": "tieba",
}
PERCENT_DOC_TYPES = {"weibo": "weibo", "weixin": "wechat", "tieba": "tieba"}
# Replays the page's own list query (its body carries the session's short-lived signature).
PERCENT_QUERY_JS = """async body => { try {
  const r = await fetch('/server/api/monitor/query', { method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json;charset=UTF-8', 'Accept': 'application/json' }, body: JSON.stringify(body) });
  return await r.json(); } catch (e) { return { code: -1, desc: String(e) }; } }"""


def percent_platform(item):
    for name in (item.get("platform"), item.get("source"), item.get("siteName"), item.get("realSource")):
        if name and name.strip() in PERCENT_PLATFORM_NAMES:
            return PERCENT_PLATFORM_NAMES[name.strip()]
    return PERCENT_DOC_TYPES.get(item.get("docType"), "web")


def percent_verified(label):
    """百分点 'verified': 个人认证 → person; 机构/企业/政府/媒体/官方/蓝V → org; 未认证 → None."""
    label = str(label or "")
    if "个人" in label or "橙" in label:
        return "person"
    if any(word in label for word in ("机构", "企业", "政府", "政务", "媒体", "官方", "蓝")):
        return "org"
    return None


def percent_posts(items):
    posts, seen = [], set()
    for item in items:
        url = str(item.get("url") or "").strip()
        if url.startswith("http://"):
            url = "https://" + url[len("http://"):]
        if not url.startswith("https://") or url in seen or not str(item.get("pubTime") or "").isdigit():
            continue
        seen.add(url)
        content = strip_html(item.get("content") or item.get("contentAbstract"))
        title = strip_html(item.get("titleAll") or item.get("title")) or title_of(content)
        forward = strip_html(item.get("forwardContent"))
        label = (item.get("platform") or item.get("source") or item.get("siteName") or "").strip()
        author = (item.get("author") or item.get("promulgator") or "").strip()
        text = (f"【{label}】" if label else "") + (f"@{author}：" if author else "") + (content or title)
        if forward:
            text += f"\n//转发：{forward}"
        posts.append({
            "url": url, "title": title or f"{author} 的内容", "text": text,
            "publishedAt": int(item["pubTime"]),
            "storedAt": int(item["createTime"] if str(item.get("createTime") or "").isdigit() else item["pubTime"]), "platform": percent_platform(item), "label": label or "其他",
            "metrics": metrics_of(
                authorName=author, authorFollowers=item.get("fansCount"), authorVerified=percent_verified(item.get("verified")),
                likeCount=item.get("likeCount"), commentCount=item.get("replyCount"), shareCount=item.get("repostCount"),
                vendorSimilar=item.get("similarityNumber")),
        })
    return posts


def percent_session(page):
    """Open the 舆情 list and keep the query body the page sends with the user's session."""
    captured = []

    def on_request(request):
        if request.method == "POST" and "/server/api/monitor/query" in request.url and request.post_data:
            captured.append(request.post_data)
    page.on("request", on_request)
    try:
        page.goto(PERCENT_MONITOR, wait_until="domcontentloaded", timeout=60_000)
        for _ in range(20):
            if captured or "/user/login" in page.url:
                break
            page.wait_for_timeout(1000)
    finally:
        page.remove_listener("request", on_request)
    if "/user/login" in page.url:
        raise NeedsUser("百分点登录已失效，需要重新登录（多半是同一账号在别处登录，把采集器挤下线了）")
    if not captured:
        raise NeedsUser("百分点登录已失效，需要重新登录（多半是同一账号在别处登录，把采集器挤下线了）")
    return json.loads(captured[-1])


def percent_query(page, base, start_ms, end_ms, sensitive, offset=0, limit=500):
    body = json.loads(json.dumps(base))
    body["timeRange"] = {"startTime": int(start_ms), "endTime": int(end_ms)}
    body["page"] = {"start": offset, "limit": limit}
    condition = body.setdefault("condition", {})
    condition["emotion"] = ["negative"] if sensitive else []
    condition["sortFlag"] = "timeDesc"
    payload = page.evaluate(PERCENT_QUERY_JS, body) or {}
    if payload.get("code") != 0:
        desc = str(payload.get("desc") or payload.get("msg") or payload.get("code"))[:80]
        if payload.get("code") in (301, 401, 403) or "Token" in desc or "登录" in desc:
            raise NeedsUser(f"百分点登录已失效（{desc}），需要重新登录（多半是同一账号在别处登录，把采集器挤下线了）")
        raise RuntimeError(f"百分点查询失败：{desc}")
    return payload.get("data") or {}


def percent_list(page, base, start_ms, end_ms, sensitive=True):
    items = []
    for number in range(PERCENT_MAX_PAGES):
        data = percent_query(page, base, start_ms, end_ms, sensitive, offset=number * 500)
        batch = data.get("monitorLists") or []
        items.extend(batch)
        if len(batch) < 500:
            break
        time.sleep(random.uniform(1, 2))
    return items


def percent_day_stats(page, base, day_start_ms, end_ms):
    everything = percent_query(page, base, day_start_ms, end_ms, False, limit=1)
    sensitive = percent_list(page, base, day_start_ms, end_ms)
    platforms = {}
    for item in percent_posts(sensitive):
        platforms[item["label"]] = platforms.get(item["label"], 0) + 1
    sensitive_totals = percent_query(page, base, day_start_ms, end_ms, True, limit=1)
    return {
        "total": everything.get("allDocNumber"), "totalFolded": everything.get("afterFoldNumber"),
        "sensitive": sensitive_totals.get("allDocNumber"), "sensitiveFolded": sensitive_totals.get("afterFoldNumber"),
        "sensitiveByPlatform": platforms, "complete": end_ms >= day_start_ms + 86400_000,
    }


def bj_day_start(ms):
    day = dt.datetime.fromtimestamp(ms / 1000, BJ).replace(hour=0, minute=0, second=0, microsecond=0)
    return int(day.timestamp() * 1000)


def collect_percent(page, cfg, db, state, started, dry_run, rules=()):
    stats = {"found": 0, "fresh": 0, "sent": 0, "outcomes": {}, "errors": [], "capped": False}
    base = percent_session(page)
    # 百分点 stores a quarter of its posts hours after they were published, so what is new goes by the time it stored them
    # (overlapping the previous run by an hour). The ingest worker only takes posts of the last 48h.
    since = int(state.get("percentSuccessAt") or 0) - 3600_000
    posts = [p for p in percent_posts(percent_list(page, base, started - WINDOW_MS + 3600_000, started)) if p["storedAt"] >= since]
    stats["found"] = stats["fresh"] = len(posts)
    if dry_run:
        stats["samples"] = [f"{p['label']} {p['title'][:30]}" for p in posts[:3]]
    else:
        deliver(cfg, db, "percent", posts, stats)
    if rules:
        try:
            stats.update(topics_from_percent(cfg, page, base, state, started, rules, dry_run))
        except NeedsUser:
            raise
        except Exception as error:  # the general feed above is done; the next round covers this window too
            stats["topicError"] = str(error)[:160]
    today = bj_day_start(started)
    days = [(today, started)]
    if state.get("percentStatsFinal") != dt.datetime.fromtimestamp((today - 1) / 1000, BJ).strftime("%Y-%m-%d"):
        days.append((today - 86400_000, today))  # finish yesterday's numbers once
    for start, end in days:
        day = dt.datetime.fromtimestamp(start / 1000, BJ).strftime("%Y-%m-%d")
        snapshot = percent_day_stats(page, base, start, end)
        if dry_run:
            stats.setdefault("days", {})[day] = {k: v for k, v in snapshot.items() if k != "sensitiveByPlatform"}
            continue
        status, body = post_json(cfg, "/external-stats", {"source": "percent", "day": day, "stats": snapshot})
        if status != 200:
            stats["errors"].append(f"日汇总 {day} 上传失败：HTTP {status} {body.get('error', '')}")
        elif snapshot["complete"]:
            state["percentStatsFinal"] = day
    if rules and not dry_run:
        try:
            stats.update(records_from_percent(cfg, page, base, state, started))
        except Exception as error:  # what is missing is still on the list next round
            stats["recordError"] = str(error)[:160]
    return stats


# ---------------------------------------------------------------- 取证补图
# 微信公众号, 好看视频, 百度动态, 知乎 and others ask the signed-out evidence browser for a human, and that is where it stops.
# 百分点 keeps the post's text, author, time and link on a page of its own: a picture of that is the evidence instead.
PERCENT_DETAIL = "https://mf.percent.cn/detail?"
PERCENT_CARD = "[class*=mf-detail-index-mfDetail]"
RECORD_LIMIT = 80  # a round; under 2 seconds each
RECORD_RETRY_MS = 12 * 3600_000  # not in 百分点 (yet): look again later
XHS_RECORDS = 2  # a round: each is a search and a note opened with the signed-in account


def same_post(url):
    """What identifies a post in its link, however the link is written."""
    query = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    if query.get("sn"):
        return "sn:" + query["sn"][0]
    plain = urllib.parse.unquote(url)
    found = re.findall(r"export/([\w-]{20,})", plain) or re.findall(r"[0-9a-f]{24}|\d{9,}", plain)  # 视频号, then the others
    return found[-1] if found else re.sub(r"^https?://(www\.)?", "", url).split("#")[0].rstrip("/")


def longest_run(title):
    title = re.sub(r"^@\S+?[:：]\s*", "", title or "")
    return max(re.findall(r"\w+", title), key=len, default="")[:14]


def percent_find(page, base, post, now):
    """百分点's record of exactly this post, by its author or its title; never another copy with the same words."""
    author = re.sub(r"[（(·].*$", "", post.get("author") or "").strip().lstrip("@")
    for name, kind, text in (("标题", "title", longest_run(post["title"])), ("作者", "author", author)):
        if not text:
            continue
        body = {**base, "searchScope": {"name": name, "type": kind, "text": text}}
        found = percent_query(page, body, post["publishedAt"] - 2 * 86400_000, min(now, post["publishedAt"] + 2 * 86400_000), False, limit=100)
        for item in found.get("monitorLists") or []:
            if same_post(str(item.get("url") or "")) == same_post(post["url"]):
                return item
    return None


def card_picture(page, selector):
    box = page.locator(selector).first.bounding_box()
    clip = {"x": box["x"], "y": box["y"] + page.evaluate("scrollY"), "width": box["width"], "height": min(box["height"], 4000)}
    for quality in (82, 60, 40):
        image = page.screenshot(full_page=True, clip=clip, type="jpeg", quality=quality)
        if len(image) <= 3_800_000:
            return image
    raise RuntimeError("截图过大")


def send_picture(cfg, url, status, image):
    result = urllib.parse.quote(json.dumps({"url": url, "status": status, "shot": True}, ensure_ascii=False))
    request = urllib.request.Request(cfg["endpoint"].rstrip("/") + "/special/result", data=image, method="POST", headers={
        "Authorization": "Bearer " + cfg["token"], "Content-Type": "image/jpeg", "X-Special-Result": result, "User-Agent": "trongeo-local-collector/1"})
    with urllib.request.urlopen(request, timeout=90, context=SSL_CONTEXT) as response:
        return response.status


def missing_shots(cfg):
    status, body = post_json(cfg, "/special/missing", None)
    if status != 200:
        raise RuntimeError(f"缺图清单 HTTP {status}")
    return body["posts"]


def records_from_percent(cfg, page, base, state, started):
    """Photographs 百分点's record of every post the sites themselves would not show. Returns the round's numbers."""
    posts = missing_shots(cfg)
    misses = {url: at for url, at in (state.get("recordMisses") or {}).items() if url in {p["url"] for p in posts}}
    saved = tried = 0
    for post in posts:
        if tried >= RECORD_LIMIT:
            break
        if post["platform"] in ("X", "币安广场") or misses.get(post["url"], 0) > started - RECORD_RETRY_MS:
            continue  # 百分点 does not hold those two
        tried += 1
        item = percent_find(page, base, post, started)
        if not item:
            misses[post["url"]] = started
            continue
        page.goto(PERCENT_DETAIL + urllib.parse.urlencode({
            "docId": item["docId"], "pubTime": item["pubTime"], "nodeId": item["nodeId"], "topicName": "波场TRON", "titleSimHash": item.get("titleSimHash") or ""}),
            wait_until="domcontentloaded", timeout=45_000)
        page.wait_for_selector(PERCENT_CARD + " [class*=detailTitle]", timeout=15_000)
        page.wait_for_timeout(1000)
        saved += send_picture(cfg, post["url"], "record", card_picture(page, PERCENT_CARD)) == 200
    state["recordMisses"] = misses
    return {"records": saved, "recordsTried": tried, "recordsLeft": len(posts) - saved}


def xhs_pictures(cfg, page, state, started):
    """小红书 posts that neither the evidence browser nor 百分点 could show, opened the way the collector reads notes."""
    misses = state.get("recordMisses") or {}
    tried = state.setdefault("xhsShotTried", {})
    stats = {"found": 0, "shots": 0, "errors": []}
    todo = [p for p in missing_shots(cfg) if p["platform"] == "小红书" and p["url"] in misses and tried.get(p["url"], 0) < started - 2 * 86400_000]
    for post in todo[:XHS_RECORDS]:
        tried[post["url"]] = started
        note = next((n for n in search_xhs(page, (post["title"] or "")[:20]) if n["noteId"] == same_post(post["url"]) and n["token"]), None)
        if not note:
            continue
        stats["found"] += 1
        time.sleep(random.uniform(4, 8))
        if xhs_note_body(page, note["noteId"], note["token"]) is not None:
            stats["shots"] += send_picture(cfg, post["url"], "ok", card_picture(page, "#noteContainer")) == 200
    state["xhsShotTried"] = {url: at for url, at in tried.items() if at > started - 30 * 86400_000}
    return stats


# ---------------------------------------------------------------- 智推时代 GenOptima
GENO_LOGIN = "https://app.zhituishidai.com/login"
GENO_PROJECT = ("https://app.zhituishidai.com/xingshu/ai-qa?project_id=e8f58902-545e-4550-84e4-109ce46240a7"
                "&project_name=%E6%B3%A2%E5%9C%BATRON")
GENO_RECORDS = "https://xingshu-api.zhituishidai.com/api/v1/xingshu/ai-qa/records"
GENO_PAGE = 500
GENO_MAX_PAGES = 20
GENO_BATCH = 50
GENO_JS = """async ([url, body, auth]) => { try {
  const r = await fetch(url, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'Accept-Language': 'zh-CN', 'Authorization': auth } });
  let data = null; try { data = await r.json(); } catch (e) {}
  return { status: r.status, data }; } catch (e) { return { status: 0, data: { message: String(e) } }; } }"""


def geno_time(text):
    try:
        return int(dt.datetime.strptime(text, "%Y-%m-%d %H:%M:%S").replace(tzinfo=BJ).timestamp() * 1000)
    except (TypeError, ValueError):
        return None


def geno_records(raw_records):
    records = []
    for raw in raw_records:
        if not isinstance(raw, dict):
            continue
        platform = re.sub(r"\.\w+$", "", str(raw.get("platform") or "").rsplit("/", 1)[-1])
        stamp = geno_time(raw.get("queryTime"))
        if not raw.get("id") or not stamp or not raw.get("question"):
            continue
        refs = [r.get("code") for r in raw.get("referenceSources") or [] if isinstance(r, dict) and r.get("code")]
        competitors = [c.get("name") if isinstance(c, dict) else c for c in raw.get("competitors") or []]
        records.append({
            "id": str(raw["id"]), "platform": platform, "question": raw["question"], "answer": raw.get("content") or "",
            "sentiment": raw.get("brandSentiment"), "brandMentioned": raw.get("brandMentioned"),
            "brandRank": raw.get("brandRank"), "intentType": raw.get("intentType"),
            "references": refs, "referenceCount": raw.get("referenceSourceCount") or len(refs),
            "competitors": [c for c in competitors if isinstance(c, str)], "queryTime": stamp,
        })
    return records


def geno_session(page):
    """Open the AI 问答记录 page and keep the query body and session header it sends (memory only)."""
    captured = []

    def on_request(request):
        if request.method == "POST" and "/ai-qa/records" in request.url and request.post_data:
            captured.append((request.post_data, request.headers.get("authorization")))
    page.on("request", on_request)
    try:
        page.goto(GENO_PROJECT, wait_until="domcontentloaded", timeout=60_000)
        for _ in range(25):
            if captured or page.url.rstrip("/").endswith("/login"):
                break
            page.wait_for_timeout(1000)
    finally:
        page.remove_listener("request", on_request)
    if page.url.rstrip("/").endswith("/login") or "/login?" in page.url:
        raise NeedsUser("智推时代登录已失效，需要运行 collector.py login genoptima 重新登录")
    if not captured or not captured[-1][1]:
        raise NeedsUser("智推时代问答记录页没有发出查询，可能需要重新登录")
    body, auth = captured[-1]
    return json.loads(body), auth


def collect_genoptima(page, cfg, state, dry_run):
    stats = {"found": 0, "new": 0, "inserted": 0, "errors": []}
    base, auth = geno_session(page)
    latest = int(state.get("genoptimaLatest") or 0)
    stop_at = latest - 3600_000 if latest else 0
    fresh = []
    for number in range(GENO_MAX_PAGES):
        body = {**base, "time_range": "7d", "limit": GENO_PAGE, "offset": number * GENO_PAGE}
        result = page.evaluate(GENO_JS, [GENO_RECORDS, body, auth]) or {}
        if result.get("status") in (401, 403):
            raise NeedsUser("智推时代会话失效，需要运行 collector.py login genoptima")
        data = (result.get("data") or {}).get("data") if isinstance(result.get("data"), dict) else None
        if result.get("status") != 200 or not isinstance(data, dict):
            raise RuntimeError(f"智推时代查询失败：HTTP {result.get('status')}")
        batch = geno_records(data.get("records") or [])
        stats["found"] += len(batch)
        fresh.extend(r for r in batch if r["queryTime"] > stop_at)
        if len(data.get("records") or []) < GENO_PAGE or (batch and min(r["queryTime"] for r in batch) <= stop_at):
            break
        time.sleep(random.uniform(1, 2))
    stats["new"] = sum(1 for r in fresh if r["queryTime"] > latest)
    if dry_run:
        stats["samples"] = [f"{r['platform']} {r['sentiment']} {r['question'][:24]}" for r in fresh[:3]]
        return stats
    for index in range(0, len(fresh), GENO_BATCH):
        status, body = post_json(cfg, "/external-geo", {"source": "genoptima", "records": fresh[index:index + GENO_BATCH]})
        if status != 200:
            stats["errors"].append(f"上传失败：HTTP {status} {body.get('error', '')}")
            return stats  # keep genoptimaLatest so the next run retries the rest
        stats["inserted"] += body.get("inserted", 0)
    if fresh:
        state["genoptimaLatest"] = max(latest, max(r["queryTime"] for r in fresh))
    return stats


# ---------------------------------------------------------------- 币价（币价联动）
# Binance and CoinGecko refuse Cloudflare's egress IPs, so the Mac fetches hourly prices and posts
# them to /market-prices; the cron worker only evaluates alerts on what is stored.
MARKET_TOKENS = (  # symbol, CoinGecko id, Binance USDT pair (None → CoinGecko hourly chart)
    ("TRX", "tron", "TRXUSDT"), ("USDD", "usdd", None), ("BTT", "bittorrent", None), ("NFT", "apenft", None),
    ("JST", "just", "JSTUSDT"), ("WIN", "wink", "WINUSDT"), ("HTX", "htx-dao", None), ("BTC", "bitcoin", "BTCUSDT"),
    ("ETH", "ethereum", "ETHUSDT"), ("BNB", "binancecoin", "BNBUSDT"), ("SOL", "solana", "SOLUSDT"),
    ("XRP", "ripple", "XRPUSDT"), ("HYPE", "hyperliquid", "HYPEUSDT"), ("DOGE", "dogecoin", "DOGEUSDT"),
)
BINANCE_KLINES = "https://data-api.binance.vision/api/v3/klines?symbol={}&interval=1h&startTime={}&limit=1000"
COINGECKO = "https://api.coingecko.com/api/v3"
COINGECKO_SPACING_S = 15  # the keyless tier allows only a few calls a minute
HOUR_MS = 3600_000
MARKET_BACKFILL_DAYS = 90


def get_json(url, timeout=30):
    request = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "trongeo-local-collector/1"})
    try:
        with urllib.request.urlopen(request, timeout=timeout, context=SSL_CONTEXT) as response:
            return response.status, json.loads(response.read() or b"null")
    except urllib.error.HTTPError as error:
        return error.code, None
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as error:
        return 0, str(error)[:120]


def kline_rows(symbol, klines):
    """Binance 1h klines → the kline's open hour with its close price (last price in that hour)."""
    rows = []
    for k in klines if isinstance(klines, list) else []:
        try:
            ts, price = int(k[0]), float(k[4])
        except (TypeError, ValueError, IndexError):
            continue
        if price > 0:
            rows.append({"symbol": symbol, "ts": ts // HOUR_MS * HOUR_MS, "price": price})
    return rows


def chart_rows(symbol, chart):
    """CoinGecko market_chart → one row per whole hour, the last sample inside it wins."""
    buckets = {}
    for name in ("prices", "market_caps", "total_volumes"):
        for point in (chart or {}).get(name) or [] if isinstance(chart, dict) else []:
            try:
                ts, value = int(point[0]) // HOUR_MS * HOUR_MS, float(point[1])
            except (TypeError, ValueError, IndexError):
                continue
            buckets.setdefault(ts, {})[name] = value
    return [{"symbol": symbol, "ts": ts, "price": v["prices"], "marketCap": v.get("market_caps"), "volume": v.get("total_volumes")}
            for ts, v in sorted(buckets.items()) if v.get("prices", 0) > 0]


def snapshot_rows(markets):
    """CoinGecko /coins/markets → every token's price, market cap and 24h volume at its update hour."""
    by_id = {cg: symbol for symbol, cg, _ in MARKET_TOKENS}
    rows = []
    for m in markets if isinstance(markets, list) else []:
        symbol = by_id.get((m or {}).get("id"))
        try:
            ts = int(dt.datetime.fromisoformat(m["last_updated"].replace("Z", "+00:00")).timestamp() * 1000)
            price = float(m["current_price"])
        except (KeyError, TypeError, ValueError, AttributeError):
            continue
        if symbol and price > 0:
            rows.append({"symbol": symbol, "ts": ts // HOUR_MS * HOUR_MS, "price": price,
                         "marketCap": m.get("market_cap"), "volume": m.get("total_volume")})
    return rows


def coingecko(path, calls):
    if calls[0] > 0:
        time.sleep(COINGECKO_SPACING_S)
    calls[0] += 1
    status, payload = get_json(COINGECKO + path)
    if status == 429:
        time.sleep(60)
        status, payload = get_json(COINGECKO + path)
    if status != 200:
        raise RuntimeError(f"CoinGecko {path.split('?')[0]} HTTP {status}")
    return payload


def collect_market(cfg, state, dry_run):
    stats = {"found": 0, "errors": []}
    backfilled = set(state.get("marketBackfilled") or [])
    now = now_ms()
    rows, fresh_backfill, via_gecko, calls = [], [], [], [0]
    for symbol, cg_id, pair in MARKET_TOKENS:
        days = 2 if symbol in backfilled else MARKET_BACKFILL_DAYS
        if not pair:
            via_gecko.append((symbol, cg_id, days))
            continue
        start, got = now - days * 86400_000, []
        try:
            for _ in range(4):  # 1000 hours per page; 90 days needs three
                status, batch = get_json(BINANCE_KLINES.format(pair, start))
                if status != 200 or not isinstance(batch, list):
                    raise RuntimeError(f"Binance {pair} HTTP {status}")
                got.extend(kline_rows(symbol, batch))
                if len(batch) < 1000:
                    break
                start = int(batch[-1][0]) + HOUR_MS
            rows.extend(got)
            if days == MARKET_BACKFILL_DAYS:
                fresh_backfill.append(symbol)
        except RuntimeError as error:
            stats["errors"].append(str(error))
            via_gecko.append((symbol, cg_id, days))  # keep the basket complete
    for symbol, cg_id, days in via_gecko:
        try:
            rows.extend(chart_rows(symbol, coingecko(f"/coins/{cg_id}/market_chart?vs_currency=usd&days={days}", calls)))
            if days == MARKET_BACKFILL_DAYS:
                fresh_backfill.append(symbol)
        except RuntimeError as error:
            stats["errors"].append(str(error))
    try:
        ids = ",".join(cg for _, cg, _ in MARKET_TOKENS)
        rows.extend(snapshot_rows(coingecko(f"/coins/markets?vs_currency=usd&ids={ids}", calls)))
    except RuntimeError as error:
        stats["errors"].append(str(error))
    stats["found"] = len(rows)
    if dry_run:
        stats["symbols"] = sorted({r["symbol"] for r in rows})
        return stats
    for index in range(0, len(rows), 2000):
        status, body = post_json(cfg, "/market-prices", {"rows": rows[index:index + 2000]})
        if status != 200:
            stats["errors"].append(f"上传失败：HTTP {status} {body.get('error', '')}")
            return stats  # backfill flags stay unset so the next run retries
    state["marketBackfilled"] = sorted(backfilled | set(fresh_backfill))
    return stats


# ---------------------------------------------------------------- delivery
def outbox():
    db = sqlite3.connect(ROOT / "outbox.sqlite3")
    db.execute("CREATE TABLE IF NOT EXISTS sent (urlHash TEXT PRIMARY KEY, platform TEXT, url TEXT, status TEXT, at INTEGER)")
    return db


def request_json(cfg, path):
    return post_json(cfg, path, None)


def post_json(cfg, path, body):
    """A POST, or a GET when there is no body."""
    request = urllib.request.Request(
        cfg["endpoint"].rstrip("/") + path, data=None if body is None else json.dumps(body, ensure_ascii=False).encode(),
        method="GET" if body is None else "POST",
        headers={"Authorization": "Bearer " + cfg["token"], "Content-Type": "application/json",
                 "User-Agent": "trongeo-local-collector/1"})
    try:
        with urllib.request.urlopen(request, timeout=90, context=SSL_CONTEXT) as response:
            return response.status, json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as error:
        try:
            return error.code, json.loads(error.read() or b"{}")
        except ValueError:
            return error.code, {}
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        # Offline (e.g. just woke from sleep): unsent posts stay out of the outbox and retry next run.
        return 0, {"error": str(error)[:160]}


def url_key(post):
    return hashlib.sha256(post["url"].encode()).hexdigest()


def was_sent(db, post):
    return db.execute("SELECT 1 FROM sent WHERE urlHash = ?", (url_key(post),)).fetchone() is not None


def deliver(cfg, db, platform, posts, stats):
    for post in posts:
        key = url_key(post)
        if was_sent(db, post):
            continue
        status, body = post_json(cfg, "/ingest", {
            "channel": platform, "url": post["url"], "title": post["title"][:500], "text": post["text"][:12_000],
            "publishedAt": post["publishedAt"], "access": "public", "completenessVerified": False,
            "collector": "local_browser", **({"platform": post["platform"]} if post.get("platform") else {}),
            **({"metrics": post["metrics"]} if post.get("metrics") else {}),
        })
        if status == 429:
            stats["capped"] = True
            return
        if status == 0:
            # One slow pipeline run (AI + D1) can exceed the read timeout; only a run of
            # failures means the Mac is offline. Unsent posts retry next run either way.
            stats["timeouts"] = stats.get("timeouts", 0) + 1
            if "timed out" in str(body.get("error", "")) and stats["timeouts"] < 3:
                continue
            stats["errors"].append(f"无法连接入库服务：{body.get('error', '')}")
            stats["offline"] = True
            return
        if status >= 500:
            stats["errors"].append(f"ingest HTTP {status}")
            stats["unsent"] = stats.get("unsent", 0) + 1
            continue
        outcome = body.get("status") or ("rejected" if status == 400 else str(status))
        if outcome == "processing":
            # Another request holds (or died holding) the claim: not stored yet, so ask again next run.
            stats["unsent"] = stats.get("unsent", 0) + 1
            continue
        if status == 400 and len(stats.setdefault("rejects", [])) < 5:
            stats["rejects"].append(f"{post['url'][-24:]}：{body.get('error', '')}")  # data issue, not an outage
        db.execute("INSERT OR REPLACE INTO sent VALUES (?, ?, ?, ?, ?)", (key, platform, post["url"], outcome, now_ms()))
        db.commit()
        stats["sent"] += 1
        stats["outcomes"][outcome] = stats["outcomes"].get(outcome, 0) + 1


# ---------------------------------------------------------------- 专项处置关键词
def next_queries(queries, searched, limit):
    """Never searched first (a topic just opened), then the longest waiting."""
    return sorted(queries, key=lambda q: searched.get(q, 0))[:limit]


def file_posts(cfg, platform, posts):
    """Straight into the topics. Returns (how many entries were added, what went wrong)."""
    added = 0
    for start in range(0, len(posts), 50):
        status, body = post_json(cfg, "/special/posts", {"posts": [
            {"channel": platform, "url": p["url"], "title": p["title"][:300], "text": p["text"][:500], "publishedAt": p["publishedAt"],
             "access": "public", "completenessVerified": False, "collector": "local_browser",
             **({"platform": p["platform"]} if p.get("platform") else {}),
             **({"metrics": p["metrics"]} if p.get("metrics") else {})} for p in posts[start:start + 50]]})
        if status != 200:
            return added, f"HTTP {status} {str(body.get('error', ''))[:120]}"
        added += sum(body["added"].values())
    return added, None


def rule_key(rule):
    return hashlib.sha256(json.dumps(rule, ensure_ascii=False).encode()).hexdigest()[:16]


def topic_words(rules, text):
    """Whether the text has a word of every group of some topic."""
    lowered = text.lower()
    return any(all(any(word in lowered for word in group) for group in rule) for rule in rules)


def collect_topics(cfg, db, state, started, platform, queries, search, dry_run=False, body_of=None):
    """Searches one site with the topics' own words. The server files every post that contains them, also those the general
    feed leaves out; recent ones go to the general feed as well. `body_of` reads a 小红书 note, whose search result is a title only."""
    stats = {"found": 0, "fresh": 0, "sent": 0, "outcomes": {}, "errors": [], "capped": False, "searches": 0, "filed": 0}
    everywhere = state.setdefault("topicSearched", {})
    searched = {q: at for q, at in (everywhere.get(platform) or {}).items() if q in queries}
    floors = (state.get("topicFloor") or {}).get(platform) or {}  # older posts of these searches are left out on purpose
    opened = state.setdefault("xhsTopicOpened", {}) if body_of else {}
    for query in next_queries(queries, searched, TOPIC_SEARCHES[platform]):
        try:
            posts = search(query, max(started - TOPIC_WINDOW_MS, searched.get(query, 0) - 3600_000))
        except NeedsUser as reason:
            stats["errors"].append(str(reason))
            break
        except Exception as error:  # network hiccup on one search
            stats["errors"].append(f"{query}: {str(error)[:160]}")
            continue
        stats["searches"] += 1
        stats["found"] += len(posts)
        posts = [p for p in posts if (p["publishedAt"] or started) >= floors.get(query, 0)]
        blocked = None
        for post in posts if body_of else ():
            if (len(opened) - stats.setdefault("openedBefore", len(opened)) >= XHS_TOPIC_BODIES or post["noteId"] in opened or not post["token"]
                    or not post["publishedAt"] or post["publishedAt"] < started - TOPIC_WINDOW_MS or mentions(query, post["title"])
                    or not any(mentions(part, post["title"]) for part in query.split())):
                continue
            time.sleep(random.uniform(4, 8))
            opened[post["noteId"]] = started
            try:
                post["text"] += "\n" + (body_of(post["noteId"], post["token"]) or "")
            except NeedsUser as reason:
                blocked = str(reason)
                break
            except Exception as error:
                stats["errors"].append(f"{query}: {str(error)[:160]}")
        hits = [p for p in posts if p["publishedAt"] and started - TOPIC_WINDOW_MS <= p["publishedAt"] <= started + 3600_000
                and len(p["text"].strip()) >= 8 and mentions(query, p["title"] + " " + p["text"])]
        stats["fresh"] += len(hits)
        if dry_run:
            stats.setdefault("samples", []).extend(
                f"{dt.datetime.fromtimestamp(p['publishedAt'] / 1000, BJ):%m-%d %H:%M} {p['title'][:30]}" for p in hits[:3])
            continue
        if hits:
            added, problem = file_posts(cfg, platform, hits)
            stats["filed"] += added
            if problem:
                stats["errors"].append(f"{query}: {problem}")
                continue  # not marked as searched: the next round tries it again
            if not stats["capped"] and not stats.get("offline"):
                deliver(cfg, db, platform, [p for p in hits if p["publishedAt"] >= started - WINDOW_MS + 3600_000
                                           and any(mentions(k, p["title"] + " " + p["text"]) for k in KEYWORDS)], stats)
        if blocked:
            stats["errors"].append(blocked)
            state["xhsBodyPausedUntil"] = started + XHS_BODY_PAUSE_MS
            break
        searched[query] = started
        time.sleep(random.uniform(2, 4))
    stats.pop("openedBefore", None)
    if body_of:
        state["xhsTopicOpened"] = {n: at for n, at in opened.items() if at > started - TOPIC_WINDOW_MS}
    if not dry_run:
        everywhere[platform] = searched
    return stats


def topics_from_percent(cfg, page, base, state, started, rules, dry_run):
    """抖音, 快手, 知乎, 头条, 微信 and the others: 百分点 holds their posts already, so pick out those with a topic's words,
    sensitive or not. A new or changed topic looks back 7 days, the others go on from where they were."""
    last = state.get("percentTopics") or {}
    starts = [(rule, last.get(rule_key(rule), 0) - 3600_000) for rule in rules]  # by storing time, as in collect_percent
    since = started - (WINDOW_MS if all(at > 0 for _, at in starts) else TOPIC_WINDOW_MS)
    hits, seen = [], 0
    for end in range(started, since, -86400_000):  # a day at a time: one query returns at most 2,000 posts
        posts = percent_posts(percent_list(page, base, max(since, end - 86400_000), end, False))
        seen += len(posts)
        for post in posts:
            post["text"] = re.sub(r"^(?:【[^】]{1,12}】)?(?:@(?:腾讯|微信)[^：]{0,10}：)?", "", post["text"])  # the platform's own name is not the author's word
            due = [rule for rule, at in starts if post["storedAt"] >= at]
            if len(post["text"].strip()) >= 8 and topic_words(due, f"{post['title']} {post['text'][:300]}"):
                hits.append(post)
    if dry_run:
        platforms = {}
        for post in hits:
            platforms[post["label"]] = platforms.get(post["label"], 0) + 1
        return {"topicSeen": seen, "topicHits": len(hits), "topicPlatforms": platforms}
    added, problem = file_posts(cfg, "percent", hits)
    if not problem:
        state["percentTopics"] = {rule_key(rule): started for rule in rules}
    return {"topicSeen": seen, "topicHits": len(hits), "filed": added, **({"topicError": problem} if problem else {})}


# ---------------------------------------------------------------- commands
def browser(playwright, headless=True):
    PROFILE.mkdir(parents=True, exist_ok=True)
    # Use the macOS keychain like normal Chrome does, so cookies saved by a plain Chrome window
    # (login-browser) and by this collector stay readable to both instead of being discarded.
    return playwright.chromium.launch_persistent_context(
        str(PROFILE), channel="chrome", headless=headless, locale="zh-CN", timezone_id="Asia/Shanghai",
        viewport={"width": 1280, "height": 900}, ignore_default_args=["--use-mock-keychain"])


def due_later(at):
    """Platforms this hour's round leaves out."""
    return () if dt.datetime.fromtimestamp(at / 1000, BJ).hour in SLOW_HOURS else SLOW_PLATFORMS


def run(args):
    cfg = None if args.dry_run else config()
    lock = open(ROOT / "run.lock", "w")
    try:
        # A topic opened while a round is running waits for it; everything else gives way.
        fcntl.flock(lock, fcntl.LOCK_EX | (0 if getattr(args, "wait", False) else fcntl.LOCK_NB))
    except BlockingIOError:
        log("skip", reason="another run is active")
        return 0
    db = outbox()
    started = now_ms()
    report = {}
    try:
        state = json.loads(STATE.read_text())
    except (OSError, ValueError):
        state = {}
    # Page back to the previous successful run (capped at 48h) so overnight gaps are covered.
    since = {name: max(started - WINDOW_MS, int(state.get(f"{name}SuccessAt") or 0)) for name in ("weibo", "bilibili")}
    selected = set(args.platforms.split(",")) if getattr(args, "platforms", None) else None
    resting = due_later(started) if not selected else ()
    with sync_playwright() as playwright:
        context = browser(playwright)
        page = context.new_page()
        if not selected or "market" in selected:
            # Prices first: the cron worker evaluates market alerts at :15, ten minutes after this run starts.
            try:
                stats = collect_market(cfg, state, args.dry_run)
            except Exception as error:
                stats = {"found": 0, "errors": [f"{type(error).__name__}: {str(error)[:160]}"]}
            report["market"] = {"discovered": stats["found"], **({"error": stats["errors"][0]} if stats["errors"] else {})}
            log("platform", platform="market", **stats)
        rules = []
        if not selected or selected & {"topics", "percent"}:
            status, body = request_json(cfg or config(), "/special/queries")
            if status != 200:
                log("platform", platform="topics", errors=[f"queries HTTP {status}"])
                body = {}
            rules = body.get("rules") or []
            topic_searches = {
                "weibo": lambda query, since_ms: search_weibo(page, context, query, since_ms),
                "tieba": lambda query, since_ms: search_tieba(page, query),
                "bilibili": lambda query, since_ms: search_bilibili(page, query, since_ms),
                "xiaohongshu": lambda query, since_ms: search_xhs(page, query),
            }
            for platform, search in topic_searches.items() if body.get("queries") and (not selected or "topics" in selected) else ():
                # 小红书 keeps its slower rhythm, also when a topic was just opened.
                if platform == "xiaohongshu" and (platform in resting or (selected and platform not in selected)
                                                  or started < int(state.get("xhsBodyPausedUntil") or 0)):
                    continue
                try:
                    log("platform", platform="topics", site=TOPIC_NAMES[platform], **collect_topics(
                        cfg, db, state, started, platform, body["queries"], search, args.dry_run,
                        (lambda note_id, token: xhs_note_body(page, note_id, token)) if platform == "xiaohongshu" else None))
                except Exception as error:
                    log("platform", platform="topics", site=TOPIC_NAMES[platform], errors=[f"{type(error).__name__}: {str(error)[:160]}"])
        searches = (
            ("weibo", KEYWORDS, lambda kw: search_weibo(page, context, kw, since["weibo"])),
            ("tieba", TIEBA_KEYWORDS, lambda kw: search_tieba(page, kw)),
            ("bilibili", BILI_KEYWORDS, lambda kw: search_bilibili(page, kw, since["bilibili"])),
            ("xiaohongshu", XHS_KEYWORDS, lambda kw: search_xhs(page, kw)),
        )
        for platform, keywords, search in searches:
            if platform in resting or (selected and platform not in selected):
                continue
            stats = {"found": 0, "fresh": 0, "sent": 0, "outcomes": {}, "errors": [], "capped": False}
            for keyword in keywords:
                try:
                    posts = search(keyword)
                except NeedsUser as reason:
                    stats["errors"].append(str(reason))
                    break  # same cause for every keyword; don't hammer the site
                except Exception as error:  # network hiccup on one keyword
                    stats["errors"].append(f"{keyword}: {str(error)[:160]}")
                    continue
                stats["found"] += len(posts)
                # 1h margin: the ingest worker re-checks the 48h window minutes later, at delivery.
                fresh = [p for p in posts if p["publishedAt"] and started - WINDOW_MS + 3600_000 <= p["publishedAt"] <= started + 3600_000
                         and mentions(keyword, p["title"] + " " + p["text"])]
                stats["fresh"] += len(fresh)
                blocked = None
                if (platform == "xiaohongshu" and not stats["capped"] and not stats.get("offline")
                        and started >= int(state.get("xhsBodyPausedUntil") or 0)):
                    try:
                        add_xhs_bodies([p for p in fresh if not was_sent(db, p)], stats,
                                       lambda note_id, token: xhs_note_body(page, note_id, token))
                    except NeedsUser as reason:
                        blocked = str(reason)
                        stats["errors"].append(blocked)
                        state["xhsBodyPausedUntil"] = started + XHS_BODY_PAUSE_MS
                if args.dry_run:
                    stats.setdefault("samples", []).extend(
                        f"{dt.datetime.fromtimestamp(p['publishedAt'] / 1000, BJ):%m-%d %H:%M} {p['title'][:30]}" for p in fresh[:2])
                elif not stats["capped"] and not stats.get("offline"):
                    deliver(cfg, db, platform, fresh, stats)
                if blocked:
                    break  # titles found so far are stored; leave the site alone until the next round
                time.sleep(random.uniform(3, 7))
            report[platform] = {"discovered": stats["found"], **({"error": stats["errors"][0]} if stats["errors"] else {})}
            if platform in since and stats["found"] > 0 and not stats.get("offline") and not stats.get("unsent") and not args.dry_run:
                state[f"{platform}SuccessAt"] = started
            log("platform", platform=platform, **stats)
        if "xiaohongshu" not in resting and not selected and not args.dry_run and started >= int(state.get("xhsBodyPausedUntil") or 0):
            try:
                log("platform", platform="xhs_pictures", **xhs_pictures(cfg, page, state, started))
            except NeedsUser as reason:
                state["xhsBodyPausedUntil"] = started + XHS_BODY_PAUSE_MS
                log("platform", platform="xhs_pictures", errors=[str(reason)])
            except Exception as error:
                log("platform", platform="xhs_pictures", errors=[f"{type(error).__name__}: {str(error)[:160]}"])
        for name, collect in (
            ("percent", lambda: collect_percent(page, cfg, db, state, started, args.dry_run, rules)),
            ("genoptima", lambda: collect_genoptima(page, cfg, state, args.dry_run)),
        ):
            if name in resting or (selected and name not in selected):
                continue
            try:
                stats = collect()
            except NeedsUser as reason:
                stats = {"found": 0, "errors": [str(reason)]}
            except Exception as error:
                stats = {"found": 0, "errors": [f"{type(error).__name__}: {str(error)[:160]}"]}
            # GenOptima answers arrive in a couple of daily batches; count only answers newer than before.
            discovered = stats.get("new", stats["found"]) if name == "genoptima" else stats["found"]
            report[name] = {"discovered": discovered, **({"error": stats["errors"][0]} if stats["errors"] else {})}
            # Posts left unsent (cap, server error, claim in progress): keep the old start so the next run picks them up.
            if name == "percent" and not stats["errors"] and not stats.get("capped") and not stats.get("unsent") and not args.dry_run:
                state["percentSuccessAt"] = started
            log("platform", platform=name, **stats)
        context.close()
    if args.dry_run:
        log("dry-run done", report=report)
        return 0
    STATE.write_text(json.dumps(state))
    status = post_json(cfg, "/report", {"platforms": report})[0] if report else 200
    summary = {"started": started, "finished": now_ms(), "report": report, "heartbeat": status}
    (ROOT / "last-run.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2))
    with open(ROOT / "runs.jsonl", "a") as runs:
        runs.write(json.dumps(summary, ensure_ascii=False) + "\n")
    log("done", heartbeat=status)
    return 0


def weibo_logged_in(context):
    return any(c["name"] == "SUB" and c["value"] and "weibo" in c["domain"] for c in context.cookies())


def login_xhs():
    with sync_playwright() as playwright:
        context = browser(playwright, headless=False)
        page = context.pages[0] if context.pages else context.new_page()
        me, _stop = capture_json(page, "/user/me")
        page.goto(XHS_HOME, wait_until="domcontentloaded", timeout=60_000)
        print("请在弹出的 Chrome 窗口里用小红书 App 扫码登录（最多等 5 分钟）……", flush=True)
        deadline = time.time() + 300
        # The page asks /user/me again once the QR login completes; wait for guest=false.
        while time.time() < deadline and xhs_guest_flag(me[-1:]) is not False:
            page.wait_for_timeout(3000)
        if xhs_guest_flag(me[-1:]) is not False:
            context.close()
            raise SystemExit("没有检测到小红书登录，请重试")
        page.wait_for_timeout(3000)
        try:
            posts = search_xhs(page, XHS_KEYWORDS[0])
            print(f"登录成功，测试搜索拿到 {len(posts)} 条笔记。", flush=True)
        except NeedsUser as reason:
            print(f"已登录，但搜索还不通：{reason}", flush=True)
        context.close()
    return 0


def login_vendor(name):
    """The user signs in themselves in a visible window; we only wait until the site lets them in."""
    login_url, prompt, done = {
        "percent": (PERCENT_LOGIN, "请在弹出的 Chrome 窗口里登录百分点（微信扫码或手机验证码）",
                    lambda url: "mf.percent.cn" in url and "/user/login" not in url),
        "genoptima": (GENO_LOGIN, "请在弹出的 Chrome 窗口里登录智推时代 GenOptima（手机验证码）",
                      lambda url: "zhituishidai.com" in url and not url.rstrip("/").endswith("/login") and "/login?" not in url),
    }[name]
    with sync_playwright() as playwright:
        context = browser(playwright, headless=False)
        page = context.pages[0] if context.pages else context.new_page()
        page.goto(login_url, wait_until="domcontentloaded", timeout=60_000)
        print(prompt + "（最多等 5 分钟）……", flush=True)
        deadline = time.time() + 300
        while time.time() < deadline and not done(page.url):
            page.wait_for_timeout(2000)
        if not done(page.url):
            context.close()
            raise SystemExit("没有检测到登录，请重试")
        page.wait_for_timeout(3000)
        try:
            if name == "percent":
                base = percent_session(page)
                data = percent_query(page, base, now_ms() - 86400_000, now_ms(), True, limit=1)
                print(f"登录成功，近 24 小时敏感信息 {data.get('allDocNumber')} 条。", flush=True)
            else:
                base, auth = geno_session(page)
                result = page.evaluate(GENO_JS, [GENO_RECORDS, {**base, "time_range": "1d", "limit": 1, "offset": 0}, auth])
                total = ((result.get("data") or {}).get("data") or {}).get("total")
                print(f"登录成功，近 1 天 AI 问答 {total} 条。", flush=True)
        except (NeedsUser, RuntimeError) as reason:
            print(f"已登录，但读取数据还不通：{reason}", flush=True)
        session_only = [c["name"] for c in context.cookies() if c.get("expires", -1) in (-1, 0)
                        and any(d in c["domain"] for d in ("percent.cn", "zhituishidai.com"))]
        if session_only:
            print(f"提示：有 {len(session_only)} 个会话级 Cookie，关闭浏览器后可能失效，下一轮采集会验证。", flush=True)
        context.close()
    return 0


def login(args):
    if args.platform == "xiaohongshu":
        return login_xhs()
    if args.platform in VENDORS:
        return login_vendor(args.platform)
    with sync_playwright() as playwright:
        context = browser(playwright, headless=False)
        page = context.pages[0] if context.pages else context.new_page()
        page.goto(WEIBO_LOGIN_URL, wait_until="domcontentloaded", timeout=60_000)
        print("请在弹出的 Chrome 窗口里用微博 App 扫码登录（最多等 5 分钟）……", flush=True)
        deadline = time.time() + 300
        while time.time() < deadline and not weibo_logged_in(context):
            page.wait_for_timeout(2000)
        if not weibo_logged_in(context):
            context.close()
            raise SystemExit("没有检测到登录，请重试")
        # Let the SSO hop set m.weibo.cn cookies too, then verify the search API.
        page.goto("https://m.weibo.cn/", wait_until="domcontentloaded", timeout=60_000)
        page.wait_for_timeout(4000)
        try:
            posts = search_weibo(page, context, KEYWORDS[0], now_ms() - 3600_000)
            print(f"登录成功，测试搜索拿到 {len(posts)} 条微博。", flush=True)
        except NeedsUser as reason:
            print(f"已登录，但搜索接口还不通：{reason}", flush=True)
        context.close()
    return 0


CHROME_APP = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
LOGIN_PAGES = {
    "weibo": WEIBO_LOGIN_URL, "xiaohongshu": XHS_HOME, "percent": PERCENT_LOGIN, "genoptima": GENO_LOGIN,
}


def login_browser(args):
    """Open a plain (not automated) Chrome on the collector profile with the chosen login pages;
    the user signs in there and quits Chrome (⌘Q), then each site is checked headlessly."""
    import subprocess
    names = args.sites.split(",") if args.sites else list(LOGIN_PAGES)
    urls = [LOGIN_PAGES[name] for name in names]
    print("已打开普通 Chrome：请在各标签页登录（" + "、".join(names) + "），全部完成后按 ⌘Q 退出这个 Chrome。", flush=True)
    subprocess.run([CHROME_APP, f"--user-data-dir={PROFILE}", "--no-first-run", "--new-window", *urls], check=False)
    with sync_playwright() as playwright:
        context = browser(playwright)
        page = context.new_page()
        for name in names:
            try:
                if name == "weibo":
                    ok = weibo_logged_in(context)
                    print(f"微博：{'已登录' if ok else '未检测到登录'}", flush=True)
                elif name == "xiaohongshu":
                    me, stop = capture_json(page, "/user/me")
                    page.goto(XHS_HOME, wait_until="domcontentloaded", timeout=45_000)
                    page.wait_for_timeout(4000)
                    stop()
                    print(f"小红书：{'已登录' if xhs_guest_flag(me) is False else '未检测到登录'}", flush=True)
                elif name == "percent":
                    base = percent_session(page)
                    data = percent_query(page, base, now_ms() - 86400_000, now_ms(), True, limit=1)
                    print(f"百分点：已登录，近 24 小时敏感信息 {data.get('allDocNumber')} 条", flush=True)
                elif name == "genoptima":
                    base, auth = geno_session(page)
                    result = page.evaluate(GENO_JS, [GENO_RECORDS, {**base, "time_range": "1d", "limit": 1, "offset": 0}, auth])
                    total = ((result.get("data") or {}).get("data") or {}).get("total")
                    print(f"智推时代：已登录，近 1 天 AI 问答 {total} 条", flush=True)
            except (NeedsUser, RuntimeError) as reason:
                print(f"{name}：{reason}", flush=True)
        context.close()
    return 0


def status(_args):
    last = ROOT / "last-run.json"
    print(last.read_text() if last.exists() else "还没有运行记录")
    return 0


# ---------------------------------------------------------------- 行业动态 agent
INDUSTRY_STATE = ROOT / "industry-state.json"
INDUSTRY_STATE_KEYS = ("industryMarks", "macroBackfilled", "industryMetricsAt", "industryMetricsBackfilled")


def run_industry(args):
    """行业动态 agent (own launchd job, every 15 minutes): feeds, macro prices, daily numbers.
    No browser and its own lock/state file, so it runs alongside the slower browser collection."""
    cfg = config()
    lock = open(ROOT / "industry.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log("skip", reason="another industry run is active")
        return 0
    try:
        state = json.loads(INDUSTRY_STATE.read_text())
    except (OSError, ValueError):
        # First run: take over the marks the browser collector kept before 2026-11-11.
        try:
            old = json.loads(STATE.read_text())
        except (OSError, ValueError):
            old = {}
        state = {k: old[k] for k in INDUSTRY_STATE_KEYS if k in old}
    try:
        stats = industry.collect(cfg, state, args.dry_run, post_json, SSL_CONTEXT)
    except Exception as error:
        stats = {"found": 0, "errors": [f"{type(error).__name__}: {str(error)[:160]}"]}
    log("platform", platform="industry", **stats)
    if args.dry_run:
        return 0
    INDUSTRY_STATE.write_text(json.dumps(state))
    # One flaky feed is normal; only a failed upload or no items at all count as an error.
    fatal = next((e for e in stats["errors"] if "上传失败" in e), None) or (stats["errors"][0] if stats["errors"] and not stats["found"] else None)
    status, _ = post_json(cfg, "/report", {"platforms": {"industry": {"discovered": stats["found"], **({"error": fatal[:200]} if fatal else {})}}})
    log("done", heartbeat=status)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    run_parser = sub.add_parser("run")
    run_parser.add_argument("--dry-run", action="store_true", help="search only; send nothing")
    run_parser.add_argument("--platforms", help="comma-separated subset, e.g. bilibili,xiaohongshu; topics = the 专项处置 words")
    run_parser.add_argument("--wait", action="store_true", help="wait for a running round instead of giving way")
    run_parser.set_defaults(func=run)
    login_parser = sub.add_parser("login")
    login_parser.add_argument("platform", choices=["weibo", "xiaohongshu", "percent", "genoptima"])
    login_parser.set_defaults(func=login)
    plain = sub.add_parser("login-browser", help="sign in with a plain Chrome window (for sites that reject automated windows)")
    plain.add_argument("--sites", help="comma-separated: weibo,xiaohongshu,percent,genoptima (default all)")
    plain.set_defaults(func=login_browser)
    sub.add_parser("status").set_defaults(func=status)
    industry_parser = sub.add_parser("industry", help="行业动态 agent: feeds, macro prices, daily numbers (no browser)")
    industry_parser.add_argument("--dry-run", action="store_true", help="fetch only; send nothing")
    industry_parser.set_defaults(func=run_industry)
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
