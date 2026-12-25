#!/usr/bin/env bash
# N-Signage: files of any size and fast upload on the same Wi-Fi (REV13).
#
# Run on the Pi. This folder holds app.py, lan_upload.py and this script; the package
# n-signage-rtc-rev5-<version>.tar.gz lies in this folder or in the one above it (/tmp).
#
#   sudo bash install-fast-upload.sh            install / update
#   sudo bash install-fast-upload.sh --status   show whether everything is installed
#   sudo bash install-fast-upload.sh --undo     put the previous app.py and lan_upload.py back
#
# What it does:
#   1. copies app.py and lan_upload.py to app/ (each replaced file is kept once as
#      <file>.pre-fast.bak) and restarts the API; if the API does not answer, the files that were
#      there before this run are put back
#   2. runs the installer of the remote-upload package (service and cloud agent)
# Media, settings, Freeze, Wi-Fi and the player are not touched.
set -euo pipefail

NS_USER="${NS_USER:-ns}"
NS_HOME="${NS_HOME:-/home/$NS_USER/n-signage}"
API="${NS_API:-http://127.0.0.1:5000}"
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$NS_HOME/app"

ok()  { echo "  ✓ $*"; }
die() { echo "  ✗ $*" >&2; exit 1; }
code() { curl -s -m 5 -o /dev/null -w '%{http_code}' "$API$1" || true; }
# /lan-ingest is new in app.py; GET /lan-part answers 405 (it takes POST only) with the new lan_upload.py
new_api() { [[ "$(code /lan-ingest)" == 200 && "$(code /lan-part)" == 405 ]]; }
wait_api() { local i; for i in $(seq 1 25); do sleep 1; "$@" && return 0; done; return 1; }
old_api() { [[ "$(code /api/status)" == 200 ]]; }

if [[ "${1:-}" == "--status" ]]; then
  echo "== files of any size, fast upload"; new_api && echo "installed" || echo "NOT installed (or the API is down)"
  echo "== remote-upload service"; curl -s -m 5 http://127.0.0.1:5081/health || echo "not answering"; echo
  echo "== free space for media"; df -h "$NS_HOME/media" | tail -1 | awk '{print $4 " free of " $2}'
  exit 0
fi

[[ $EUID -eq 0 ]] || die "run with sudo"
[[ -d "$APP" && -d "$NS_HOME/media" ]] || die "$NS_HOME is not an N-Signage display (set NS_HOME)"

if [[ "${1:-}" == "--undo" ]]; then
  [[ -f "$APP/app.py.pre-fast.bak" && -f "$APP/lan_upload.py.pre-fast.bak" ]] || die "no backup found: nothing to undo"
  cp -p "$APP/app.py.pre-fast.bak" "$APP/app.py"
  cp -p "$APP/lan_upload.py.pre-fast.bak" "$APP/lan_upload.py"
  systemctl restart n-signage-api
  wait_api old_api || die "n-signage-api does not answer: journalctl -u n-signage-api -n 30"
  ok "previous app.py and lan_upload.py are back (the remote-upload service works with both)"
  exit 0
fi
[[ -z "${1:-}" ]] || die "unknown option $1 (use --status or --undo)"

# ---- checks before anything is changed ----
for f in app.py lan_upload.py; do [[ -f "$HERE/$f" ]] || die "$f missing next to this script"; done
python3 -c "import ast,sys; [ast.parse(open(f,encoding='utf-8').read()) for f in sys.argv[1:]]" \
  "$HERE/app.py" "$HERE/lan_upload.py" || die "a Python file is damaged: copy the folder again"
[[ -f "$APP/lan_upload.py" ]] || die "app/lan_upload.py not found (Pi older than REV3: upgrade it first)"
[[ -f "$APP/youtube.py" ]] || die "app/youtube.py not found (Pi older than REV6): do “From REV5” in the guide first"
PKG="$(ls -t "$HERE"/n-signage-rtc-rev5-*.tar.gz "$HERE"/../n-signage-rtc-rev5-*.tar.gz 2>/dev/null | sort -V -t- -k5 | tail -1 || true)"
[[ -n "$PKG" ]] || die "n-signage-rtc-rev5-….tar.gz not found here or in the folder above: copy it too"
gzip -t "$PKG" 2>/dev/null || die "$(basename "$PKG") is damaged or not copied completely: copy it again"
BUSY="$(find "$NS_HOME/media" "$NS_HOME/data/rtc-tmp" -maxdepth 1 -name '*.part' -mmin -1 2>/dev/null | head -1 || true)"
[[ -z "$BUSY" ]] || die "an upload is running on this display: wait until it has finished, then run this again"

# ---- 1. API files ----
OLD="$(mktemp -d)"; UNPACK="$(mktemp -d)"
trap 'rm -rf "$OLD" "$UNPACK"' EXIT
tar -xzf "$PKG" -C "$UNPACK"
for f in app.py lan_upload.py; do
  cp -p "$APP/$f" "$OLD/$f"
  [[ -f "$APP/$f.pre-fast.bak" ]] || cp -p "$APP/$f" "$APP/$f.pre-fast.bak"
  install -o "$NS_USER" -g "$NS_USER" -m 0644 "$HERE/$f" "$APP/$f"
done
ok "app.py and lan_upload.py copied"
systemctl restart n-signage-api
if ! wait_api new_api; then
  cp -p "$OLD/app.py" "$OLD/lan_upload.py" "$APP/"
  systemctl restart n-signage-api
  die "the new API did not answer; the previous files are back. See: journalctl -u n-signage-api -n 50"
fi
ok "files of any size, fast upload on the same Wi-Fi"

# ---- 2. remote-upload service + cloud agent ----
# (its closing hints name a folder that is deleted here: left out)
bash "$UNPACK/n-signage-rtc-rev5/install-rtc-service.sh" | sed '/^Done\./,$d'
echo "Finished: this display is on REV13."
