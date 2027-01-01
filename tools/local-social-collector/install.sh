#!/bin/bash
# Install or update the local collector (Weibo/Tieba/Bilibili/Xiaohongshu + 百分点/智推时代) on this Mac.
# Usage: tools/local-social-collector/install.sh   (re-run after editing collector.py)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$HOME/Library/Application Support/TronGeo/local-social-collector"
LABEL="com.trongeo.local-social-collector"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$ROOT"
[ -x "$ROOT/venv/bin/python" ] || python3 -m venv "$ROOT/venv"
"$ROOT/venv/bin/pip" install -q --disable-pip-version-check playwright certifi openpyxl
cp "$HERE/collector.py" "$ROOT/collector.py"
cp "$HERE/industry.py" "$ROOT/industry.py"
cp "$HERE/evidence.py" "$ROOT/evidence.py"
cp "$HERE/complaint.py" "$ROOT/complaint.py"
cp "$HERE/drive_sync.py" "$ROOT/drive_sync.py"
if [ ! -f "$ROOT/config.json" ]; then
  echo "缺少 $ROOT/config.json（需要 endpoint 与 token，见 README）" >&2
  exit 1
fi
chmod 600 "$ROOT/config.json"
sed "s#__ROOT__#$ROOT#g" "$HERE/$LABEL.plist" > "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
# 行业动态 agent (every 15 minutes, no browser).
AGENT_LABEL="com.trongeo.industry-agent"
AGENT_PLIST="$HOME/Library/LaunchAgents/$AGENT_LABEL.plist"
sed "s#__ROOT__#$ROOT#g" "$HERE/$AGENT_LABEL.plist" > "$AGENT_PLIST"
launchctl bootout "gui/$(id -u)/$AGENT_LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$AGENT_PLIST"
# 专项处置取证 (signed-out headless browser, :30 of every collection hour).
EVIDENCE_LABEL="com.trongeo.special-evidence"
EVIDENCE_PLIST="$HOME/Library/LaunchAgents/$EVIDENCE_LABEL.plist"
sed "s#__ROOT__#$ROOT#g" "$HERE/$EVIDENCE_LABEL.plist" > "$EVIDENCE_PLIST"
launchctl bootout "gui/$(id -u)/$EVIDENCE_LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$EVIDENCE_PLIST"
# 专项处置加急 (a topic opened by hand starts within a minute).
RUSH_LABEL="com.trongeo.special-rush"
RUSH_PLIST="$HOME/Library/LaunchAgents/$RUSH_LABEL.plist"
sed "s#__ROOT__#$ROOT#g" "$HERE/$RUSH_LABEL.plist" > "$RUSH_PLIST"
launchctl bootout "gui/$(id -u)/$RUSH_LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$RUSH_PLIST"
# 专项处置投诉 (own signed-in profile, no window; submits only posts with a quoted violation).
COMPLAINT_LABEL="com.trongeo.special-complaint"
COMPLAINT_PLIST="$HOME/Library/LaunchAgents/$COMPLAINT_LABEL.plist"
sed "s#__ROOT__#$ROOT#g" "$HERE/$COMPLAINT_LABEL.plist" > "$COMPLAINT_PLIST"
launchctl bootout "gui/$(id -u)/$COMPLAINT_LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$COMPLAINT_PLIST"
# 专项台账同步到 Google Drive (through the Drive app on this Mac).
DRIVE_LABEL="com.trongeo.special-drive"
DRIVE_PLIST="$HOME/Library/LaunchAgents/$DRIVE_LABEL.plist"
sed "s#__ROOT__#$ROOT#g" "$HERE/$DRIVE_LABEL.plist" > "$DRIVE_PLIST"
launchctl bootout "gui/$(id -u)/$DRIVE_LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$DRIVE_PLIST"
echo "已安装：浏览器采集在新加坡时间 7–23 点每小时及 1、3、5 点的 :05 运行；行业动态 agent 每 15 分钟运行；专项取证在各轮 :30 运行，手动立项的 1 分钟内开始；专项投诉每分钟看一次队列；台账每小时 :40 同步到 Google Drive。首次请执行："
echo "  \"$ROOT/venv/bin/python\" \"$ROOT/collector.py\" login weibo"
echo "  \"$ROOT/venv/bin/python\" \"$ROOT/collector.py\" login xiaohongshu"
echo "  \"$ROOT/venv/bin/python\" \"$ROOT/collector.py\" login percent"
echo "  \"$ROOT/venv/bin/python\" \"$ROOT/collector.py\" login genoptima"
echo "  \"$ROOT/venv/bin/python\" \"$ROOT/complaint.py\" login"
