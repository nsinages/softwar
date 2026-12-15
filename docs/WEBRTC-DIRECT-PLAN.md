# WebRTC direct transfer (browser ↔ Pi): feasibility report and implementation plan

> **Superseded (2026-12-15):** this document targets the removed port-8090 receiver and Cloudflare Tunnel (gone since REV3). The current design is [WEBRTC-REV4-CONTRACT.md](WEBRTC-REV4-CONTRACT.md).

**Status (2026-12-07):** plan only, on branch `feat/webrtc-direct`, created from `feat/cloud-thumbnails`.
Production is `main` (9c6f8da) and is not touched. **No code, schema, Pi or Vercel setting
has been changed yet.** §12 lists the approvals needed.

---

## 1. Summary

**Feasible as a pilot, with two hard gates measured in Phase 0 before the full build:**

1. **Throughput on the Pi 3B+.** WebRTC adds DTLS encryption on top of the existing
   AES-256-GCM chunk encryption. The Cortex-A53 in the 3B+ has no AES instructions. If the
   Pi can't sustain at least 3 MB/s (≈ 6 min for 1 GB), the pilot stops.
2. **Connection success rate without TURN.** A direct connection fails whenever both ends
   sit behind symmetric NAT, which includes many CGNATs. Nobody can predict the rate for
   your customers, so the pilot measures it. **Cloudflare stays as the automatic fallback
   and is never removed.**

Key design finding: the existing upload code already accepts a pluggable `fetchImpl`
(`shared/directUpload.js` `uploadChunks` / `probeReceiver`, `src/api/thumbApi.js`). The
existing receiver also accepts requests without an `Origin` header (`receiver.py:796`). So
WebRTC can be added as a **transport**:

- the browser sends the same HTTP-shaped requests over a DataChannel;
- a small bridge on the Pi replays them to `127.0.0.1:8090`.

**`receiver.py`, its tickets, its E2E crypto, the Cloud Agent, the player and the upload UI
logic stay unchanged.** If the direct path drops mid-transfer, the same transfer continues
through Cloudflare from `nextIndex`, because the receiver keeps one shared resume state.

## 2. Architecture

```
                      SIGNALING (small JSON only, no media)
 Browser ──HTTPS──► software.nsinages.in (Vercel) ◄──HTTPS long-poll── n-signage-p2p (Pi)
   offer SDP ─────►  rtc_sessions (Supabase)       ─────► offer
   answer SDP ◄────                                ◄───── answer SDP

                      CONNECTION DISCOVERY (public STUN; learns public ip:port, carries nothing else)
 Browser ──UDP──► stun.l.google.com:19302 / stun.cloudflare.com:3478 ◄──UDP── Pi

                      MEDIA (direct, UDP, DTLS-encrypted, with existing app-layer E2E inside)
 Browser ══ RTCDataChannel "ns-v1" ══════════════════════════════► n-signage-p2p ──HTTP──► 127.0.0.1:8090 receiver.py
                                                                   (bridge, Pi)            (unchanged)
                      FALLBACK (unchanged)
 Browser ──HTTPS──► p-<hex>.nsinages.in ──Cloudflare Tunnel──► 127.0.0.1:8090 receiver.py
```

### 2.1 Connection sequence ("vanilla ICE": all candidates in one offer and one answer)
1. The browser calls `GET /api/transfer?action=target` (existing). The response gains an
   additive `p2p` field: `{ available, iceServers }`. `available` is true only when the
   website flag is on and the Pi's bridge has polled in the last 60 s.
2. The browser creates an `RTCPeerConnection({ iceServers })` and a reliable, ordered
   DataChannel `ns-v1`. It creates the offer and waits for ICE gathering, up to 3 s.
3. `POST /api/transfer?action=rtc-offer { deviceId, sdp, purpose }`. The website checks:
   - the caller owns the device;
   - rate limits;
   - SDP ≤ 16 KiB, exactly one `m=application` section, no audio or video.

   It stores the offer in `rtc_sessions` (expires in 45 s) and returns the `sessionId`.
4. The bridge on the Pi long-polls `POST /api/pi/receiver?action=rtc-poll`, authenticated
   with the device secret. The call returns at once when an offer for **this device** is
   pending, otherwise after ≤ 20 s.
5. The bridge creates its peer, gathers candidates and calls `POST
   /api/pi/receiver?action=rtc-answer { sessionId, sdp }`.
