"""专项台账同步到 Google Drive：“舆情统计”下每个专项一个“日期-专项名”文件夹，内有台账、截图取证和投诉回执。

Writes through the Google Drive app on this Mac, so no Google sign-in or key is needed here. One way only: the ledger in
TRON GEO is the master and the tables are rewritten in place (same file, same link) whenever something changed.

  drive_sync.py run [--topic SLUG] [--minutes 25]
"""
import argparse
import datetime as dt
import fcntl
import hashlib
import io
import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

from evidence import BJ, ROOT, SSL_CONTEXT, log, request

STATE = ROOT / "drive-state.json"
FOLDER = "舆情统计"
SHOTS, RECEIPTS = "截图取证", "投诉回执"
PROGRESS = {"suggested": "待确认", "queued": "排队中", "running": "投诉中", "done": "已投诉", "failed": "投诉失败", "limited": "已限制展示", "dismissed": "不投诉"}
# The first 16 columns are those of the tables kept by hand until 2026-12-31, in the same order.
COLUMNS = [("序号", 6), ("标题", 60), ("平台", 11), ("原文链接", 38), ("发布时间", 16), ("作者/账号", 20), ("阅读量", 10), ("情感倾向", 9), ("摘要", 36),
           ("首次收录日期", 13), ("状态", 9), ("失效发现时间", 13), ("是否投诉", 9), ("是否取证截图", 11), ("截图文件", 34), ("截图Drive链接", 14),
           ("投诉次数", 9), ("投诉进展", 11), ("投诉理由", 11), ("投诉说明", 36), ("投诉时间", 16), ("投诉回执", 10), ("备注", 40)]


def drive_root(cfg, storage=None):
    """My Drive of the account named in config.json (drive_account); never any other account signed in on this Mac."""
    account = cfg.get("drive_account")
    if not account:
        raise RuntimeError("config.json 里没有写 drive_account")
    home = (storage or Path.home() / "Library/CloudStorage") / f"GoogleDrive-{account}"
    for name in ("我的云端硬盘", "My Drive"):
        if (home / name).is_dir():
            return home / name
    raise RuntimeError(f"Google Drive 客户端没有登录 {account}")


def item_id(path):
    """Drive's own id of a file, known once the app has uploaded it."""
    import ctypes
    import ctypes.util
    libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
    buffer = ctypes.create_string_buffer(256)
    size = libc.getxattr(os.fsencode(path), b"com.google.drivefs.item-id#S", buffer, ctypes.c_size_t(256), ctypes.c_uint32(0), 0)
    value = buffer.raw[:size].decode("ascii", "replace") if size > 0 else ""
    return value if re.fullmatch(r"[\w-]{20,80}", value) and not value.startswith("local") else None


def clean(text, length=None):
    text = re.sub(r"[^\w\u4e00-\u9fff]+", "", str(text or ""))
    return text[:length] if length else text


def when(ms):
    return dt.datetime.fromtimestamp(ms / 1000, BJ).strftime("%Y-%m-%d %H:%M") if ms else ""


def safe(name):
    return re.sub(r"[/:]+", "-", name).strip()


def folder_name(base, topic):
    """The folder the topic already has (日期-专项名), else a new one dated by its 立项 day."""
    name = safe(topic["name"])
    found = sorted(p.name for p in base.iterdir() if p.is_dir() and re.fullmatch(r"\d{8}-" + re.escape(name), p.name))
    return found[0] if found else f"{when(topic['establishedAt'])[:10].replace('-', '')}-{name}"


def shot_name(entry, file, taken):
    """日期-序号-平台-标题, as before; a later picture of the same post gets its time added."""
    day = entry["firstSeenDate"] or f"{file[:4]}-{file[4:6]}-{file[6:8]}"
    name = f"{day}-{entry['seq']:03d}-{clean(entry['platform'])}-{clean(entry['title'], 20)}{'-百分点存证' if file.endswith('-r.jpg') else ''}"
    return f"{name}.jpg" if f"{name}.jpg" not in taken else f"{name}-{file[:12]}-{file[13:17]}.jpg"


def file_url(file_id):
    return f"https://drive.google.com/file/d/{file_id}/view"


