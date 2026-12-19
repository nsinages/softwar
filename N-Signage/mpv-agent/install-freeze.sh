#!/usr/bin/env bash
# N-Signage: Freeze (website: Media page → snowflake button on an image or video).
# The display shows only that image, or plays only that video on repeat, until Unfreeze.
# The choice is kept only on the Pi (data/freeze.json), never in the website's database.
#
# Run on the Pi from the folder holding these files:
#   lan_upload.py  player.py  durations.lua  install-freeze.sh
#
#   sudo bash install-freeze.sh            install / update
#   sudo bash install-freeze.sh --status   show whether Freeze is installed and what is frozen
#
# What it does:
#   1. copies lan_upload.py to app/ (adds /lan-freeze), player.py and durations.lua to player/
#      (each replaced file is kept once as <file>.pre-freeze.bak)
#   2. restarts the API and the player
set -euo pipefail

NS_USER="${NS_USER:-ns}"
NS_HOME="${NS_HOME:-/home/$NS_USER/n-signage}"
HERE="$(cd "$(dirname "$0")" && pwd)"

ok()  { echo "  ✓ $*"; }
die() { echo "  ✗ $*" >&2; exit 1; }

if [[ "${1:-}" == "--status" ]]; then
  echo "== API";    curl -fsS http://127.0.0.1:5000/lan-freeze 2>/dev/null && echo || echo "/lan-freeze not answering (not installed, or the API is down)"
  echo "== player"; grep -q 'nsdurations-freeze' "$NS_HOME/player/player.py" && echo "freeze-aware" || echo "OLD player.py"
  echo "== hook";   grep -q 'frozen_name' "$NS_HOME/player/durations.lua" 2>/dev/null && echo "freeze-aware" || echo "OLD durations.lua"
  echo "== log";    journalctl -u n-signage-player --no-pager -n 300 | grep -iE 'frozen|unfrozen|freeze' | tail -5 || true
  exit 0
fi

[[ $EUID -eq 0 ]] || die "run with sudo"
[[ -d "$NS_HOME/app" && -d "$NS_HOME/player" ]] || die "$NS_HOME/app and /player not found (set NS_HOME)"
grep -q 'lan_upload.register(app)' "$NS_HOME/app/app.py" || die "app.py has no lan_upload lines (Pi older than REV3: upgrade it first)"
for f in lan_upload.py player.py durations.lua; do [[ -f "$HERE/$f" ]] || die "$f missing next to this script"; done
python3 -c "import ast,sys; [ast.parse(open(f).read()) for f in sys.argv[1:]]" \
  "$HERE/player.py" "$HERE/lan_upload.py" || die "a Python file is damaged"

put() {  # put <source> <target>
  [[ -f "$2" && ! -f "$2.pre-freeze.bak" ]] && cp -p "$2" "$2.pre-freeze.bak"
  install -o "$NS_USER" -g "$NS_USER" -m 0644 "$1" "$2"
}
put "$HERE/lan_upload.py" "$NS_HOME/app/lan_upload.py"
put "$HERE/player.py"     "$NS_HOME/player/player.py"
put "$HERE/durations.lua" "$NS_HOME/player/durations.lua"
ok "files copied"

systemctl restart n-signage-api n-signage-player
sleep 4
systemctl is-active --quiet n-signage-api    || die "n-signage-api did not start: journalctl -u n-signage-api -n 30"
systemctl is-active --quiet n-signage-player || die "n-signage-player did not start: journalctl -u n-signage-player -n 30"
curl -fsS http://127.0.0.1:5000/lan-freeze >/dev/null || die "/lan-freeze does not answer"
ok "Freeze installed (API and player restarted)"
