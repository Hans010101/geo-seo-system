"""专项处置投诉：把管理员在页面上确认过的投诉，逐条在后台提交给平台，结果和受理截图写回系统。

Uses its own Chrome profile (complaint-profile), apart from the collector's, so a restriction on one account never
stops the other. Everything runs without a window; only `login` opens one, and the user signs in there themselves.
A login page, captcha or rate limit ends that platform's round: nothing here tries to get around it.

  complaint.py login [微博] [头条]   open a window to sign in
  complaint.py status              are the accounts still signed in
  complaint.py run                 submit what was confirmed (launchd)
  complaint.py try URL PLATFORM CATEGORY STATEMENT OUT.jpg   fill in the form, photograph it, do NOT submit
"""
import argparse
import datetime as dt
import fcntl
import json
import random
import re
import sys
import time
import urllib.parse

from playwright.sync_api import sync_playwright

from evidence import BJ, GONE, MAX_BYTES, ROOT, WALL, log, page_url, request

PROFILE = ROOT / "complaint-profile"
UNSENT = ROOT / "complaint-unsent.json"
LOGIN = {"微博": "https://passport.weibo.com/sso/signin?entry=wapsso&source=wapssowb&url=https%3A%2F%2Fm.weibo.cn%2F", "头条": "https://www.toutiao.com/"}
HOURS = range(9, 23)


class Blocked(Exception):
    """Stopped before anything was submitted; the complaint stays in the queue."""


class Gone(Exception):
    """The post no longer exists."""


class Limited(Exception):
    """The platform has already restricted the post; there is nothing left to ask for."""


class Refused(Exception):
    """The platform did not accept it, or did not say."""


def browser(playwright, headless=True):
    PROFILE.mkdir(parents=True, exist_ok=True)
    return playwright.chromium.launch_persistent_context(
        str(PROFILE), channel="chrome", headless=headless, locale="zh-CN", timezone_id="Asia/Shanghai",
        viewport={"width": 1200, "height": 960}, ignore_default_args=["--use-mock-keychain"])


# ---------------------------------------------------------------- accounts
def weibo_signed_in(context):
    """Visitors get a SUB cookie too, so ask the site."""
    answer = context.request.get("https://m.weibo.cn/api/config", timeout=20_000)
    return bool((answer.json().get("data") or {}).get("login"))


def toutiao_signed_in(context):
    return any(c["name"] == "sessionid" and c["value"] for c in context.cookies("https://www.toutiao.com"))


SIGNED_IN = {"微博": weibo_signed_in, "头条": toutiao_signed_in}


def accounts(context):
    state = {}
    for platform, check in SIGNED_IN.items():
        try:
            ok = check(context)
            state[platform] = {"ok": ok, **({} if ok else {"error": "已掉线，需要重新登录"})}
        except Exception as error:
            log("account_check_failed", platform=platform, error=str(error)[:120])
            state[platform] = {"ok": False, "error": "登录状态检查失败"}
    return state


def login(args):
    """One window, one tab per account; the user signs in, and the window closes once every account is in."""
    waiting = list(args.platforms or LOGIN)
    with sync_playwright() as playwright:
        context = browser(playwright, headless=False)
        for i, platform in enumerate(waiting):
            page = context.pages[0] if i == 0 and context.pages else context.new_page()
            page.goto(LOGIN[platform], wait_until="domcontentloaded", timeout=60_000)
        context.pages[0].bring_to_front()
        print(f"请在弹出的窗口里登录投诉账号：{'、'.join(waiting)}（最多等 {args.minutes} 分钟）", flush=True)
        deadline = time.time() + args.minutes * 60
        while time.time() < deadline and waiting:
            time.sleep(1)
            try:
                context.pages[-1].wait_for_timeout(3000)
                for platform in list(waiting):
                    if SIGNED_IN[platform](context):
                        waiting.remove(platform)
                        print(f"{platform}：登录成功", flush=True)
            except Exception as error:
                if not context.pages:
                    break  # the user closed the window
                log("login_check", error=str(error)[:100])
        if context.pages:
            context.pages[-1].wait_for_timeout(4000)
            context.close()
    for platform in waiting:
        print(f"{platform}：没有检测到登录", flush=True)
    return 1 if waiting else 0