def table_rows(entries, link):
    """One row per post. link(kind, file) gives (file name, url) of a picture this system holds."""
    rows = []
    for e in entries:
        c = e.get("complaint") or {}
        progress = PROGRESS.get(c.get("state"), "")
        if e["complained"] and progress in ("", "不投诉"):
            progress = "已投诉"
        shot, shot_url = link(SHOTS, e["shot"]) if e.get("shot") else (e.get("shotFile") or "", e.get("shotUrl"))
        _, receipt_url = link(RECEIPTS, c["receipt"]) if c.get("receipt") else ("", None)
        opens = lambda url, waiting: ("打开", url) if url else ("同步中" if waiting else "", None)
        plain = [e["seq"], e["title"], e["platform"], (e["url"] or "", e["url"]), when(e["publishedAt"]), e["author"] or "", e["readCount"],
                 f"{e['sentiment']}/5" if e["sentiment"] else "", e["summary"] or "", e["firstSeenDate"] or "", "已失效" if e["dead"] else "有效",
                 e["deadFoundAt"] or "", "是" if e["complained"] else "否", "是" if e["evidenced"] else "否", shot, opens(shot_url, e.get("shot")),
                 e["complaintCount"], progress, c.get("category") or "", c.get("statement") or "", when(c.get("submittedAt")), opens(receipt_url, c.get("receipt")),
                 "；".join(x for x in (e["note"], c.get("error")) if x)]
        rows.append([x if isinstance(x, tuple) else (x, None) for x in plain])
    return rows


def workbook(sheets):
    book = Workbook()
    book.remove(book.active)
    for title, columns, rows in sheets:
        sheet = book.create_sheet(title)
        for i, (name, width) in enumerate(columns, 1):
            cell = sheet.cell(1, i, name)
            cell.font, cell.fill = Font(bold=True, color="FFFFFF"), PatternFill("solid", fgColor="C8102E")
            cell.alignment = Alignment(vertical="center", wrap_text=True)
            sheet.column_dimensions[get_column_letter(i)].width = width
        for y, row in enumerate(rows, 2):
            for x, (value, url) in enumerate(row, 1):
                if isinstance(value, str):
                    value = ILLEGAL_CHARACTERS_RE.sub("", value)
                cell = sheet.cell(y, x, value)
                if isinstance(value, str) and value.startswith("="):
                    cell.data_type = "s"  # a post that begins with "=" is text, never a formula
                cell.alignment = Alignment(vertical="top", wrap_text=columns[x - 1][1] >= 30)
                if url and url.startswith("http") and len(url) < 2000:
                    cell.hyperlink = url
                    cell.font = Font(color="0563C1", underline="single")
        sheet.freeze_panes = "C2" if len(columns) > 10 else "A2"
        sheet.auto_filter.ref = f"A1:{get_column_letter(len(columns))}{len(rows) + 1}"
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def overwrite(path, data):
    """In place: replacing the file would give it a new id and break the links people already have."""
    with open(path, "wb") as f:
        f.write(data)


def fetch_shot(cfg, file):
    req = urllib.request.Request(cfg["endpoint"].rstrip("/") + f"/special/shot/{file}",
                                 headers={"Authorization": f"Bearer {cfg['token']}", "User-Agent": "trongeo-local-collector/1.0"})
    with urllib.request.urlopen(req, timeout=60, context=SSL_CONTEXT) as response:
        data = response.read()
    if not data.startswith(b"\xff\xd8"):
        raise ValueError("not a JPEG")
    return data


