"""Offline checks for the page verdicts: python3 -m pytest tools/local-social-collector (or run directly)."""
import importlib.util
import sys
import types
from pathlib import Path

for name in ("playwright", "playwright.sync_api", "certifi"):
    sys.modules.setdefault(name, types.ModuleType(name))
sys.modules["playwright.sync_api"].sync_playwright = None
sys.modules["certifi"].where = lambda: None
spec = importlib.util.spec_from_file_location("evidence", Path(__file__).with_name("evidence.py"))
e = importlib.util.module_from_spec(spec)
spec.loader.exec_module(e)

LONG = "这是一条正常的帖子正文。" * 80


def verdict(platform, text, http=200, url="https://site.example/post/1", title="", post_id=None):
    return e.judge(platform, http, url, title, text, post_id)


def test_binance_human_check():
    text = "我们需要确认您是人类\n在继续操作之前，请完成安全检查。此步骤将验证您不是机器人。"
    assert e.judge("币安广场", 202, "https://www.binance.com/zh-CN/square/post/1", "我们需要确认您是人类", text, None) == "wall"


def test_deleted():
    assert verdict("微博", "该微博不存在 返回首页") == "gone"
    assert verdict("好看视频", "该视频已经删除了~") == "gone"
    assert verdict("抖音", "精选 推荐 关注 " + LONG + " 你要观看的视频不存在 请完成下列验证后继续") == "gone"
    assert verdict("网易", LONG, http=404) == "missing"
    assert verdict("X", "未找到") == "missing"
    assert verdict("头条", LONG, url="https://www.toutiao.com/?wid=1", post_id="1885807736792076") == "missing"


def test_walls_are_not_deletions():
    assert verdict("微信公众号", "环境异常 当前环境异常，完成验证后即可继续访问。") == "wall"
    assert verdict("小红书", "安全限制 当前笔记暂时无法浏览 " + LONG) == "wall"
    assert verdict("微信视频号", "当前微信版本较低，无法使用该功能。") == "wall"
    assert verdict("龙空", "很抱歉，你需要登录才能继续浏览") == "wall"
    assert verdict("X", LONG, http=403) == "wall"
    assert verdict("知乎", LONG, url="https://www.zhihu.com/signin?next=1") == "wall"


def test_posts():
    assert verdict("微博", LONG) == "ok"
    assert verdict("微博", "有人说内容不存在，" + LONG) == "ok"
    assert verdict("微博", "", http=200) == "error"
    assert verdict("UC", LONG, http=502) == "error"


def test_page_url():
    assert "id=123&" in e.page_url("https://x.com/a/status/123?s=20", "X")
    assert e.page_url("https://weibo.com/2963774131/Rxtheclz4", "微博") == "https://m.weibo.cn/status/Rxtheclz4"
    assert e.page_url("https://a.b/c", "网易") == "https://a.b/c"


def test_interleave():
    tasks = [{"platform": p, "n": n} for n, p in enumerate("XXXWWT")]
    assert "".join(t["platform"] for t in e.interleave(tasks)) == "XWTXWX"


def test_rush():
    """Nothing to do: one look and out. Work: taken once, photographed, reported; no collection beside a scheduled round."""
    saved = e.request, e.check_all, e.subprocess.Popen, e.rush_collection, e.Path.read_text
    calls, started, wanted = [], [], ["--platforms", "x"]
    answers = {"GET": {"start": False, "tasks": 0}, "POST": {"start": True, "tasks": [{"url": "u", "platform": "X", "shot": True}]}}

    def request(cfg, path, headers=None, body=None):
        calls.append((path, body))
        return 200, answers["GET" if body is None else "POST"]

    class Child:
        def __init__(self, command, **_):
            started.append(command[2:])

        def wait(self):
            return 0
    args = type("Args", (), {"minutes": 1})
    try:
        e.request, e.check_all, e.subprocess.Popen = request, lambda cfg, tasks, minutes: ({"ok": 1}, 1, 0, 0), Child
        e.rush_collection = lambda minute: wanted
        e.Path.read_text = lambda self, *a, **k: "{}"
        assert e.rush(args) == 0 and len(calls) == 1 and not started
        answers["GET"] = {"start": True, "tasks": 1}
        assert e.rush(args) == 0
        assert [b for _, b in calls[1:]] == [None, b"{}", b'{"done": true}'] and started == [["run", "--platforms", "x"]]
        wanted = None
        assert e.rush(args) == 0 and len(started) == 1
    finally:
        e.request, e.check_all, e.subprocess.Popen, e.rush_collection, e.Path.read_text = saved
    assert e.rush_collection(58) is None and e.rush_collection(4) is None  # the round at :05 brings it
    assert e.rush_collection(7) == ["--platforms", "topics,percent", "--wait"]
    assert e.rush_collection(20) == ["--platforms", e.RUSH_PLATFORMS] and "topics" in e.RUSH_PLATFORMS


if __name__ == "__main__":
    for name, check in list(globals().items()):
        if name.startswith("test_"):
            check()
            print("ok", name)
