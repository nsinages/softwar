#!/usr/bin/env bash
# =============================================================================
# N-Signage REV5 — install / update / check / remove remote uploads over WebRTC
#
# Lets the owner upload from ANY network (phone on mobile data, office Wi-Fi…) straight to this
# display: UDP hole punching with STUN, end-to-end encrypted, no relay, no cloud storage.
#
# Run on the Pi, inside the unpacked package folder:
#   sudo ./install-rtc-service.sh              install or update
#   sudo ./install-rtc-service.sh --status     health, logs, what the website sees
#   sudo ./install-rtc-service.sh --uninstall  remove it and restore the previous cloud agent
#
# What it changes:
#   /usr/local/bin/n-signage-rtc                 the service (one static binary)
#   /etc/systemd/system/n-signage-rtc.service    its sandboxed unit
#   <N-Signage>/data/rtc-tmp/                    private temp folder (0700)
#   <N-Signage>/app/cloud_agent.py               REV5 agent 2.1-ns4 (backup: cloud_agent.py.pre-rev5.bak)
# Nothing else: player, media API, Wi-Fi, discovery, device id and secret stay untouched.
# =============================================================================
set -euo pipefail

UNIT=n-signage-rtc.service
UNIT_PATH=/etc/systemd/system/$UNIT
BIN=/usr/local/bin/n-signage-rtc
AGENT_UNIT=n-signage-cloud.service
PKG="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"

die() { echo "ERROR: $*" >&2; exit 1; }
ok() { echo "  ✓ $*"; }
[ "$(id -u)" -eq 0 ] || die "run with sudo:  sudo $0 ${1:-}"

# ---- where N-Signage lives: read it from the cloud agent's unit (never guessed when it exists) ----
AGENT_PY=""; NS_HOME=""; NS_USER=""
if systemctl cat "$AGENT_UNIT" >/dev/null 2>&1; then
  NS_USER="$(systemctl show -p User --value "$AGENT_UNIT")"
  AGENT_PY="$(systemctl show -p ExecStart --value "$AGENT_UNIT" | grep -o '/[^ ;]*cloud_agent[^ ;]*\.py' | head -1 || true)"
fi
if [ -n "$AGENT_PY" ]; then NS_HOME="$(dirname "$(dirname "$AGENT_PY")")"; fi
NS_HOME="${NS_HOME:-/home/ns/n-signage}"
NS_USER="${NS_USER:-ns}"
AGENT_PY="${AGENT_PY:-$NS_HOME/app/cloud_agent.py}"
NS_GROUP="$(id -gn "$NS_USER" 2>/dev/null || echo "$NS_USER")"
BACKUP="$AGENT_PY.pre-rev5.bak"

health() {
  python3 - <<'PY' 2>/dev/null
import json, urllib.request
try:
    with urllib.request.urlopen('http://127.0.0.1:5081/health', timeout=3) as r:
        h = json.load(r)
    print(json.dumps(h))
except Exception as e:
    print('{"ok": false, "error": "%s"}' % type(e).__name__)
PY
}

case "${1:-}" in
  --status)
    echo "== n-signage-rtc"; systemctl --no-pager --lines=0 status "$UNIT" || true
    echo; echo "== local health"; health
    echo; echo "== cloud agent"; grep -m1 -o "AGENT_VERSION = '[^']*'" "$AGENT_PY" || echo "agent not found at $AGENT_PY"
    echo; echo "== network check (can this network be hole-punched?)"
    "$BIN" nat-check 2>&1 || true
    echo; echo "== last log lines (no SDP, keys or customer addresses are ever logged)"
    journalctl -u "$UNIT" -n 25 --no-pager || true
    exit 0 ;;
  --uninstall)
    systemctl disable --now "$UNIT" 2>/dev/null || true
    rm -f "$UNIT_PATH" "$BIN"
    systemctl daemon-reload
    if [ -f "$BACKUP" ]; then
      install -o "$NS_USER" -g "$NS_GROUP" -m 0644 "$BACKUP" "$AGENT_PY"
      systemctl restart "$AGENT_UNIT" || true
      ok "previous cloud agent restored"
    fi
    rm -rf "$NS_HOME/data/rtc-tmp"
    echo "Remote uploads removed. Same-Wi-Fi uploads and playback are unaffected."
    exit 0 ;;
  ""|--install) ;;
  *) die "unknown option $1 (use --status or --uninstall)" ;;
