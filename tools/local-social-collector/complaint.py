"""专项处置投诉：把管理员在页面上确认过的投诉，逐条在后台提交给平台，结果和受理截图写回系统。

Uses its own Chrome profile (complaint-profile), apart from the collector's, so a restriction on one account never
stops the other. Everything runs without a window; only `login` opens one, and the user signs in there themselves.
A login page, captcha or rate limit ends that platform's round: nothing here tries to get around it.

  complaint.py login 微博|头条     open a window to sign in
  complaint.py status              are the accounts still signed in
  complaint.py run                 submit what was confirmed (launchd)
  complaint.py try URL PLATFORM CATEGORY STATEMENT OUT.jpg   fill in the form, photograph it, do NOT submit
"""
import argparse
import datetime as dt
import fcntl
import json
import random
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
    with sync_playwright() as playwright:
        context = browser(playwright, headless=False)
        page = context.pages[0] if context.pages else context.new_page()
        page.goto(LOGIN[args.platform], wait_until="domcontentloaded", timeout=60_000)
        print(f"请在弹出的窗口里登录{args.platform}投诉账号（最多等 {args.minutes} 分钟）……", flush=True)
        deadline = time.time() + args.minutes * 60
        ok = False
        while time.time() < deadline and not ok:
            page.wait_for_timeout(4000)
            try:
                ok = SIGNED_IN[args.platform](context)
            except Exception:
                ok = False
        page.wait_for_timeout(3000)
        context.close()
    print(f"{args.platform}：{'登录成功' if ok else '没有检测到登录，请重试'}", flush=True)
    return 0 if ok else 1


def status(_args):
    with sync_playwright() as playwright:
        context = browser(playwright)
        print(json.dumps(accounts(context), ensure_ascii=False))
        context.close()
    return 0
