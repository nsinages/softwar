# Replacing Cloudflare Tunnel with per-Pi WireGuard: feasibility report

**Status (2026-12-07):** analysis only. No code, schema, credential or Pi was changed.
**Verdict:** the requested architecture can't work. Every Pi runs its own WireGuard server,
there is no central server or relay, the website stays on Vercel and customers use their own
Wi-Fi. Under those conditions, browser uploads can't be delivered reliably. Cloudflare Tunnel
must stay in production. §4 explains why, and §5 lists what is possible.

---

## 1. Existing architecture

N-Signage has two separate network paths. Only the second one uses Cloudflare.

```
CONTROL PLANE (no Cloudflare; Pi → Vercel, outbound HTTPS only)
  Cloud Agent V2.1   ── POST /api/pi/sync every 5 s (device secret) ──►  software.nsinages.in (Vercel, sin1)
  Upload receiver    ── POST /api/pi/receiver heartbeat/check/result ─►  software.nsinages.in
  Browser            ── login, devices, tickets, metadata ───────────►  software.nsinages.in ── Supabase

DATA PLANE (Cloudflare; Browser → Pi)
  Browser ──HTTPS──► p-<16 hex>.nsinages.in ──Cloudflare edge──► cloudflared on the Pi
                                                               (outbound TCP 443 / http2) ──► 127.0.0.1:8090 receiver.py
     uses: GET /v1/health (readiness probe), PUT /v1/transfers/<id>/chunks/<i> (E2E-encrypted 4 MiB chunks),
           GET /v1/transfers/<id>, GET /v1/thumb/<name> (E2E-encrypted thumbnails)

LAN PATH (no Cloudflare)
  LAN dashboard ── multipart /api/upload ──► Pi :5000 (Flask)
```

- **Discovery:** Pis are never contacted by the website. They check in to `/api/pi/sync`, and
  the website matches devices by public IP and Pi name (`api/find.js`, `api/_lib/cloud.js`).
  On a LAN, `discovery_responder.py` is used.
- **Device authentication:** the per-device secret in `data/cloud_secret`, of which the website
  stores only the SHA-256. The receiver uses the same secret for its heartbeat.
- **Upload authentication:** Ed25519 tickets signed by Vercel, valid for 15 minutes and bound
  to the device, the transfer and the browser key. Media is E2E-encrypted with P-256 ECDH and
  AES-256-GCM, so the tunnel only carries ciphertext. See `docs/DIRECT-UPLOAD.md` §2.
- **Why a tunnel is needed:** the Pi sits behind the customer's NAT. `cloudflared` dials
  **out** to Cloudflare, and Cloudflare passes browser requests back down that connection.
  This is the only reason uploads work through CGNAT and closed home routers today.

## 2. Cloudflare dependency inventory

| Area | File | Dependency |
|---|---|---|
| Pi service | `N-Signage/upload-receiver/n-signage-tunnel.service` | runs `cloudflared` with `TUNNEL_TOKEN` |
| Pi installer | `N-Signage/upload-receiver/install-upload-receiver.sh` | `--hostname p-….nsinages.in`, token on stdin, installs the Cloudflare apt repo, `--status` checks "Registered tunnel connection" |
| Pi receiver | `N-Signage/upload-receiver/receiver.py` | `NSIGNAGE_UPLOAD_HOSTNAME`, reported in the heartbeat. Binds to 127.0.0.1 only (it trusts the tunnel as its only way in) |
| Staff | `scripts/provision-tunnel.mjs` | Cloudflare API: creates the tunnel, ingress and proxied CNAME, and gets the token |
| Website API | `api/_lib/transfers.js` | `validReceiverHostname` (first-level `*.nsinages.in`), `tunnel-not-configured` status, `CHUNK_BYTES` sized for Cloudflare's 100 MB request limit |
| Website API | `api/transfer.js` (L58, L143) | `uploadUrl` / thumbnail `url` = `https://${hostname}` |
| Website API | `api/pi/receiver.js` | accepts `hostname` in the heartbeat |
| DB | `supabase/migrations/20261108000000_direct_upload.sql` | `device_receivers.hostname` (CHECK requires a dotted DNS name, unique index) |
| Browser | `shared/directUpload.js` | `probeReceiver` and the `tunnel-down`, `tunnel-unreachable` and `wrong-receiver` messages |
| Browser | `src/api/transferApi.js`, `src/api/thumbApi.js` | HTTPS to the receiver URL |
| Browser | `src/pages/Upload.jsx`, `src/pages/Devices.jsx` | readiness check and Test button |
| Crypto | `shared/thumbCrypto.js`, `shared/e2eCrypto.js` | comments only. The design is transport-independent |
| Headers | `vercel.json` | CSP `connect-src https://*.nsinages.in` |
| DNS | Cloudflare zone `nsinages.in` | needed for `p-*` names; the Vercel records are DNS-only |
| Tests | `tests/direct-upload.test.mjs`, `tests/receiver-probe.test.mjs`, `tests/upload-receiver.test.mjs`, `tests/api.test.mjs` | tunnel statuses and hostnames |