def sync_topic(cfg, base, topic, state, deadline):
    http, body = request(cfg, f"/special/ledger?slug={topic['slug']}")
    if http != 200:
        raise RuntimeError(f"台账读取失败 {http}")
    entries = body["entries"]
    mine = state.setdefault(topic["slug"], {})
    home = base / mine.setdefault("folder", folder_name(base, topic))
    names = mine.setdefault("files", {})
    for kind in (SHOTS, RECEIPTS):
        (home / kind).mkdir(parents=True, exist_ok=True)
    saved = failed = left = 0
    for e in entries:
        for kind, file in ((SHOTS, e.get("shot")), (RECEIPTS, (e.get("complaint") or {}).get("receipt"))):
            if not file:
                continue
            if file not in names:
                names[file] = shot_name(e, file, set(names.values()))
            path = home / kind / names[file]
            if path.exists() and path.stat().st_size:
                continue
            if time.monotonic() > deadline:
                left += 1
                continue
            try:
                path.write_bytes(fetch_shot(cfg, file))
                saved += 1
            except Exception as error:  # one missing picture must not hold up the table
                failed += 1
                log("shot_failed", file=file, error=str(error)[:120])

    def link(kind, file):
        path = home / kind / names[file]
        file_id = item_id(path) if path.exists() else None
        return names[file], file_url(file_id) if file_id else None

    rows = table_rows(entries, link)
    table = home / f"舆情统计台账-{safe(topic['name'])}.xlsx"
    mark = digest([COLUMNS, rows])
    if mine.get("table") != mark or not table.exists():
        overwrite(table, workbook([("台账", COLUMNS, rows)]))
        mine["table"] = mark
    ids = {"sheetUrl": item_id(table), "driveUrl": item_id(home), "screenshotsUrl": item_id(home / SHOTS)}
    if all(ids.values()):
        links = {"sheetUrl": f"https://docs.google.com/spreadsheets/d/{ids['sheetUrl']}/edit",
                 **{k: f"https://drive.google.com/drive/folders/{ids[k]}" for k in ("driveUrl", "screenshotsUrl")}}
        if links != topic["links"]:
            if topic["links"].get("driveUrl") and "old" not in mine:
                mine["old"] = topic["links"]  # where the topic's files were before
            http, _ = request(cfg, "/special/drive", {"Content-Type": "application/json"}, json.dumps({"slug": topic["slug"], **links}).encode())
            if http != 200:
                log("links_failed", topic=topic["slug"], http=http)
        mine["links"] = links
    return entries, saved, failed, left


def summary(base, topics, state, ledgers):
    columns = [("专项", 24), ("状态", 9), ("立项", 12), ("关键词", 46), ("台账", 8), ("有效", 8), ("失效", 8), ("已取证", 8), ("已投诉条数", 11), ("台账表", 9), ("文件夹", 9)]
    rows = []
    for t in topics:
        entries = ledgers.get(t["slug"])
        if entries is None:
            return False
        links = state.get(t["slug"], {}).get("links") or {}
        open_ = lambda url: ("打开", url) if url else ("", None)
        rows.append([(t["name"], None), ("已归档" if t["status"] == "archived" else "进行中", None), (when(t["establishedAt"])[:10], None), (t["words"], None),
                     (len(entries), None), (sum(not e["dead"] for e in entries), None), (sum(e["dead"] for e in entries), None),
                     (sum(e["evidenced"] for e in entries), None), (sum(e["complained"] for e in entries), None),
                     open_(links.get("sheetUrl")), open_(links.get("driveUrl"))])
    mark = digest([columns, rows])
    path = base / "专项总表.xlsx"
    if state.get("_summary") != mark or not path.exists():
        overwrite(path, workbook([("专项总表", columns, rows)]))
        state["_summary"] = mark
    return True


def run(args):
    lock = open(ROOT / "drive-sync.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return 0
    cfg = json.loads((ROOT / "config.json").read_text())
    try:
        base = drive_root(cfg) / FOLDER
        base.mkdir(exist_ok=True)
    except (OSError, RuntimeError) as error:
        log("drive_unavailable", error=str(error)[:200])
        return 1
    http, body = request(cfg, "/special/ledger")
    if http != 200:
        log("ledger_failed", http=http)
        return 1
    state = json.loads(STATE.read_text()) if STATE.exists() else {}
    deadline = time.monotonic() + args.minutes * 60
    ledgers, totals, errors = {}, [0, 0, 0], 0
    for topic in body["topics"]:
        if args.topic and topic["slug"] != args.topic:
            continue
        try:
            ledgers[topic["slug"]], *counts = sync_topic(cfg, base, topic, state, deadline)
            totals = [a + b for a, b in zip(totals, counts)]
        except Exception as error:  # one topic must not hold up the rest
            errors += 1
            log("topic_failed", topic=topic["slug"], error=str(error)[:200])
        STATE.write_text(json.dumps(state, ensure_ascii=False))
    if not args.topic:
        summary(base, body["topics"], state, ledgers)
        STATE.write_text(json.dumps(state, ensure_ascii=False))
    log("done", topics=len(ledgers), shots=totals[0], failed=totals[1], left=totals[2], errors=errors)
    return 1 if errors else 0


def main():
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)
    go = commands.add_parser("run")
    go.add_argument("--topic")
    go.add_argument("--minutes", type=float, default=25)
    return run(parser.parse_args())


if __name__ == "__main__":
    sys.exit(main())
