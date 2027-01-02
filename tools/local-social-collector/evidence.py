"""专项处置取证：给台账新帖截图，并复查旧链接是否失效。

Opens every link in a fresh, signed-out headless browser, so the collector's logged-in profile is never used
or put at risk. A login or verification wall is reported as such: it is neither evidence nor a dead link.

  evidence.py run [--limit 200] [--minutes 30]
  evidence.py rush                         a topic was just opened by hand: collect and photograph now
  evidence.py try URL PLATFORM OUT.jpg     check one link by hand; sends nothing
"""
import argparse
import datetime as dt
import fcntl
import json
import random
import re
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import certifi
from playwright.sync_api import sync_playwright

ROOT = Path.home() / "Library/Application Support/TronGeo/local-social-collector"
SHELL = Path.home() / ".local/share/chrome-headless-shell-mac-arm64/chrome-headless-shell"
SSL_CONTEXT = ssl.create_default_context(cafile=certifi.where())
BJ = dt.timezone(dt.timedelta(hours=8))
MAX_HEIGHT = 4000
MAX_BYTES = 3_800_000
RUSH_PLATFORMS = "weibo,topics,tieba,bilibili,percent"  # 小红书 keeps its slower rhythm
STOP_AFTER_WALLS = 4  # per platform and round: a site that keeps refusing is left alone

GONE = re.compile(
    r"内容不存在|暂无查看权限|该内容已被发布者删除|此内容因违规|此内容被投诉|微博不存在|已被作者删除|该微博已被删除|抱歉，此微博已|文章已删除|内容已被删除|"
    r"作品不存在|视频不存在|作品已删除|你要观看的视频不存在|视频去哪了|稿件不可见|啊叻？视频不见了|该帖子已被删除|贴子已被删除|该内容已删除|"
    r"访问的内容不存在|该视频已经删除|你访问的页面不见了|页面不存在|内容已下线|文章不存在|该文章已被删除|此帖子已被|这个帖子来自已被冻结|帖子不存在")
# Said by the player itself; the page around it is long, so these count on a page of any length.
GONE_ANYWHERE = re.compile(r"你要观看的(视频|图文|内容)不存在")
WALL = re.compile(
    r"环境异常|确认您是人类|Human Verification|完成验证后即可|安全验证|拖动滑块|请完成验证|验证码|Request blocked|访问被阻断|403 ERROR|Access denied|Just a moment|"
    r"verify you are human|Verifying you are human|访问频次过高|系统繁忙|请在微信客户端打开|当前微信版本较低|安全限制|当前笔记暂时无法浏览|"
    r"需要登录才能|暂时限制本次访问", re.I)
WALL_URL = re.compile(r"captcha|wappass|/verify|passport\.|/login|/signin|visitor", re.I)
NOT_FOUND = re.compile(r"^\s*(404|not found)\b|404 not found|page not found", re.I)

SELECTORS = {
    "X": "article",
    "微博": ".card.m-panel, .card9, .weibo-main, article",
    "头条": ".article-content, .wtt-content, .video-content, .video-detail-container .left-content, article",
    "微信公众号": "#js_article, #img-content",
    "知乎": ".QuestionAnswer-content, .Post-Main, article",
}
TEXT_PLATFORMS = ("微博", "头条")  # whose posts can be complained about: the review reads the whole post
MAX_TEXT = 3000
# Login prompts and QR codes float over the post; a floating element that holds the post itself stays.
HIDE_FLOATING = """() => { document.querySelectorAll('xg-gesture-tips').forEach(e => e.remove()); const all = document.body.innerText.length || 1; document.querySelectorAll('body *').forEach(e => {
  const s = getComputedStyle(e); const floats = s.position === 'fixed' || (s.position === 'absolute' && Number(s.zIndex) >= 999);
  if (floats && e.innerText.length < all * 0.3 && !e.querySelector('video')) e.style.setProperty('display', 'none', 'important'); }); }"""


def log(event, **fields):
    print(json.dumps({"at": dt.datetime.now(BJ).isoformat(timespec="seconds"), "event": event, **fields}, ensure_ascii=False), flush=True)


def page_url(url, platform):
    """The signed-out page that shows the post itself."""
    if platform == "X":
        found = re.search(r"/status/(\d+)", url)
        if found:
            return f"https://platform.twitter.com/embed/Tweet.html?id={found[1]}&lang=zh-cn&dnt=true"
    if platform == "微博":
        found = re.search(r"weibo\.c(?:n|om)/(?:detail|status|\d+)/([A-Za-z0-9]+)", url)
        if found:
            return f"https://m.weibo.cn/status/{found[1]}"
    return url