6. The browser polls `GET /api/transfer?action=rtc-answer&sessionId=` every 750 ms for up
   to 10 s, then sets the remote description.
7. ICE connectivity checks run, then the DTLS handshake, then the channel opens. On open,
   the bridge sends `hello { service:'n-signage-p2p', version, receiverFingerprint }`. The
   browser checks the fingerprint against the pinned receiver key, as `probeReceiver` does today.
8. `POST /api/transfer?action=rtc-report { sessionId, ok, localType, remoteType, ms, reason }`
   records the result (host / srflx / prflx, failure reason). **This is how the pilot
   measures the success rate.**

**Fallback triggers:**
- `p2p.available` is false;
- no answer within 10 s;
- the channel isn't open within 12 s of the answer;
- the hello fingerprint doesn't match;
- the transport fails 2 reconnects in a row.

Each of these makes the browser use the tunnel URL, as today. The expected cost when the
direct path fails is ≤ ~25 s of extra wait before Cloudflare takes over. A per-device
browser memory (localStorage) skips the direct attempt for 1 hour after a failure, so a
customer with a symmetric NAT doesn't wait every time.

### 2.2 Why signaling fits Vercel, and its limits
- Vercel functions can't hold WebSockets, so the Pi side is a **long-poll**. The receiver DB
  connection uses the Supavisor *transaction* pooler (`api/_lib/db.js`), which doesn't
  support `LISTEN/NOTIFY`. The function therefore re-checks the DB every 1 s while it holds
  the poll.
- **Cost per Pi:** ~180 invocations/hour plus ~3,600 tiny indexed queries/hour. With Fluid
  compute, waiting time isn't billed as active CPU. This is fine for the pilot (1–3 Pis). For
  hundreds of Pis this needs a better wake-up channel. Supabase Realtime, already part of
  the Supabase plan, is the candidate. That decision belongs to a later production phase.
- **Function count:** the new actions go into the **existing** `api/transfer.js` and
  `api/pi/receiver.js`. There are 10 functions today, and Vercel Hobby allows at most 12.
  No new function files are added.
- Connection set-up latency: about 1–3 s (STUN gathering, plus the poll wake-up of ≤ 1 s,
  plus answer polling).

## 3. Browser security requirements

| Requirement | How it's met |
|---|---|
| Secure context | `RTCPeerConnection` needs HTTPS. `software.nsinages.in` is HTTPS |
| CSP | `connect-src` doesn't govern RTCPeerConnection or STUN. **`vercel.json` unchanged** (verified in Chrome, Firefox and Safari during Phase 2) |
| Peer authentication | The DTLS certificate fingerprint is in the SDP. The browser receives the Pi's answer only over Vercel TLS, and the Pi submitted it with its device secret. This is the same trust root as the pinned receiver key today. The hello fingerprint check adds a second, independent check |
| Media confidentiality | DTLS (transport), **plus the unchanged app-layer E2E**: the chunk key comes from ECDH with the pinned receiver key. Even a malicious peer couldn't decrypt or forge chunks |
| Authorisation | Every chunk still carries the Ed25519 ticket and `X-NS-EPK`. The receiver checks them exactly as today. The bridge adds no authority |
| Customer isolation | Signaling is owner-only (RLS + SQL ownership check). A session is bound to `(device, user)`. The Pi only ever sees offers for its own device id |
| IP exposure (new) | ICE shows the **owner's** browser and their Pi each other's public IP, and the Pi's LAN IP. Browsers hide their own LAN IPs behind mDNS names. Only the device owner can create sessions. The bridge logs candidate *types*, never browser IPs |
| Abuse | Rate limits (offers per user/device), at most 2 open sessions per device, a 60 s idle timeout on the Pi |
| No TURN | `iceServers` lists STUN only. `iceTransportPolicy: 'all'` |
| Message size | Chrome caps DataChannel messages at 256 KiB. Frames are **64 KiB**, safe in every browser |
| Background tabs | Mobile browsers may suspend a background tab. Same as today: the upload resumes from `nextIndex` |

## 4. Raspberry Pi changes

**Unchanged:** `receiver.py`, `n-signage-upload.service`, `n-signage-tunnel.service` (still
the fallback), the Cloud Agent V2.1, the player, discovery, Wi-Fi config and LAN upload.

**New, all optional, added side by side:**

