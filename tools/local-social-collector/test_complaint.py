"""Offline checks for the complaint rounds: python3 -m pytest tools/local-social-collector (or run directly)."""
import importlib.util
import json
import sys
import tempfile
import types
from pathlib import Path

for name in ("playwright", "playwright.sync_api", "certifi"):
    sys.modules.setdefault(name, types.ModuleType(name))
sys.modules["certifi"].where = lambda: None
HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))


class FakePlaywright:
    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False


sys.modules["playwright.sync_api"].sync_playwright = FakePlaywright
import complaint as c  # noqa: E402

send, toutiao = c.weibo_send, c.toutiao_send


class Page:
    def set_default_timeout(self, _):
        pass

    def screenshot(self, **_):
        return b"jpeg"

    def close(self):
        pass


class Context:
    def new_page(self):
        return Page()

    def close(self):
        pass


TASK = {"id": 1, "url": "https://m.weibo.cn/detail/1", "platform": "微博", "category": "abuse", "statement": "正文辱骂当事人"}


def outcome(form=None, send=None, submit=True):
    calls = []

    def step(error, name):
        def go(*_):
            calls.append(name)
            if error:
                raise error
        return go
    c.weibo_form, c.weibo_send = step(form, "form"), step(send, "send")
    return c.file_complaint(Context(), TASK, submit), calls


def test_outcomes():
    assert outcome() == (("done", "", b"jpeg"), ["form", "send"])
    assert outcome(submit=False) == (("ready", "", b"jpeg"), ["form"])
    assert outcome(form=c.Gone("不存在"))[0][0] == "gone"
    assert outcome(form=c.Limited("已限制"))[0][0] == "limited"
    assert outcome(form=c.Blocked("验证码")) == (("blocked", "验证码", None), ["form"])
    assert outcome(send=c.Refused("操作频繁"))[0][:2] == ("failed", "操作频繁")
    # Nothing after the click may look as if it had not been sent.
    assert outcome(send=RuntimeError("timeout"))[0][1] == "提交结果不明"
    assert outcome(form=RuntimeError("timeout"))[0][1] == "举报页面打不开或已改版"


class SendPage:
    """A form page whose reply can be unreadable and whose receipt shows after a few looks."""

    def __init__(self, reply=None, receipt_after=None):
        self.reply, self.receipt_after, self.looks = reply, receipt_after, 0

    def on(self, _name, hear):
        self.hear = hear

    def locator(self, _s):
        def click():
            def read():
                if self.reply is None:
                    raise RuntimeError("navigated away")
                return self.reply
            self.hear(types.SimpleNamespace(url="https://x/aj/reportspam?", json=read))
        return types.SimpleNamespace(click=click)

    def wait_for_timeout(self, _ms):
        self.looks += 1

    def inner_text(self, _s, timeout=0):
        return "你的投诉已提交，我们将尽快处理。" if self.receipt_after is not None and self.looks >= self.receipt_after else "表单"


def test_weibo_receipt():
    send(SendPage(None, receipt_after=3))
    send(SendPage({"code": "100000"}))
    for page, kind in ((SendPage({"code": "100001", "msg": "操作频繁"}), c.Refused), (SendPage(None), RuntimeError)):
        try:
            send(page)
        except kind:
            continue
        raise AssertionError(kind)


class ToutiaoPage(SendPage):
    """Clicking 确认 brings the given replies; the page itself never says thanks."""

    def get_by_role(self, _role, name=""):
        def click():
            for text in self.reply:
                self.hear(types.SimpleNamespace(url="https://www.toutiao.com/report", request=types.SimpleNamespace(method="POST"), text=lambda text=text: text))
        return types.SimpleNamespace(click=click)


def test_toutiao_receipt():
    page = ToutiaoPage(['log', '{"code":0}', '{"data":7725,"err_code":0,"message":"success"}'])
    toutiao(page, page)
    for replies, kind in ((['{"err_code":7,"message":"操作频繁"}'], c.Refused), ([], RuntimeError)):
        page = ToutiaoPage(replies)
        try:
            toutiao(page, page)
        except kind:
            continue
        raise AssertionError(kind)


def one_round(queue, tasks, statuses, hour=10, lose=()):
    """Runs one round against a fake server; returns what was delivered and whether a browser was started."""
    root = Path(tempfile.mkdtemp())
    (root / "config.json").write_text("{}")
    c.ROOT, c.UNSENT = root, root / "unsent.json"
    sent, started = [], []

    def request(_cfg, path, headers=None, body=None):
        if path == "/special/complaints" and body is None:
            return 200, queue
        if path == "/special/complaints":
            return 200, {"tasks": tasks if json.loads(body)["limit"] else []}
        result = json.loads(c.urllib.parse.unquote(headers["X-Special-Result"]))
        if result["id"] in lose:
            return 500, {}
        sent.append((result["id"], result["status"]))
        return 200, {}
    c.request = request
    c.browser = lambda _p: started.append(1) or Context()
    c.accounts = lambda _c: {"微博": {"ok": True}, "头条": {"ok": True}}
    c.file_complaint = lambda _c, task, submit: (statuses[task["id"]], "原因", None)
    c.time = types.SimpleNamespace(time=c_time, sleep=lambda _s: None)
    real = c.dt
    c.dt = types.SimpleNamespace(datetime=types.SimpleNamespace(now=lambda _z: types.SimpleNamespace(hour=hour)))
    c.log = lambda *_a, **_k: None
    c.run(types.SimpleNamespace(limit=5))
    c.dt = real
    return sent, bool(started), json.loads(c.UNSENT.read_text())


c_time = c.time.time
FRESH = {"微博": {"ok": True, "at": c_time() * 1000}, "头条": {"ok": True, "at": c_time() * 1000}}


def test_rounds():
    keep = c.file_complaint
    task = lambda i, p="微博": {**TASK, "id": i, "platform": p}
    # Nothing confirmed, or night: no browser at all.
    assert one_round({"queued": {}, "accounts": FRESH}, [], {})[1] is False
    assert one_round({"queued": {"微博": 1}, "accounts": FRESH}, [task(1)], {1: "done"}, hour=2)[1] is False
    # At night the admin's own go out, automatic ones wait.
    assert one_round({"queued": {"微博": 2}, "manual": {"微博": 1}, "accounts": FRESH}, [task(1)], {1: "done"}, hour=2)[0] == [(1, "done")]
    # A signed-out account is not looked at every ten minutes.
    out = {**FRESH, "微博": {"ok": False, "at": c_time() * 1000}}
    assert one_round({"queued": {"微博": 1}, "accounts": out}, [], {})[1] is False
    # First ever run checks the accounts.
    assert one_round({"queued": {}, "accounts": {}}, [], {})[1] is True
    # A captcha ends that platform's round only.
    sent, _, _ = one_round({"queued": {"微博": 2, "头条": 1}, "accounts": FRESH}, [task(1), task(2), task(3, "头条")], {1: "blocked", 2: "done", 3: "done"})
    assert sent == [(1, "blocked"), (2, "blocked"), (3, "done")]
    # An undelivered result is kept for the next round.
    _, _, unsent = one_round({"queued": {"微博": 1}, "accounts": FRESH}, [task(9)], {9: "done"}, lose=(9,))
    assert [(r["id"], r["status"]) for r in unsent] == [(9, "done")]
    c.file_complaint = keep


if __name__ == "__main__":
    test_outcomes()
    test_weibo_receipt()
    test_toutiao_receipt()
    test_rounds()
    print("ok")