def status(_args):
    with sync_playwright() as playwright:
        context = browser(playwright)
        print(json.dumps(accounts(context), ensure_ascii=False))
        context.close()
    return 0


# ---------------------------------------------------------------- forms
# Our reasons → the platform's own category that truly fits. A reason without one is refused on the page already.
WEIBO_REASON = {"abuse": ("6", "604"), "privacy": ("15", "1514"), "scam": ("49", "4904"),  # 人身攻击·侮辱谩骂 / 违法信息·开盒挂人 / 诈骗信息·其他诈骗
                "rude": ("6", "603"), "vulgar": ("2", "202"), "clickbait": ("46", "4601"),  # 不友善言论 / 低俗信息 / 标题党、带节奏
                "divert": ("55", "5506"), "gender": ("45", "4502"), "ai": ("54", "5401")}  # 违规导流 / 挑动性别对立 / 未添加AI标识
TOUTIAO_REASON = {"abuse": "网络暴力", "false": "与事实不符", "vulgar": "低俗", "clickbait": "标题夸张", "divert": "广告"}  # anything else goes under 其他问题 with the statement
SUBMIT_WAIT = 12_000


def photo(page):
    for quality in (80, 55):
        image = page.screenshot(type="jpeg", quality=quality)
        if len(image) <= MAX_BYTES:
            return image
    return None


def weibo_form(page, task):
    """Fill in the report page up to the submit button."""
    found = page_url(task["url"], "微博").rsplit("/", 1)[-1]
    post = page.context.request.get(f"https://m.weibo.cn/statuses/show?id={found}", timeout=20_000, headers={
        "Referer": f"https://m.weibo.cn/detail/{found}", "X-Requested-With": "XMLHttpRequest", "MWeibo-Pwa": "1"})
    try:
        answer = post.json()
    except ValueError:
        raise Blocked("微博返回了验证页")
    if answer.get("ok") != 1:
        message = str(answer.get("msg") or "")
        if GONE.search(message) or "不存在" in message:
            raise Gone(message)
        raise Refused(message[:60] or "微博打不开这条")
    group, reason = WEIBO_REASON[task["category"]]
    page.goto(f"https://service.account.weibo.com/reportspam?rid={answer['data']['id']}&type=1&from=20000", wait_until="domcontentloaded", timeout=30_000)
    if "reportspam" not in page.url:
        raise Blocked("需要重新登录" if "login" in page.url or "passport" in page.url else "投诉页打不开")
    if "已被限制展示" in page.inner_text("body")[:200]:
        raise Limited("微博已限制展示")
    page.locator(f'li[class_id="{group}"]').click(timeout=10_000)
    page.locator(f'li[tag_id="{reason}"]').click(timeout=5_000)
    page.wait_for_timeout(700)
    more = page.locator('[node-type="continueReportBtn"]')
    if more.is_visible():
        more.locator("button").click()
        page.wait_for_timeout(500)
    if page.locator('[node-type="isUserRealAuthNodeButtonEl"]').is_visible():
        raise Refused("这类投诉要先做实名授权")
    editor = page.locator('textarea[node-type="textEl"]')
    if editor.is_visible():
        editor.fill(task["statement"][:140])
    # 「我已阅读细则，确认此内容属于…」: the admin confirmed exactly this for the post on our page.
    page.locator('[node-type="readRoleInput"]').check(force=True)
    page.wait_for_timeout(600)
    if page.locator("#slide_auth").count():
        raise Blocked("微博要求验证码")
    if page.locator('[node-type="subBtn"]').get_attribute("action-type") != "submit":
        raise Refused("投诉表单填不完整")


