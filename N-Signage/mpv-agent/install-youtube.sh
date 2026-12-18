#!/usr/bin/env bash
# N-Signage: YouTube links on the display (website: Upload → "Play a YouTube video").
#
# Run on the Pi from the folder holding these files:
#   youtube.py  player.py  lan_upload.py  cloud_agent_v2.1.py  install-youtube.sh
#
#   sudo ./install-youtube.sh            install / update
#   sudo ./install-youtube.sh --status   show versions and the download status
#
# What it does:
#   1. copies youtube.py to app/ and player/, player.py to player/, lan_upload.py and the cloud
#      agent (2.1-ns5) to app/ (each replaced file is kept once as <file>.pre-youtube.bak)
#   2. app.py: accepts ".yt" files and lets youtube.py check them before they are saved
#   3. installs a current yt-dlp into the API's venv (the Debian package is too old for YouTube)
#      and a weekly timer that keeps it current (YouTube changes often; old yt-dlp stops working)
#   4. restarts the API, player and cloud agent
set -euo pipefail

NS_USER="${NS_USER:-ns}"
NS_HOME="${NS_HOME:-/home/$NS_USER/n-signage}"
VENV="$NS_HOME/venv"
HERE="$(cd "$(dirname "$0")" && pwd)"

ok()  { echo "  ✓ $*"; }
die() { echo "  ✗ $*" >&2; exit 1; }

if [[ "${1:-}" == "--status" ]]; then
  echo "== yt-dlp";  "$VENV/bin/yt-dlp" --version 2>/dev/null || echo "not installed in $VENV"
  echo "== agent";   grep -m1 -o "^AGENT_VERSION = '[^']*'" "$NS_HOME/app/cloud_agent.py" || true
  echo "== app.py";  grep -c 'youtube.register(app)' "$NS_HOME/app/app.py" >/dev/null && echo "checks .yt uploads" || echo "NOT patched"
  echo "== timer";   systemctl is-active n-signage-ytdlp-update.timer || true
  echo "== downloads"; cat "$NS_HOME/data/youtube/status.json" 2>/dev/null || echo "(none yet)"; echo
  ls -lh "$NS_HOME/data/youtube" 2>/dev/null | grep -v status.json || true
  echo "== player log"; journalctl -u n-signage-player --no-pager -n 200 | grep -i youtube | tail -8 || true
  exit 0
fi

[[ $EUID -eq 0 ]] || die "run with sudo"
[[ -d "$NS_HOME/app" && -d "$NS_HOME/player" ]] || die "$NS_HOME/app and /player not found (set NS_HOME)"
[[ -x "$VENV/bin/python" ]] || die "API venv not found at $VENV"
for f in youtube.py player.py lan_upload.py cloud_agent_v2.1.py; do [[ -f "$HERE/$f" ]] || die "$f missing next to this script"; done
python3 -c "import ast,sys; [ast.parse(open(f).read()) for f in sys.argv[1:]]" \
  "$HERE/youtube.py" "$HERE/player.py" "$HERE/lan_upload.py" "$HERE/cloud_agent_v2.1.py" || die "a Python file is damaged"

put() {  # put <source> <target>
  [[ -f "$2" && ! -f "$2.pre-youtube.bak" ]] && cp -p "$2" "$2.pre-youtube.bak"
  install -o "$NS_USER" -g "$NS_USER" -m 0644 "$1" "$2"
}
put "$HERE/youtube.py"          "$NS_HOME/app/youtube.py"
put "$HERE/youtube.py"          "$NS_HOME/player/youtube.py"
put "$HERE/player.py"           "$NS_HOME/player/player.py"
put "$HERE/lan_upload.py"       "$NS_HOME/app/lan_upload.py"
put "$HERE/cloud_agent_v2.1.py" "$NS_HOME/app/cloud_agent.py"
ok "files copied"

APP="$NS_HOME/app/app.py"
[[ -f "$APP.pre-youtube.bak" ]] || cp -p "$APP" "$APP.pre-youtube.bak"
python3 - "$APP" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
if '".yt"' not in s:
    old = '".mp4", ".mkv", ".mov", ".avi", ".webm"\n}'
    if old not in s: sys.exit('MEDIA_EXT block not found in app.py')
    s = s.replace(old, '".mp4", ".mkv", ".mov", ".avi", ".webm",\n    ".yt",  # YouTube link (youtube.py checks it; the player downloads and plays the video)\n}', 1)
if 'youtube.register(app)' not in s:
    old = 'lan_upload.register(app)\n'
    if old not in s: sys.exit('lan_upload.register(app) not found in app.py')
    s = s.replace(old, old + 'import youtube  # YouTube links: checks ".yt" uploads before they are saved\nyoutube.register(app)\n', 1)
open(p, 'w').write(s)
PY
ok "app.py accepts YouTube links"

sudo -u "$NS_USER" "$VENV/bin/pip" install --disable-pip-version-check -q -U "yt-dlp[default]"
ok "yt-dlp $("$VENV/bin/yt-dlp" --version) → $VENV/bin/yt-dlp"

cat > /etc/systemd/system/n-signage-ytdlp-update.service <<EOF
[Unit]
Description=N-Signage: keep yt-dlp current (YouTube links)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=$NS_USER
Nice=15
ExecStart=$VENV/bin/pip install --disable-pip-version-check -q -U yt-dlp[default]
EOF
cat > /etc/systemd/system/n-signage-ytdlp-update.timer <<'EOF'
[Unit]
Description=N-Signage: weekly yt-dlp update

[Timer]
OnBootSec=15min
OnUnitActiveSec=7d
RandomizedDelaySec=6h
Persistent=true

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now n-signage-ytdlp-update.timer >/dev/null
ok "weekly yt-dlp update timer"

systemctl restart n-signage-api n-signage-player n-signage-cloud
sleep 4
for s in n-signage-api n-signage-player n-signage-cloud; do
  systemctl is-active --quiet "$s" && ok "$s running" || die "$s did not start: journalctl -u $s -n 50"
done
echo "Done. Add a YouTube link on the website (Upload). The display downloads the full video, then plays it."