esac

echo "N-Signage REV5 remote uploads: installing for user '$NS_USER' in $NS_HOME"

# ---- checks before touching anything ----
[ -f "$NS_HOME/data/device_identity.json" ] || die "$NS_HOME/data/device_identity.json not found (is this an N-Signage display?)"
[ -s "$NS_HOME/data/cloud_secret" ] || die "$NS_HOME/data/cloud_secret not found: the cloud agent must have run once"
[ -f "$AGENT_PY" ] || die "cloud agent not found at $AGENT_PY"
command -v python3 >/dev/null || die "python3 is not installed"
case "$(uname -m)" in
  aarch64|arm64) SRC="$PKG/n-signage-rtc-linux-arm64" ;;
  armv7l|armv6l) SRC="$PKG/n-signage-rtc-linux-armv6" ;;
  x86_64) SRC="$PKG/n-signage-rtc-linux-amd64" ;;
  *) die "unsupported CPU $(uname -m)" ;;
esac
[ -f "$SRC" ] || die "missing $(basename "$SRC") in the package"
for f in n-signage-rtc.service cloud_agent.py; do [ -f "$PKG/$f" ] || die "missing $f in the package"; done
if [ -f "$PKG/SHA256SUMS" ]; then
  (cd "$PKG" && sha256sum --quiet -c SHA256SUMS) || die "package files are damaged (SHA256SUMS mismatch)"
  ok "package checksums verified"
fi
python3 -m py_compile "$PKG/cloud_agent.py" || die "cloud_agent.py in the package does not compile"
"$SRC" version >/dev/null || die "$(basename "$SRC") does not run on this Pi"

# ---- install the service ----
install -o root -g root -m 0755 "$SRC" "$BIN.new" && mv -f "$BIN.new" "$BIN"
ok "service binary $("$BIN" version) → $BIN"
install -d -o "$NS_USER" -g "$NS_GROUP" -m 0700 "$NS_HOME/data/rtc-tmp"
sed -e "s|@USER@|$NS_USER|g" -e "s|@GROUP@|$NS_GROUP|g" -e "s|@HOME@|$NS_HOME|g" "$PKG/n-signage-rtc.service" > "$UNIT_PATH.new"
chmod 0644 "$UNIT_PATH.new" && mv -f "$UNIT_PATH.new" "$UNIT_PATH"
ok "systemd unit $UNIT_PATH"

# ---- REV5 cloud agent (reports the service, wakes it when the owner opens the Upload page) ----
if [ ! -f "$BACKUP" ]; then
  cp -p "$AGENT_PY" "$BACKUP"
  ok "previous agent backed up to $BACKUP"
fi
sed -e "s|^BASE = Path('/home/ns/n-signage')|BASE = Path('$NS_HOME')|" "$PKG/cloud_agent.py" > "$AGENT_PY.new"
grep -q "^BASE = Path('$NS_HOME')" "$AGENT_PY.new" || die "could not set the agent's folder to $NS_HOME"
chown "$NS_USER:$NS_GROUP" "$AGENT_PY.new" && chmod 0644 "$AGENT_PY.new" && mv -f "$AGENT_PY.new" "$AGENT_PY"
ok "cloud agent $(grep -m1 -o "^AGENT_VERSION = '[^']*'" "$AGENT_PY" | cut -d"'" -f2) → $AGENT_PY"

systemctl daemon-reload
systemctl enable "$UNIT" >/dev/null 2>&1
systemctl restart "$UNIT"
systemctl restart "$AGENT_UNIT"

# ---- verify ----
for _ in 1 2 3 4 5 6 7 8 9 10; do
  H="$(health)"; case "$H" in *'"ok": true'*) break ;; esac; sleep 1
done
echo "  health: $H"
case "$H" in
  *'"ok": true'*) ok "n-signage-rtc is running" ;;
  *) journalctl -u "$UNIT" -n 20 --no-pager || true; die "the service did not start (see the log above)" ;;
esac
systemctl is-active --quiet "$AGENT_UNIT" && ok "cloud agent restarted" || echo "  ! cloud agent is not active: journalctl -u $AGENT_UNIT -n 30"
cat <<EOF

Done. Within about a minute the website shows this display as
  "Ready: direct upload from any network"   (Upload page)
Check any time with:  sudo $0 --status
Remove with:          sudo $0 --uninstall   (restores the previous agent)
EOF