def weibo_send(page):
    """The receipt page decides: Weibo leaves the form at once, often before the reply itself can be read."""
    replies = []
    page.on("response", lambda r: replies.append(r) if "/aj/reportspam" in r.url else None)
    page.locator('[node-type="subBtn"]').click()
    code, message = None, ""
    for _ in range(SUBMIT_WAIT // 500):
        page.wait_for_timeout(500)
        try:
            if "投诉已提交" in page.inner_text("body", timeout=2_000):
                return
        except Exception:
            pass  # between the two pages
        while replies and code is None:
            try:
                answer = replies.pop(0).json()
                code, message = str(answer.get("code")), str(answer.get("msg") or "")
            except Exception:
                pass
        if code is not None and code != "100000":
            raise Refused((message or f"微博返回 {code}")[:80])
    if code != "100000":
        raise RuntimeError("no receipt")


def toutiao_form(page, task):
    page.goto(task["url"], wait_until="domcontentloaded", timeout=30_000)
    try:
        page.wait_for_function("() => /访问的内容不存在/.test(document.body.innerText) || document.querySelector('.detail-report, .report-button')", timeout=12_000)
    except Exception:
        text = page.inner_text("body")
        raise Blocked("头条要求验证") if WALL.search(text[:600]) else Refused("页面上没有举报入口")
    if "访问的内容不存在" in page.inner_text("body"):
        raise Gone("内容不存在")
    dialog = page.locator(".tt-modal, .ttp-modal").filter(has_text="与事实不符").first
    for _ in range(3):
        # The page redraws itself once the account loads and takes an early dialog with it.
        page.wait_for_timeout(3000)
        button = page.locator(".detail-report").first
        if button.count():
            button.click()
        else:  # video pages keep it under the “…” menu
            page.locator(".ttp-video-extras-bar .more-wrapper").hover()
            page.locator(".ttp-video-extras-bar .report-button").click()
        page.wait_for_timeout(1500)
        if dialog.is_visible():
            break
        if page.get_by_text("登录后内容更精彩").is_visible():
            raise Blocked("需要重新登录")
    else:
        raise Refused("举报窗口没有打开")
    reason = TOUTIAO_REASON.get(task["category"])
    words = dialog.locator("textarea").first
    if reason:
        dialog.get_by_text(reason, exact=True).first.click()
    elif not words.is_visible():
        dialog.get_by_role("button", name="其他问题").click()
    if words.is_visible():
        words.fill(task["statement"])
    page.wait_for_timeout(500)
    if not dialog.get_by_role("button", name="确认").is_enabled():
        raise Refused("投诉表单填不完整")
    return dialog


def toutiao_send(page, dialog):
    """Toutiao's own reply decides; the page shows its thanks only for a moment, or not at all."""
    replies = []
    page.on("response", lambda r: replies.append(r) if r.request.method == "POST" and "report" in r.url and "toutiao.com" in r.url else None)
    dialog.get_by_role("button", name="确认").click()
    said = []
    for _ in range(SUBMIT_WAIT // 500):
        page.wait_for_timeout(500)
        while replies:
            try:
                text = replies.pop(0).text()
                said.append(text[:120])
                answer = json.loads(text)
            except Exception:
                continue
            if not isinstance(answer, dict) or "err_code" not in answer:
                continue
            if answer["err_code"] == 0 and answer.get("message") == "success":
                return
            raise Refused(str(answer.get("message") or f"头条返回 {answer['err_code']}")[:80])
        if re.search("举报成功|感谢(您|你)的(举报|反馈)", page.inner_text("body")):
            return
    log("toutiao_no_receipt", replies=said[:3])
    raise RuntimeError("no receipt")


def file_complaint(context, task, submit):
    """Returns (status, note, jpeg). With submit=False it stops at the filled-in form."""
    page = context.new_page()
    page.set_default_timeout(10_000)
    sent = False
    try:
        if task["platform"] == "微博":
            weibo_form(page, task)
            image = photo(page)
            if submit:
                sent = True
                weibo_send(page)
        else:
            dialog = toutiao_form(page, task)
            image = photo(page)
            if submit:
                sent = True
                toutiao_send(page, dialog)
        return "done" if submit else "ready", "", photo(page) if submit else image
    except Gone as reason:
        return "gone", str(reason), None
    except Limited as reason:
        return "limited", str(reason), photo(page)
    except Blocked as reason:
        return "blocked", str(reason), None
    except Refused as reason:
        return "failed", str(reason), photo(page)
    except Exception as error:
        log("complaint_error", platform=task["platform"], sent=sent, error=str(error)[:200])
        try:
            image = photo(page)
        except Exception:
            image = None
        return "failed", "提交结果不明" if sent else "举报页面打不开或已改版", image
    finally:
        page.close()


# ---------------------------------------------------------------- rounds
def deliver(cfg, result, image):
    header = urllib.parse.quote(json.dumps({**result, "shot": bool(image)}, ensure_ascii=False))
    for wait in (0, 3, 10):
        time.sleep(wait)
        try:
            http, _ = request(cfg, "/special/complaint-result", {"X-Special-Result": header, "Content-Type": "image/jpeg" if image else "application/octet-stream"}, image or b"")
        except OSError:
            continue
        if http == 200:
            return True
        if http == 400:
            break
    return False


def run(args):
    now = dt.datetime.now(BJ)
    lock = open(ROOT / "complaint.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return 0
    cfg = json.loads((ROOT / "config.json").read_text())
    # Results that could not be delivered last time come first: a post must never look unsent when it was sent.
    unsent = json.loads(UNSENT.read_text()) if UNSENT.exists() else []
    unsent = [r for r in unsent if not deliver(cfg, r, None)]
    UNSENT.write_text(json.dumps(unsent, ensure_ascii=False))
    http, body = request(cfg, "/special/complaints")
    if http != 200:
        log("queue_failed", http=http)
        return 1
    checked = body.get("accounts") or {}
    age = min((time.time() * 1000 - a["at"] for a in checked.values()), default=float("inf"))
    # What an admin pressed 再投诉 for goes out at any hour; automatic ones only in HOURS.
    night = now.hour not in HOURS
    waiting = [p for p, n in (body.get("manual" if night else "queued") or {}).items() if n]
    down = [p for p in waiting if not (checked.get(p) or {}).get("ok")]
    # The daily visit keeps the sign-ins alive; a signed-out account is looked at again once an hour, not every round.
    if (night and not waiting) or (age < 20 * 3_600_000 and (not waiting or (len(down) == len(waiting) and age < 3_600_000))):
        return 0
    with sync_playwright() as playwright:
        context = browser(playwright)
        state = accounts(context)
        http, body = request(cfg, "/special/complaints", {"Content-Type": "application/json"}, json.dumps({"accounts": state, "limit": args.limit, "manualOnly": night}).encode())
        tasks = body.get("tasks") or []
        stopped, counts = {}, {}
        for i, task in enumerate(tasks):
            platform = task["platform"]
            if platform in stopped:
                status, note, image = "blocked", stopped[platform], None
            else:
                if i:
                    time.sleep(random.uniform(25, 60))
                status, note, image = file_complaint(context, task, True)
                if status == "blocked":
                    stopped[platform] = note
            result = {"id": task["id"], "status": status, "note": note}
            if not deliver(cfg, result, image):
                unsent.append(result)
                UNSENT.write_text(json.dumps(unsent, ensure_ascii=False))
            counts[status] = counts.get(status, 0) + 1
            log("complaint", id=task["id"], platform=platform, status=status, note=note)
        if stopped:  # show the reason on the page
            state.update({p: {"ok": False, "error": note} for p, note in stopped.items()})
            request(cfg, "/special/complaints", {"Content-Type": "application/json"}, json.dumps({"accounts": state, "limit": 0}).encode())
        context.close()
    log("done", accounts={p: a["ok"] for p, a in state.items()}, tasks=len(tasks), unsent=len(unsent), **counts)
    return 0


def try_one(args):
    task = {"url": args.url, "platform": args.platform, "category": args.category, "statement": args.statement}
    with sync_playwright() as playwright:
        context = browser(playwright)
        context.route("**/aj/reportspam*", lambda route: route.abort())  # a trial can never file anything
        status, note, image = file_complaint(context, task, False)
        context.close()
    if image:
        with open(args.out, "wb") as out:
            out.write(image)
    log("try", status=status, note=note, bytes=len(image or b""))
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(required=True)
    enter = sub.add_parser("login")
    enter.add_argument("platforms", nargs="*", choices=[*LOGIN, []])
    enter.add_argument("--minutes", type=float, default=10)
    enter.set_defaults(func=login)
    sub.add_parser("status").set_defaults(func=status)
    runner = sub.add_parser("run")
    runner.add_argument("--limit", type=int, default=10)
    runner.set_defaults(func=run)
    one = sub.add_parser("try")
    for name in ("url", "platform", "category", "statement", "out"):
        one.add_argument(name)
    one.set_defaults(func=try_one)
    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
