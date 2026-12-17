# REV5 — Upload from any network (WebRTC hole punching)

Upload images and videos from the website to a display that is on a different network, with no
VPN, port forwarding, tunnel or relay. Browser and Pi punch a direct UDP path through both routers
(ICE + STUN). Then the file travels encrypted (DTLS) straight from the browser to the Pi. The
website only passes the two short connection descriptions (SDP) between them. File bytes never go
through Vercel, Supabase or any other server.

```
 browser ──(1) offer──▶ website/Supabase ──(2) poll──▶ Pi n-signage-rtc
 browser ◀─(4) answer── website/Supabase ◀─(3) answer─ Pi
 browser ◀════════ (5) direct UDP, DTLS DataChannel "ns-upload-1" ════════▶ Pi ─▶ 127.0.0.1:5000/api/upload
```

Protocol: [WEBRTC-REV4-CONTRACT.md](WEBRTC-REV4-CONTRACT.md). Website side: [WEBRTC-WEBSITE-UPDATE.md](WEBRTC-WEBSITE-UPDATE.md).

## What runs on the Pi

| Piece | What it does |
|---|---|
| `/usr/local/bin/n-signage-rtc` (Go + Pion, static, ~11 MB) | Polls the website **only while the owner has the Upload page open**, answers offers, receives files, checks SHA-256, hands each file to the existing `127.0.0.1:5000/api/upload` (same path as a LAN upload, so conversion, previews and playlist work unchanged). Local health on `127.0.0.1:5081`. |
| `n-signage-rtc.service` | Runs as the `ns` user. Hardened unit: read-only system, writes only `data/rtc-tmp`, memory capped at 128 MB. |
| `cloud_agent.py` 2.1-ns4 | Reports `rtc: ready` in its 60 s heartbeat and wakes the RTC service when the website says an upload page is open. |

Nothing listens on a public port. The Pi only makes outgoing connections.

## Build the package (on the PC)

```
node scripts/build-rtc-package.mjs
```

This runs the Go tests (a real WebRTC upload between two peers), then writes
`N-Signage/rtc-service/dist/n-signage-rtc-rev5-1.0.0.tar.gz` (arm64, armv6 and amd64 binaries,
installer, unit, agent and SHA256SUMS).

## Install on a REV4 Pi

```
scp N-Signage/rtc-service/dist/n-signage-rtc-rev5-1.0.0.tar.gz ns@<pi-ip>:/tmp/
ssh ns@<pi-ip>
cd /tmp && tar -xzf n-signage-rtc-rev5-1.0.0.tar.gz && cd n-signage-rtc-rev5
sudo ./install-rtc-service.sh            # install / upgrade
sudo ./install-rtc-service.sh --status   # health, versions and recent log
sudo ./install-rtc-service.sh --uninstall  # remove and restore the previous cloud agent
```

The installer requires that the Pi is already registered (`data/device_identity.json` and
`data/cloud_secret` exist). It checks SHA256SUMS, picks the binary for the CPU, backs up the old
`cloud_agent.py` once (`cloud_agent.py.pre-rev5.bak`), and restarts both services. It ends with a
health check: `"state": "ready"` means it is good.

## Website prerequisites (Vercel production)

1. **Signaling tables:** migration `20261215000000_webrtc_signaling.sql`. This is already applied
   in production: `/api/devices` returns `p2p.enabled: true`, which the server only does when the
   tables exist.
2. **Image durations column:** migration `20261214000000_image_durations.sql`. This branch includes
   the version3.3 image-duration feature. Before deploying it, run this migration in the Supabase
   SQL editor. **Do not run `npm run db:setup` against production**, because it rotates the API
   password.
3. **Vercel env:**
   - `NSIGNAGE_P2P_ENABLED=true` (already on).
   - `NSIGNAGE_P2P_DEVICES`: add the Pi's device id, or set it to `*` for every display.
   - Recommended: `NSIGNAGE_P2P_STUN_URLS=stun:stun.cloudflare.com:3478,stun:global.stun.twilio.com:3478,stun:stun.l.google.com:19302`.
     On the office network, Google's STUN server timed out while Cloudflare and Twilio answered. A
     second working server makes discovering the public address more reliable.

## Field test (different networks)

1. Install on the Pi (above) and confirm `--status` shows `ready`.
2. On a phone, turn **Wi-Fi off** (mobile data), open the website, sign in, open **Upload**.
3. Wait for **"Ready: direct upload from any network"** on the display card (5–15 s: the Pi
   wakes on its next heartbeat or poll).
4. Upload one image, then one video. Each file should end with **"Checksum verified by the display"**
   and then appear on screen.
5. Repeat from a laptop on a different Wi-Fi (home or hotspot).

| Browser network | Pi network | Expected |
|---|---|---|
| Mobile data (Jio/Airtel/Vi) | Office/home broadband | Usually works |
| Different home Wi-Fi | Office broadband | Works |
| Same LAN | Same LAN | Uses the LAN path (unchanged) |
| Symmetric NAT on **both** sides (some CGNAT, corporate firewalls) | — | Fails with *"could not open a direct path"*. Expected: there is no relay by design. |
| UDP blocked by a firewall | — | Fails, same message |

If it fails, collect `sudo ./install-rtc-service.sh --status` from the Pi. The log shows candidate
types (host/srflx/prflx) and the failure reason, never addresses or keys.

## Tested here

- `go test ./...` (rtc-service): 14 tests. Includes a real Pion↔Pion upload (1 B, 64 KiB edge, 3 MB), wrong
  session, bad sequence, checksum mismatch, cancel, rejections (type, size, storage, busy, duplicate),
  media API failures, long video conversion keep-alive, loopback-only config.
- `tests/helpers/test_mpv_agent.py`: 60 tests including 5 for the REV5 agent changes.
- `npm test`: 136 pass (signaling, transport, schema guard, device status).
- `scripts/e2e-webrtc-local.mjs`: real headless Chrome → local website (PGlite) → Go service →
  the real REV4 `app.py`. Two files, 8.2 MB, byte-identical, no temp files left.
- **Not tested here:** two different real networks. That needs the Pi on one network and a phone
  on another (the field test above). The office router does not hairpin, so a public-address-only
  loopback test cannot run from one site. STUN showed the office NAT keeps the same port
  (endpoint-independent), which is the kind of NAT hole punching works through.