| File | Purpose |
|---|---|
| `N-Signage/p2p-bridge/` (new Go module, using **Pion WebRTC**) | the `n-signage-p2p` binary: long-polls signaling, answers offers, bridges DataChannel requests to `127.0.0.1:8090` |
| `N-Signage/p2p-bridge/n-signage-p2p.service` | `DynamicUser=yes`, reads the device id and secret through systemd `LoadCredential=` (no access to `/home/ns`), `MemoryHigh=64M`, `MemoryMax=128M`, `Nice=10`, same hardening as the tunnel unit |
| `N-Signage/upload-receiver/install-upload-receiver.sh` | **new optional flag** `--p2p` (installs or removes only the bridge). `--status` gains P2P lines. Default behaviour unchanged |

**Bridge rules** (it's an untrusted-input parser, so it is strict):
- methods `GET`/`PUT` only;
- paths must match the receiver's regexes (`/v1/health`, `/v1/transfers/<id>`,
  `/v1/transfers/<id>/chunks/<n>`, `/v1/thumb/<name>`);
- it forwards only the headers `Authorization`, `X-NS-EPK` and `Content-Type`, and **never
  an `Origin`**;
- body ≤ 8 MiB + 64 KiB;
- one request in flight per channel;
- it returns the receiver's status, JSON body and `X-NS-Type` unchanged.

**Why Go/Pion and not Python aiortc:**

| | Pion (Go) | aiortc (Python) |
|---|---|---|
| DataChannel stack | native Go SCTP | pure-Python SCTP, known to be slow |
| Install on the Pi | one static binary for armv7 or arm64 | pulls in PyAV/FFmpeg even for data-only use. No armv7 wheels, so it needs compiling on a 3B+ |
| Memory | ~20–40 MB | heavier |
| Fit with the stack | new language (like `cloudflared`, which is also Go) | matches the existing Python |

Phase 0 benchmarks Pion. aiortc is measured only if you'd rather not add Go.

**Needs installing (free):** Go 1.22+ on the dev PC, to build. `go` isn't currently
installed. Nothing extra on the Pi beyond the binary.

## 5. Transfer protocol over the DataChannel

The DataChannel is reliable and ordered (SCTP retransmits), so the app layer doesn't need
its own retransmission. It needs framing, request/response matching and flow control:

```
frame = 1-byte type | 4-byte reqId | payload
  0x01 REQ_HEAD  JSON {method, path, headers, bodyLength}
  0x02 REQ_BODY  ≤ 64 KiB slice of the (already encrypted) chunk
  0x03 RES_HEAD  JSON {status, headers}
  0x04 RES_BODY  ≤ 64 KiB (thumbnails; JSON bodies are small)
  0x05 HELLO / 0x06 PING / 0x07 PONG / 0x08 ERROR {reason}
```

| Concern | Mechanism |
|---|---|
| Chunking | The existing 4 MiB encrypted chunks, unchanged, split into 64 KiB frames |
| Acknowledgement | The receiver's existing response to each `PUT` (`{nextIndex, receivedBytes}`) is the ack. The browser sends the next chunk only after it. A `409` makes it resync to the Pi's `nextIndex` (existing logic) |
| Flow control | The browser waits on `bufferedAmountLowThreshold` (1 MiB) before queueing more frames, so a 1 GB file never builds up in memory |
| Liveness | PING every 5 s. 3 missed PONGs → the channel counts as dead |
| Error handling | Bridge or receiver errors come back as normal HTTP statuses and reasons, so the existing `RECEIVER_REASON_TEXT` messages apply unchanged |
| Reconnection | A dead channel makes `fetchImpl` reject like a network error. `uploadChunks` retries (existing back-off). The transport builds a **new** session (new signaling) on the next call. After 2 failed rebuilds, it switches to the Cloudflare URL for the rest of the transfer, which resumes from `nextIndex` |
| Integrity | Unchanged: per-chunk AES-GCM tag, then size + SHA-256 of the whole file, then the Pi's authenticated result to the website |

## 6. Database changes (draft, **not applied; needs approval**)

These are additive only: **two new tables, and no change to any existing table, row,
identity or credential.** Proposed file:
`supabase/migrations/20261208000000_webrtc_signaling.sql`.

