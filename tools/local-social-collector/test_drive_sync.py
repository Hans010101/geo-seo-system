"""Offline checks for the Drive copy: venv/bin/python test_drive_sync.py (needs openpyxl)."""
import io
import json
import sys
import tempfile
import time
import types
from pathlib import Path

for name in ("playwright", "playwright.sync_api", "certifi"):
    sys.modules.setdefault(name, types.ModuleType(name))
if not hasattr(sys.modules["playwright.sync_api"], "sync_playwright"):
    sys.modules["playwright.sync_api"].sync_playwright = None
if not hasattr(sys.modules["certifi"], "where"):
    sys.modules["certifi"].where = lambda: None
sys.path.insert(0, str(Path(__file__).parent))
import drive_sync as d  # noqa: E402
from openpyxl import load_workbook  # noqa: E402

SHOT, RECEIPT = "202612311200-" + "a" * 24 + ".jpg", "202612311300-" + "b" * 24 + ".jpg"
TOPIC = {"slug": "a", "name": "曾颖/相关", "status": "active", "establishedAt": 1798600000000, "words": "曾颖", "links": {"sheetUrl": None, "driveUrl": "https://old", "screenshotsUrl": None}}


def entry(seq, **extra):
    return {"seq": seq, "title": "=1+1 标题😀/甲", "platform": "微博", "url": "https://weibo.com/1/a", "publishedAt": 1798600000000, "author": "某人", "readCount": None, "sentiment": 1,
            "summary": "摘要\x00", "firstSeenDate": "2026-12-31", "dead": False, "deadFoundAt": None, "complained": False, "complaintCount": 0, "evidenced": True, "note": None,
            "shot": None, "shotUrl": None, "shotFile": None, "complaint": None, **extra}


def setup(entries, ids=True):
    base, sent, pulled = Path(tempfile.mkdtemp()), [], []

    def request(_cfg, path, headers=None, body=None):
        if body:
            sent.append(json.loads(body))
            return 200, {"updated": 1}
        return 200, {"entries": entries}

    d.request = request
    d.fetch_shot = lambda _cfg, file: pulled.append(file) or b"\xff\xd8pic"
    d.item_id = lambda path: ("id" + "x" * 25 + str(abs(hash(path.name)) % 1000)) if ids else None
    return base, sent, pulled


def test_copies_once_and_rewrites_in_place():
    entries = [entry(1, shot=SHOT, complained=True, complaintCount=1, complaint={"state": "done", "category": "辱骂攻击", "statement": "说明", "submittedAt": 1798600000000, "error": None, "receipt": RECEIPT}),
               entry(2, shotUrl="https://drive.google.com/file/d/old/view", dead=True)]
    base, sent, pulled = setup(entries)
    (base / "20261228-曾颖-相关" / d.SHOTS).mkdir(parents=True)  # the folder this topic already has
    state = {}
    assert d.sync_topic({}, base, TOPIC, state, time.monotonic() + 9)[1:] == (2, 0, 0)
    home = base / "20261228-曾颖-相关"
    table = home / "舆情统计台账-曾颖-相关.xlsx"
    assert [p.name for p in (home / d.SHOTS).iterdir()] == ["2026-12-31-001-微博-11标题甲.jpg"]
    assert len(list((home / d.RECEIPTS).iterdir())) == 1
    sheet = load_workbook(table).active
    head = [c.value for c in sheet[1]]
    row = dict(zip(head, sheet[2]))
    assert row["标题"].value.startswith("=1+1") and row["标题"].data_type == "s"
    assert row["投诉进展"].value == "已投诉" and row["截图Drive链接"].hyperlink.target.startswith("https://drive.google.com/file/d/id")
    assert dict(zip(head, sheet[3]))["截图Drive链接"].hyperlink.target.endswith("/old/view") and dict(zip(head, sheet[3]))["状态"].value == "已失效"
    assert head[:16] == "序号 标题 平台 原文链接 发布时间 作者/账号 阅读量 情感倾向 摘要 首次收录日期 状态 失效发现时间 是否投诉 是否取证截图 截图文件 截图Drive链接".split()
    assert row["情感倾向"].value == "1/5" and row["截图文件"].value == "2026-12-31-001-微博-11标题甲.jpg"
    assert sent[0]["slug"] == "a" and state["a"]["old"]["driveUrl"] == "https://old"
    inode, stamp = table.stat().st_ino, table.stat().st_mtime_ns
    d.sync_topic({}, base, {**TOPIC, "links": state["a"]["links"]}, state, time.monotonic() + 9)
    assert len(pulled) == 2 and len(sent) == 1 and table.stat().st_mtime_ns == stamp  # nothing new: nothing written
    entries[1]["dead"] = False
    d.sync_topic({}, base, {**TOPIC, "links": state["a"]["links"]}, state, time.monotonic() + 9)
    assert table.stat().st_mtime_ns != stamp and table.stat().st_ino == inode
    assert d.summary(base, [TOPIC], state, {"a": entries})
    assert load_workbook(base / "专项总表.xlsx").active["A2"].value == "曾颖/相关"


def test_waits_for_upload_and_stops_on_time():
    base, sent, pulled = setup([entry(1, shot=SHOT)], ids=False)
    assert d.sync_topic({}, base, TOPIC, {}, time.monotonic() - 1)[1:] == (0, 0, 1)
    assert not pulled and not sent
    state = {}
    d.sync_topic({}, base, TOPIC, state, time.monotonic() + 9)
    sheet = load_workbook(next(base.glob("*/*.xlsx"))).active
    assert dict(zip([c.value for c in sheet[1]], sheet[2]))["截图Drive链接"].value == "同步中" and not sent


def test_a_missing_picture_does_not_stop_the_table():
    base, _, _ = setup([entry(1, shot=SHOT)])

    def broken(_cfg, _file):
        raise OSError("404")
    d.fetch_shot = broken
    d.log = lambda *a, **k: None
    assert d.sync_topic({}, base, TOPIC, {}, time.monotonic() + 9)[1:] == (0, 1, 0)
    assert list(base.glob("*/*.xlsx"))


def test_names_follow_the_old_way():
    base = Path(tempfile.mkdtemp())
    assert d.folder_name(base, TOPIC) == "20261230-曾颖-相关"
    first = d.shot_name(entry(7), SHOT, set())
    assert first == "2026-12-31-007-微博-11标题甲.jpg" and d.shot_name(entry(7), RECEIPT, {first}) == "2026-12-31-007-微博-11标题甲-202612311300-bbbb.jpg"


def test_only_the_named_account():
    storage = Path(tempfile.mkdtemp())
    (storage / "GoogleDrive-other@example.com/我的云端硬盘").mkdir(parents=True)
    for cfg in ({}, {"drive_account": "me@example.com"}):
        try:
            d.drive_root(cfg, storage)
        except RuntimeError:
            continue
        raise AssertionError("wrote to an account nobody chose")
    (storage / "GoogleDrive-me@example.com/My Drive").mkdir(parents=True)
    assert d.drive_root({"drive_account": "me@example.com"}, storage).parent.name == "GoogleDrive-me@example.com"


if __name__ == "__main__":
    for name, test in list(globals().items()):
        if name.startswith("test_"):
            test()
            print("ok", name)
