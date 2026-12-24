# Weekly D1 backup

Copies the production D1 database to `~/Library/Application Support/TronGeo/d1-backup/` every Sunday 10:20
and keeps the last 8 copies. It reads page by page, so the site keeps working meanwhile
(`wrangler d1 export` would block it). It uses this Mac's existing `wrangler` login.

- Credentials (API keys, tokens, webhook URLs, password hashes) are blanked. Enter them again after a restore.
- Install: copy `backup.py` and `run.sh` to that folder, the plist to `~/Library/LaunchAgents/`, then
  `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.trongeo.d1-backup.plist`.
- Check a copy: `python3 backup.py --check FILE`. Restore: `gunzip`, `sqlite3 copy.sqlite .dump > dump.sql`,
  then `wrangler d1 execute <new database> --remote --file dump.sql`.