```sql
-- Bridge presence (one row per Pi that runs n-signage-p2p)
create table if not exists nsignage.device_p2p (
  device_id     text primary key references nsignage.devices(id) on delete cascade,
  version       text check (char_length(version) <= 20),
  last_poll_at  timestamptz not null default now()
);

-- One row per connection attempt (signaling + pilot telemetry; purged after 7 days)
create table if not exists nsignage.rtc_sessions (
  id            uuid primary key default gen_random_uuid(),
  device_id     text not null references nsignage.devices(id) on delete cascade,
  user_id       uuid not null,                                   -- owner at creation time
  purpose       text not null check (purpose in ('upload','thumbs','probe')),
  state         text not null default 'offered'
                check (state in ('offered','delivered','answered','connected','failed','expired')),
  offer_sdp     text not null check (octet_length(offer_sdp)  <= 16384),
  answer_sdp    text          check (octet_length(answer_sdp) <= 16384),
  local_type    text, remote_type text, connect_ms int, fail_reason text check (char_length(fail_reason) <= 64),
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null default now() + interval '45 seconds'
);
create index if not exists rtc_sessions_pending_idx on nsignage.rtc_sessions (device_id) where state = 'offered';
-- grants + revokes from anon/authenticated + RLS exactly as device_receivers:
--   system_all;  device: select/update own rows (device_id = ctx_device());
--   user: insert/select/update own rows (user_id = ctx_user() AND owns device_id)
```

The user-id type/FK follows `nsignage.users`; it'll be checked against the init migration
when written. `api/cron/cleanup.js` also deletes `rtc_sessions` older than 7 days.

**DB used by the pilot (decision needed, §12):** the local `.env`, Vercel Preview and
production currently share **one** Supabase database. Applying even an additive migration
to it is a production schema change.

## 7. Website code changes (dev branch only)

| File | Change |
|---|---|
| `api/transfer.js` | new actions `rtc-offer`, `rtc-answer` (GET), `rtc-report`. `target` gains an additive `p2p` field. Behind env flag `NSIGNAGE_P2P=on` (default off → responses identical to today) |
| `api/pi/receiver.js` | new actions `rtc-poll` (long-poll, also updates `device_p2p`) and `rtc-answer`. Same device-secret auth and rate limiting |
| `api/_lib/rtc.js` (new lib, not a function) | SDP validation, session state machine, ownership checks, ICE server list |
| `api/cron/cleanup.js` | purge old `rtc_sessions` |
| `shared/rtcTransport.js` (new) | `createP2PFetch({ deviceId, target })` → a fetch-compatible function. It connects, frames requests, handles reconnects and falls back to `globalThis.fetch(tunnelUrl)` |
| `shared/rtcFrames.js` (new) | the frame codec, shared with the tests |
| `src/api/transferApi.js` | `readyTarget` / `sendFileDirect` / `retryTransferWithFile` pass the P2P fetch as `fetchImpl` when `target.p2p.available`. `checkUploadReadiness` reports the path |
| `src/api/thumbApi.js` | reuse an open P2P session for thumbnails (optional, Phase 4) |
| `src/pages/Upload.jsx`, `src/pages/Devices.jsx` | a small label "Direct connection" / "Via Cloudflare". No other UI change |
| `shared/directUpload.js` | **no change** (it already takes `fetchImpl`) |
| `vercel.json` | **no change** |

## 8. Risks and how the pilot measures them

| Risk | Expectation | Measured in |
|---|---|---|
| Pi 3B+ CPU (Go AES-GCM software fallback for DTLS + receiver AES-GCM + SHA-256) | unknown; the main risk | Phase 0: Pion loopback and LAN benchmark on the Pi |
| Symmetric NAT on both sides → no direct path | some fraction of networks; unknowable in advance | `rtc_sessions` telemetry over the field matrix (§10) |
| Public STUN availability (no SLA) | two independent providers configured | fallback still works if STUN is down |
| Mobile carriers (e.g. IPv6-heavy) | ICE tries IPv6 host candidates too, which may *help* | field tests |
| UDP blocked on office/guest Wi-Fi | direct path fails, Cloudflare fallback is used | field tests |
| Pi Wi-Fi throughput (2.4 GHz on 3B+) | often the real ceiling, the same for Cloudflare | compare with the tunnel path on the same network |
| Upload uses more Vercel invocations | long-poll, see §2.2 | Vercel usage page during the pilot |

## 9. Implementation phases, each with a stop/go gate