def judge(platform, http, final_url, title, text, post_id=None):
    """ok / gone / missing / wall / error, from what the page shows. Unsure always means wall or error, never gone."""
    head = f"{title}\n{text[:600]}"
    path = urllib.parse.urlparse(final_url).path
    if GONE_ANYWHERE.search(text):
        return "gone"
    if WALL_URL.search(path) or http in (401, 403, 412, 418, 429, 432) or WALL.search(head):
        return "wall"
    if http and http >= 500:
        return "error"
    # Only a page with little else on it is a deletion notice; a post may quote the same words.
    if GONE.search(head) and len(text.strip()) < 600:
        return "gone"
    if http in (404, 410) or (NOT_FOUND.search(title or text[:80]) and len(text.strip()) < 600):
        return "missing"
    # X's embed shows only this line for a removed post; Toutiao sends a removed one to its front page.
    if platform == "X" and text.strip() in ("未找到", "Not found"):
        return "missing"
    if platform == "头条" and post_id and post_id not in final_url:
        return "missing" if path in ("", "/") else "error"
    if len(text.strip()) < 8:
        return "error"
    return "ok"


def post_text(page, platform):
    """The post's own words, without the comments and recommendations around it."""
    if platform not in TEXT_PLATFORMS:
        return ""
    body = page.locator(SELECTORS[platform]).first.inner_text()
    title = re.sub(r"\s*[-_|]\s*今日头条$", "", page.title()).strip() if platform == "头条" else ""
    text = body if not title or title[:20] in body else f"{title}\n{body}"
    return re.sub(r"\s*\n\s*", "\n", re.sub(r"[ \t\u200b]+", " ", text)).strip()[:MAX_TEXT]


def capture(page, url, platform, want_shot):
    """Returns (status, jpeg bytes or None, note, the post's text)."""
    target = page_url(url, platform)
    response = page.goto(target, wait_until="domcontentloaded", timeout=30_000)
    selector = SELECTORS.get(platform)
    try:
        page.wait_for_selector(selector or "body", timeout=9_000)
    except Exception:
        pass
    try:
        page.wait_for_load_state("networkidle", timeout=5_000)
    except Exception:
        pass
    if platform == "抖音":  # the player fills in late: wait for the post's date or the "gone" line
        try:
            page.wait_for_function("() => /发布时间|不存在/.test(document.body.innerText)", timeout=9_000)
        except Exception:
            pass
    text = page.inner_text("body")
    post_id = (re.findall(r"\d{12,}", url) or [None])[-1]
    status = judge(platform, response.status if response else 0, page.url, page.title(), text, post_id)
    if status == "ok" and platform in ("X", "微博", "头条", "微信公众号") and not page.locator(selector).count():
        status = "error"  # loaded, but the post is not on it
    if status == "ok" and platform == "抖音" and "发布时间" not in text:
        status = "error"
    note, words = text[:80].replace("\n", " "), post_text(page, platform) if status == "ok" else ""
    if status not in ("ok", "gone") or not want_shot:
        return status, None, note, words
    page.evaluate(HIDE_FLOATING)
    page.evaluate("""async () => { await Promise.race([Promise.all([...document.images].map(i => i.complete ||
      new Promise(r => { i.onload = i.onerror = r; }))), new Promise(r => setTimeout(r, 4000))]); }""")
    clip = None
    if status == "ok" and selector and page.locator(selector).count():
        box = page.locator(selector).first.bounding_box()
        if box and box["height"] > 40:
            top = max(0, box["y"] + page.evaluate("scrollY") - 8)
            clip = {"x": max(0, box["x"] - 8), "y": top, "width": box["width"] + 16, "height": min(box["height"] + 16, MAX_HEIGHT)}
    for quality in (82, 60, 40):
        options = {"type": "jpeg", "quality": quality}
        image = page.screenshot(full_page=True, clip=clip, **options) if clip else page.screenshot(**options)
        if len(image) <= MAX_BYTES:
            return status, image, note, words
    return "error", None, "截图过大", words


class Browser:
    """A new signed-out context per link, so one site's cookies never follow to the next."""

    def __init__(self, playwright):
        self.browser = playwright.chromium.launch(executable_path=str(SHELL)) if SHELL.exists() else playwright.chromium.launch(channel="chrome")

    def check(self, url, platform, want_shot):
        narrow = platform in ("X", "微博")
        context = self.browser.new_context(viewport={"width": 560 if narrow else 960, "height": 1300}, device_scale_factor=1.5,
                                           locale="zh-CN", timezone_id="Asia/Shanghai")
        try:
            return capture(context.new_page(), url, platform, want_shot)
        except Exception as error:
            return "error", None, str(error)[:120], ""
        finally:
            context.close()


