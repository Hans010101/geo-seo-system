#!/bin/zsh
# Weekly TRON GEO database backup (launchd: com.trongeo.d1-backup). Notifies on failure.
export NVM_DIR="$HOME/.nvm"; . "$NVM_DIR/nvm.sh" >/dev/null
D="$HOME/Library/Application Support/TronGeo/d1-backup"
/usr/bin/env python3 "$D/backup.py" >> "$D/backup.log" 2>&1
code=$?
if [ $code -ne 0 ]; then
  /usr/bin/osascript -e 'display notification "每周数据库备份失败，详见 TronGeo/d1-backup/backup.log" with title "TRON GEO 备份"' >/dev/null 2>&1
fi
exit $code