The Cloud Agent, device identity, pairing, sync, LAN upload, scheduling and playback **don't
depend on Cloudflare**. Removing the tunnel affects only cloud (remote) uploads, the remote
readiness probe and remote thumbnails.

## 3. The requested architecture

```
Browser (customer laptop/phone, any network) ──?──► Pi A: wg0 10.200.0.1, UDP 51820, behind customer A's router
Vercel functions                             ──?──► Pi B: wg0 10.200.0.1, UDP 51820, behind customer B's router
```

Each Pi has its own key pair and its own `wg0`. Nothing sits in the middle. To replace
Cloudflare, the `?` arrows must work for a browser on any network, reaching a Pi on any
customer Wi-Fi.

## 4. Feasibility: why it can't work as specified

**Summary:** WireGuard is an *encryption* protocol between two peers that can already reach
each other over UDP. It doesn't provide *reachability*, NAT traversal or a way for browsers
to connect. Cloudflare Tunnel provides exactly the part WireGuard lacks.

### 4.1 Browsers can't use WireGuard (hard blocker)
A web page can only use HTTP(S), WebSocket, WebTransport and WebRTC. It can't open raw UDP
sockets, so it can't run the WireGuard protocol. Chrome's Direct Sockets API exists only for
installed Isolated Web Apps, not for websites. The upload page therefore **can't** be a
WireGuard peer.

Making customers install the WireGuard app adds more problems. The app would need a separate
peer config for each Pi, and the Pi would need each customer device's public key. The page
at `https://software.nsinages.in` also can't call `http://10.200.0.1:8090`, because browsers
block mixed content and apply Private Network Access rules. A publicly trusted TLS certificate
for a name pointing to `10.200.0.x` would be needed. And 4.2 still applies.

### 4.2 The Pi isn't reachable from the internet (hard blocker on most customer networks)
A WireGuard "server" only *listens* on UDP 51820. To receive a first packet from outside, all
of the following must hold:

| Condition | Typical customer Wi-Fi |
|---|---|
| The router has a public IPv4 (not CGNAT) | Often **no**. Mobile hotspots and many Indian FTTH/broadband plans use CGNAT (WAN IP in 100.64.0.0/10 or another private range) |
| Someone set up port forwarding UDP 51820 → Pi on the router | **No.** It needs the router admin password and per-customer support. UPnP/NAT-PMP auto-mapping is often disabled and never works through CGNAT |
| The ISP doesn't filter inbound UDP | Varies |
| Several Pis on the same network each use a separate external port | Needs a manual config for each Pi |
| Or: the Pi has a global IPv6 address, the router firewall allows inbound IPv6, **and** the uploader's network also has IPv6 | Uncommon to have all three together. Most home routers block inbound IPv6 by default |

With CGNAT, no setting the customer can change makes the Pi reachable. A NAT device the
customer doesn't control drops every unsolicited packet.

### 4.3 Hole punching needs a rendezvous and still fails without a relay
Two NATed peers can sometimes connect directly by sending packets to each other at the same
time. This is how Tailscale works. Both sides first need to learn their public `ip:port` from
a STUN server and exchange it. Vercel and Supabase could pass these messages along. But hole
punching **fails** when either side is behind a symmetric NAT, which includes many CGNATs and
mobile carriers. Tailscale handles those cases with DERP relays, and WebRTC uses TURN relays.
**Without a relay, some customers can never connect.** This is a property of NAT, not a
missing feature, and there is no workaround.

### 4.4 Vercel can't be the WireGuard peer (hard blocker)
Vercel functions run for a short time, in a sandbox, without `CAP_NET_ADMIN`, so they can't
create a `wg0` interface. A userspace WireGuard plus TCP stack inside a function is possible
in theory. It would still need an inbound-reachable Pi (4.2), and it would push media through
Vercel. That conflicts with the 4.5 MB request body limit, the function duration limits, the
bandwidth cost and the design rule that the website never carries media. A 500 MB–1 GB video
can't go through it.