def request(cfg, path, headers=None, body=None):
    req = urllib.request.Request(cfg["endpoint"].rstrip("/") + path, data=body, method="GET" if body is None else "POST",
                                 headers={"Authorization": f"Bearer {cfg['token']}", "User-Agent": "trongeo-local-collector/1.0", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=60, context=SSL_CONTEXT) as response:
            return response.status, json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as error:
        try:
            return error.code, json.loads(error.read() or b"{}")
        except ValueError:
            return error.code, {}


def send(cfg, url, status, image):
    result = urllib.parse.quote(json.dumps({"url": url, "status": status, "shot": bool(image)}, ensure_ascii=False))
    return request(cfg, "/special/result", {"X-Special-Result": result, "Content-Type": "image/jpeg" if image else "application/octet-stream"}, image or b"")


def interleave(tasks):
    """Spread each platform's links over the round instead of hitting one site in a row."""
    queues = {}
    for task in tasks:
        queues.setdefault(task["platform"], []).append(task)
    ordered = []
    while queues:
        for name in list(queues):
            ordered.append(queues[name].pop(0))
            if not queues[name]:
                del queues[name]
    return ordered


def check_all(cfg, tasks, minutes):
    """Opens every link, photographs what needs a picture and reports each result."""
    tasks = interleave(tasks)
    deadline = time.time() + minutes * 60
    counts, walls, unsent, shots, texts = {}, {}, 0, 0, 0
    with sync_playwright() as playwright:
        browser = Browser(playwright)
        for task in tasks:
            platform = task["platform"]
            if time.time() > deadline:
                break
            if walls.get(platform, 0) >= STOP_AFTER_WALLS:
                continue
            state, image, note, words = browser.check(task["url"], platform, task["shot"])
            walls[platform] = walls.get(platform, 0) + 1 if state == "wall" else 0
            http, answer = send(cfg, task["url"], state, image)
            if http != 200:
                unsent += 1
                log("result_failed", http=http, error=answer.get("error"))
                if unsent >= 5:
                    break
            elif task.get("text") and state not in ("gone", "missing"):
                # Sent also when empty: the server then knows it was tried.
                http, answer = request(cfg, "/special/text", {"Content-Type": "application/json"},
                                       json.dumps({"url": task["url"], "text": words}, ensure_ascii=False).encode())
                texts += bool(words) and http == 200
                if http != 200:
                    log("text_failed", http=http, error=answer.get("error"))
            counts[state] = counts.get(state, 0) + 1
            shots += bool(image) and http == 200
            if state in ("gone", "missing", "wall"):
                log("link", state=state, platform=platform, url=task["url"][:120], note=note[:60])
            time.sleep(random.uniform(1.5, 3.5))
        browser.browser.close()
    return counts, shots, texts, unsent


def run(args):
    cfg = json.loads((ROOT / "config.json").read_text())
    lock = open(ROOT / "evidence.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log("skip", reason="another evidence run is active")
        return 0
    status, body = request(cfg, f"/special/tasks?limit={args.limit}")
    if status != 200:
        log("tasks_failed", http=status, error=body.get("error"))
        return 1
    counts, shots, texts, unsent = check_all(cfg, body["tasks"], args.minutes)
    done = sum(counts.values())
    request(cfg, "/report", {"Content-Type": "application/json"}, json.dumps({"platforms": {"special": {
        "discovered": done, **({"error": f"取证结果上传失败 {unsent} 条"} if unsent else {})}}}).encode())
    log("done", tasks=len(body["tasks"]), checked=done, shots=shots, texts=texts, unsent=unsent, **counts)
    return 0


def rush_collection(minute):
    """What to collect right away. The scheduled round starts at :05 and two cannot run at once."""
    if minute >= 57 or minute < 5:
        return None  # it is about to start and searches the new topic's words first
    if minute < 15:
        return ["--platforms", "topics,percent", "--wait"]  # it may have passed that step already
    return ["--platforms", RUSH_PLATFORMS]


def rush(args):
    """A topic just opened by hand: collect and photograph now instead of at the next round. Looks every minute, usually for nothing."""
    cfg = json.loads((ROOT / "config.json").read_text())
    status, body = request(cfg, "/special/rush")
    if status != 200 or not (body.get("start") or body.get("tasks")):
        return 0 if status == 200 else 1
    status, work = request(cfg, "/special/rush", {"Content-Type": "application/json"}, b"{}")
    if status != 200:
        log("rush_failed", http=status, error=work.get("error"))
        return 1
    # Beside the pictures, in its own browser.
    wanted = rush_collection(dt.datetime.now(BJ).minute) if work.get("start") else None
    collector = subprocess.Popen([sys.executable, str(ROOT / "collector.py"), "run", *wanted], stdout=subprocess.DEVNULL) if wanted else None
    if work["tasks"]:
        counts, shots, texts, unsent = check_all(cfg, work["tasks"], args.minutes)
        request(cfg, "/special/rush", {"Content-Type": "application/json"}, b'{"done": true}')
        log("rush", tasks=len(work["tasks"]), shots=shots, texts=texts, unsent=unsent, **counts)
    if collector:
        log("rush_collected", code=collector.wait())
    return 0


def try_one(args):
    with sync_playwright() as playwright:
        state, image, note, words = Browser(playwright).check(args.url, args.platform, True)
    if image:
        Path(args.out).write_bytes(image)
    log("try", state=state, bytes=len(image or b""), note=note, text=words)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(required=True)
    runner = sub.add_parser("run")
    runner.add_argument("--limit", type=int, default=200)
    runner.add_argument("--minutes", type=float, default=30)
    runner.set_defaults(func=run)
    hurry = sub.add_parser("rush")
    hurry.add_argument("--minutes", type=float, default=30)
    hurry.set_defaults(func=rush)
    one = sub.add_parser("try")
    one.add_argument("url")
    one.add_argument("platform")
    one.add_argument("out")
    one.set_defaults(func=try_one)
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