| Phase | Work | Gate to continue |
|---|---|---|
| **0. Spike** (no website change, no DB) | Build the minimal Pion bridge. Measure on the Pi: (a) DataChannel throughput with 64 KiB frames from a Chrome page on the same LAN, using manual copy-paste signaling on a local test page; (b) CPU/memory during the transfer; (c) the same through a mobile hotspot | ≥ 3 MB/s sustained on LAN, Pi memory < 128 MB, MPV keeps playing smoothly |
| 1. Signaling | Migration (after approval), the `api/` actions, RLS tests in `tests/` | all existing tests green; new ownership/isolation tests green |
| 2. Browser transport | `rtcFrames.js`, `rtcTransport.js`, the `fetchImpl` wiring, fallback logic, unit tests with a fake DataChannel | existing `direct-upload` tests unchanged and green |
| 3. Pi bridge, full version | allowlist, framing, PING, systemd unit, `--p2p` installer flag, Go tests against the real `receiver.py` (`tests/helpers/test_receiver.py`) | bridge tests green; `--status` OK on the dev Pi |
| 4. Field pilot | test matrix §10 on the dev Pi | §10 pass criteria |
| 5. Production proposal | written report with measured success rate and throughput. Merge only on your approval, flag off by default | your decision |

## 10. Test plan (dev Pi)

**Functional:** image upload; 500 MB and 1 GB video upload; thumbnails; readiness label;
cancel; ticket renewal during a long upload (>15 min).

**Resilience:**
- Pi Wi-Fi cut mid-upload: the direct path rebuilds or falls back, and resumes at `nextIndex`;
- browser network switch (Wi-Fi → hotspot);
- `systemctl restart n-signage-p2p` mid-upload;
- Pi reboot mid-upload;
- STUN servers blocked (hosts file): Cloudflare fallback;
- bridge stopped: Cloudflare fallback in ≤ 25 s.

**Isolation/security:**
- account B can't create an offer for account A's Pi (403);
- the Pi can't read another device's sessions (RLS test);
- a replayed or forged answer is refused;
- a hello with the wrong fingerprint leads to fallback, and no data is sent;
- the bridge refuses non-allowlisted paths, methods and oversize bodies;
- no media bytes reach Vercel, checked with the existing end-to-end "no binary column" check
  and by reviewing request sizes in Vercel logs.

**Network matrix** (browser network × Pi network). Each cell records direct ✓/✗,
candidate types, MB/s and Pi CPU %:

| Browser ↓ / Pi → | Home broadband A | Office Wi-Fi | Mobile hotspot (Jio) | Mobile hotspot (Airtel/Vi) |
|---|---|---|---|---|
| Same LAN as Pi | | | | |
| Home broadband B | | | | |
| Jio 4G/5G (phone) | | | | |
| Airtel/Vi 4G/5G (phone) | | | | |
| Office / guest Wi-Fi | | | | |

**Pass criteria for the pilot:**
- 100% of uploads complete, either directly or through the fallback;
- 0 corrupted files;
- direct throughput at least equal to the Cloudflare path on the same networks;
- Pi playback unaffected;
- the measured direct success rate is reported honestly, with no target promised in advance.

## 11. Rollback

- **Website:** the feature is behind `NSIGNAGE_P2P` (default off). Production `main` is
  unaffected until a merge you approve. Vercel Instant Rollback still applies.
- **DB:** two new tables. `drop table nsignage.rtc_sessions, nsignage.device_p2p;` removes
  them with no effect on existing data.
- **Pi:** `sudo systemctl disable --now n-signage-p2p`, or `install-upload-receiver.sh --p2p
  --uninstall`. The receiver and tunnel are untouched.
- **Dev Pi today:** cloudflared is stopped there, so restore the fallback with
  `sudo systemctl start n-signage-tunnel` before Phase 4. The fallback must be live for the
  tests to mean anything.

## 12. Approvals needed before coding beyond Phase 0

1. **Phase 0 spike** (Pi + dev PC only, no website/DB change): install Go on the dev PC and
   copy a test binary to the dev Pi.
2. **Database for the pilot:** (a) a separate free Supabase project for development
   (recommended; production DB untouched), or (b) apply the additive migration in §6 to the
   shared production DB.
3. **Vercel:** test via local `npm run dev:cloud` only, or also via a Vercel **Preview**
   deployment of this branch. A Preview needs `NSIGNAGE_TICKET_KEY` etc. in the Preview
   environment, and copying production secrets there needs your approval.
4. Info needed from the dev Pi: `uname -m` and `cat /etc/os-release`, to pick armv7 or arm64.