### 4.5 Consequences for the deliverables
| Requirement | With per-Pi WireGuard, no relay |
|---|---|
| Browser upload from any network to any customer Pi | ✗ blocked by 4.1 and 4.2 |
| Works behind CGNAT / mobile hotspot | ✗ (4.2, 4.3) |
| 500 MB–1 GB uploads | ✗ there is no path for them to take |
| Website on Vercel | ✓ but Vercel can't reach the Pi (4.4) |
| No VPS / relay / paid mesh | ✓ only by giving up the first three rows |
| Unique keys and isolation per Pi | ✓ (but isolation was never the problem) |

**Of these three: "no extra infrastructure", "works on any customer network" and "browser
uploads", any design can deliver at most two.** Cloudflare Tunnel delivers all three only
because Cloudflare *is* the extra infrastructure, provided for free.

## 5. What is possible (options, ranked)

| # | Option | Works through CGNAT? | Extra infrastructure | Effort | Verdict |
|---|---|---|---|---|---|
| A | **Keep Cloudflare Tunnel** (current) | yes | Cloudflare Free ($0) | none | **Recommended** for production |
| B | **WebRTC DataChannel, browser ↔ Pi, Vercel as signaling, public STUN, no TURN**, with Cloudflare as fallback | most networks; fails when either side has a symmetric NAT | free public STUN (no media passes through it) | high | Only no-relay design that works in a browser. Worth a pilot only if there is a reason to reduce Cloudflare traffic |
| C | Direct HTTPS over IPv6 (AAAA `p-…` → Pi, Let's Encrypt DNS-01, receiver listens on `[::]`) | only if both sides have IPv6 and the router allows inbound | none | medium | Too unreliable as the main path. Opportunistic at best |
| D | Per-Pi WireGuard + customer port forwarding + WireGuard app on the uploader's device | only with a public IPv4 and a manual router config | none | high, plus support cost per customer | Fails the "any customer Wi-Fi" requirement. Possible for a few hand-configured sites |
| E | One small VPS as WireGuard hub or self-hosted tunnel (~$5/month) | yes | **VPS (excluded by the brief)** | medium | The fallback already noted in `DIRECT-UPLOAD.md` §4 if Cloudflare can't be used |

The existing E2E design (tickets, ECDH, AES-GCM chunks, receiver checks) doesn't depend on
the transport. Options B, C and E can reuse it unchanged. Only the URL and transport layer
would change.

### What the dev Pi's `wg0` is useful for
It works correctly. Its private key stays on the Pi, and nobody needs it. It's safe: WireGuard
doesn't answer unauthenticated packets, so port scans can't see it. But it can only be
reached from a peer that can send UDP to it. Uses that fit your constraints:
- **Staff maintenance on sites where you control the router** (static IP plus port forward).
- **Connecting an office laptop to a Pi on the same LAN.**
It isn't a replacement for remote uploads.

## 6. Code changes if you choose an option

**No code changes are proposed for the exact architecture,** because it can't work.

For **option B** (only if approved), the changes would be added on a new branch, with
Cloudflare kept as fallback:

| Side | File | Change |
|---|---|---|
| Website | new `api/_lib/rtcSignal.js`, `api/transfer.js` | add `action=rtc-offer` / `rtc-answer` (owner-only, short-lived, bound to the transfer). Store SDP/ICE in a new table → **schema change, needs approval** |
| Website | `api/pi/receiver.js` | heartbeat response returns pending offers. A tight poll (~1 s) while an offer is pending |
| Browser | new `shared/rtcTransport.js`; `shared/directUpload.js` | `RTCPeerConnection` + DataChannel that sends the same encrypted chunk frames. `probeReceiver` gains a `p2p-failed → fallback` path |
| Browser | `vercel.json` | CSP unchanged (WebRTC isn't governed by `connect-src`) |
| Pi | `receiver.py` (or a sidecar `rtc_bridge.py`) | `aiortc` peer that feeds chunks into the existing chunk handler. New dependency on the Pi 3B+. Throughput must be measured, because aiortc's pure-Python SCTP is the likely bottleneck for 1 GB files |
| Pi | `install-upload-receiver.sh` | optional `--p2p`, keeps the tunnel unit |
| Tests | `tests/direct-upload.test.mjs`, new `tests/rtc-transport.test.mjs` | signaling auth, fallback, frame integrity |

Nothing changes for the Cloud Agent, pairing, sync, scheduling, Wi-Fi config or LAN upload.

## 7. Security analysis

| Topic | Cloudflare Tunnel (now) | Per-Pi WireGuard (requested) | WebRTC P2P (option B) |
|---|---|---|---|
| Inbound ports on the Pi | none (outbound only) | UDP 51820 exposed via a port forward | none permanently. Short-lived UDP pinholes per session |
| Who sees media | ciphertext only (app-layer E2E) | ciphertext | ciphertext (DTLS + app-layer E2E) |
| Who sees metadata | Cloudflare: sizes, timing, client IP | the ISP | the STUN server sees IPs only. The peers see each other's IPs |
| Customer IP exposure | hidden from the Pi's network | the uploader learns the Pi's public IP | **each side learns the other's public IP** (new privacy consideration) |
| Key management | tunnel token per Pi | Pi key per Pi plus one key per customer device, distributed to every Pi (new burden) | none beyond the existing receiver key and tickets |
| Isolation between customers | tickets + device audience | WireGuard AllowedIPs + tickets | tickets + device audience + signaling owner checks |

In all three designs, isolation comes from the existing tickets and ownership checks, not
from the transport.

## 8. Test plan

### 8.1 Reachability check you can run now (dev Pi, no code)
This shows whether *your own* network could even reach a WireGuard listener:
1. On the Pi: `curl -4 -s https://ifconfig.me` → public IPv4.
2. On the router admin page, read the **WAN IP**. If it's in 100.64.0.0/10, 10/8, 172.16/12 or
   192.168/16, or differs from step 1, the network is **behind CGNAT** → inbound IPv4 is impossible.
3. `ip -6 addr show scope global` → does the Pi have a global IPv6 address?
4. If there's no CGNAT, forward UDP 51820 to the Pi. Install the WireGuard app on a phone,
   using the **phone's own** key pair. On the Pi, add the phone's *public* key as a `[Peer]`
   with `AllowedIPs = 10.200.0.2/32`. In the phone's config, set Endpoint = public IP:51820.
   On mobile data, connect and check `sudo wg show` on the Pi for "latest handshake".
5. Repeat step 2 on 2–3 real customer networks and one mobile hotspot. The share of networks
   behind CGNAT will show how far option D could reach.

### 8.2 Tests for any replacement transport (needed before production)
1. Readiness: the browser probe reports ready / not ready correctly for one Pi.
2. Remote connectivity from: a different home broadband, a mobile hotspot, and an office network.
3. Image upload ends in "Upload completed successfully" and the image plays.
4. Video uploads of 500 MB and 1 GB. Measure throughput and Pi memory/CPU (`systemctl status`, `top`).
5. Wi-Fi cut mid-upload → resume from `nextIndex`.
6. Pi reboot mid-upload → resume. Service auto-start.
7. Isolation: account B can't get a ticket for, probe, or upload to account A's Pi. A ticket
   replayed against another Pi is refused.
8. Thumbnails load remotely.
9. Fallback: force the new path to fail and confirm Cloudflare still delivers.
10. 24-hour stability.

## 9. Production migration plan (only for an option that passes §8)
1. Website: add the new transport behind a per-device flag (default off). Keep `hostname`/tunnel logic.
2. DB: additive migration only, after approval.
3. Pilot one Pi with the flag on and the tunnel still running. Run all of §8.2.
4. Expand to ~10% of Pis and watch the fallback rate. If the fallback rate stays high, stop.
5. Only when the fallback is almost never used: make the new path the default. Keep `cloudflared`
   installed but idle for a full release cycle. Cloudflare code is removed last.

## 10. Rollback plan
- **Dev Pi (now):** `sudo systemctl start n-signage-tunnel` (cloudflared is stopped, not
  uninstalled). Check with `sudo ./install-upload-receiver.sh --status`. To disable WireGuard:
  `sudo systemctl disable --now wg-quick@wg0`. The key files can stay.
- **Website:** Vercel Instant Rollback. The per-device flag defaults to off. Migrations are additive.
- **Pi:** the new transport is a separate unit or flag. Disable it and the tunnel path works
  unchanged. `install-upload-receiver.sh --uninstall` remains the full rollback for the receiver.
