#!/usr/bin/env python3
"""Weekly copy of the production D1 database to this Mac, read page by page.

`wrangler d1 export` would block the live database while it runs; plain SELECTs do not. The result is an
ordinary SQLite file (gzip), checked before it replaces anything. Credentials are left out: after a
restore the API keys and the Telegram token have to be entered again.

    python3 backup.py            # back up now
    python3 backup.py --check F  # open an existing backup and count its rows
"""
import argparse
import concurrent.futures
import datetime
import fcntl
import gzip
import json
import os
import pathlib
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

REPO = pathlib.Path(os.environ.get("TRONGEO_REPO", pathlib.Path.home() / "Documents/project/geo-seo-system"))
HOME = pathlib.Path.home() / "Library/Application Support/TronGeo/d1-backup"
ACCOUNT = "a828bebda1f352216c7d7da425bad17a"
DATABASE = "geo-seo-system-db"
KEEP = 8
PAGE = 1000
SKIP = {"_cf_KV", "sqlite_sequence", "sqlite_stat1", "d1_migrations"}
# Credential columns are blanked in the copy (promptTokens and the like are counters, not credentials).
SECRET_COLUMN = re.compile(r"api_?key|token(?!s$)|secret|passw|smtp_?pass|webhook_?url", re.I)
SECRET_CONFIG_KEYS = ("token", "secret", "password", "api_key", "cookie")


def query(sql):
    if not sql.lstrip().upper().startswith("SELECT"):
        raise ValueError("read only")
    last = ""
    for attempt in range(4):
        if attempt:
            time.sleep(5 * attempt)
        run = subprocess.run(
            ["npx", "--no-install", "wrangler", "d1", "execute", DATABASE, "--remote",
             "--config", "wrangler.cron.jsonc", "--json", "--command", sql],
            cwd=REPO, capture_output=True, text=True, timeout=180,
            env={**os.environ, "CLOUDFLARE_ACCOUNT_ID": ACCOUNT},
        )
        try:
            return json.loads(run.stdout)[0]["results"]
        except Exception:
            last = (run.stdout + run.stderr)[-400:]
    raise RuntimeError(f"query failed: {sql[:120]} … {last}")


def quote(name):
    return '"' + name.replace('"', '""') + '"'


def pages(table):
    top = query(f"SELECT max(rowid) AS top FROM {quote(table)}")[0]["top"] or 0
    return [(table, start, start + PAGE) for start in range(0, top + 1, PAGE)]


def fetch(page):
    table, low, high = page
    return table, query(f"SELECT rowid AS __rowid, * FROM {quote(table)} WHERE rowid > {low} AND rowid <= {high}")


def clean(table, row):
    for column, value in row.items():
        if value is not None and SECRET_COLUMN.search(column):
            row[column] = ""
    if table == "sysConfigs" and any(word in str(row.get("configKey", "")).lower() for word in SECRET_CONFIG_KEYS):
        row["configValue"] = ""
    return row


def counts(con):
    names = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    return {n: con.execute(f"SELECT count(*) FROM {quote(n)}").fetchone()[0] for n in sorted(names)}


def copy_database(path):
    schema = query("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL")
    tables = [s for s in schema if s["type"] == "table" and s["name"] not in SKIP and not s["name"].startswith("_cf")]
    names = [t["name"] for t in tables]
    con = sqlite3.connect(path)
    for table in tables:
        con.execute(table["sql"])
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        todo = [page for found in pool.map(pages, names) for page in found]
        for table, rows in pool.map(fetch, todo):
            for row in rows:
                clean(table, row)
                rowid = row.pop("__rowid")
                columns = ", ".join(["rowid", *map(quote, row)])
                marks = ", ".join("?" * (len(row) + 1))
                con.execute(f"INSERT INTO {quote(table)} ({columns}) VALUES ({marks})", [rowid, *row.values()])
            con.commit()
    for item in schema:
        if item["type"] == "index":
            con.execute(item["sql"])
    con.commit()
    if con.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
        raise RuntimeError("integrity check failed")
    have = counts(con)
    con.close()
    live = {n: query(f"SELECT count(*) AS n FROM {quote(n)}")[0]["n"] for n in ("monitor_articles", "collections", "citations", "analyses")}
    for name, n in live.items():
        if have.get(name, 0) < n * 0.99:
            raise RuntimeError(f"{name}: copied {have.get(name)} of {n} rows")
    return have


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", metavar="FILE")
    args = parser.parse_args()
    if args.check:
        with tempfile.TemporaryDirectory() as folder:
            plain = pathlib.Path(folder) / "check.sqlite"
            with gzip.open(args.check) as source, open(plain, "wb") as target:
                shutil.copyfileobj(source, target)
            con = sqlite3.connect(plain)
            print(con.execute("PRAGMA integrity_check").fetchone()[0], json.dumps(counts(con)))
        return

    os.umask(0o077)
    HOME.mkdir(parents=True, exist_ok=True)
    lock = open(HOME / "backup.lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        sys.exit("another backup is running")
    started = time.time()
    with tempfile.TemporaryDirectory(dir=HOME) as folder:
        plain = pathlib.Path(folder) / "copy.sqlite"
        rows = copy_database(plain)
        packed = pathlib.Path(folder) / "copy.sqlite.gz"
        with open(plain, "rb") as source, gzip.open(packed, "wb", compresslevel=6) as target:
            shutil.copyfileobj(source, target)
        final = HOME / f"geo-seo-system-{datetime.datetime.now():%Y%m%d-%H%M}.sqlite.gz"
        os.replace(packed, final)
    for old in sorted(HOME.glob("geo-seo-system-*.sqlite.gz"))[:-KEEP]:
        old.unlink()
    print(json.dumps({"at": datetime.datetime.now().isoformat(timespec="seconds"), "file": final.name,
                      "mb": round(final.stat().st_size / 1e6, 1), "rows": sum(rows.values()), "tables": len(rows),
                      "seconds": round(time.time() - started)}))


if __name__ == "__main__":
    main()
