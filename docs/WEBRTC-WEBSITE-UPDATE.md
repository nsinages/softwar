# Website update: remote uploads over WebRTC (UDP hole punching)

**Date:** 2026-12-15. **Scope:** website source only; nothing under `N-Signage/` was changed.
**State:** implemented and tested against a local protocol simulator. **Not deployed. Migration
not applied. Feature flag off.** The Pi side (REV5 service) must be built from
[WEBRTC-REV4-CONTRACT.md](WEBRTC-REV4-CONTRACT.md) before the feature can be used.

## 1. The architecture before this update (audit findings)

- **Production upload path (HTTPS site, cloud mode).** `src/pages/Upload.jsx` → `runRelay()` runs
  three steps in order:
  1. **LAN bridge** (`src/api/lanBridge.js`): a popup opens `http://<pi-ip>:5000/lan-upload` and
     passes the file with `postMessage`. Each message is checked against the Pi's origin and the
     device id the Pi reports. This is the working same-Wi-Fi transport on REV4.
  2. `findLanRoute` / `uploadLan` (`src/api/lanUpload.js`): **development only**
     (`VITE_LAN_DIRECT_UPLOAD`, http pages).
  3. `sendFileDirect` (`src/api/transferApi.js` + `shared/directUpload.js` + `shared/e2eCrypto.js`):
     encrypted chunks to the port-8090 receiver through a Cloudflare Tunnel. **REV3 and later
     removed that receiver and the tunnel.** So on REV4 a customer on another network had no
     working remote path: `checkUploadReadiness` reports "receiver not installed".
- **Pi ↔ website.** `cloud_agent` → `POST /api/pi/sync` every 60 s (owned, idle) or 15 s
  (unclaimed), authenticated with the device secret (SHA-256 stored).
- **Database.** Private schema `nsignage`, role `nsignage_api`, RLS on every table, with
  contexts `user` / `device` / `system`.
- **Vercel functions.** 10 in use; the Hobby limit is 12.
- **Reused here:** device id + secret, ownership checks (`requireOwnedDevice`, RLS), rate limits
  (`rateLimit`), the sync channel, the streaming checksum (`fileChecksum`), media-type rules
  (`shared/mediaTypes.js`), the upload UI states, and the 6-byte frame header from
  `experiments/webrtc-phase0`.
- **Not reused**, because they don't match REV4: tickets, receiver keys, the E2E chunk crypto and
  resume (all tied to the removed receiver). The WebRTC DataChannel is DTLS-encrypted end to end
  between the browser and the Pi. Integrity is a whole-file SHA-256 checked by the Pi before
  saving, then confirmed back to the browser.

## 2. What changed

**Upload flow** (`Upload.jsx`, per display, per file):

1. If the display is on a private IP and the site is HTTPS, try the **existing LAN bridge**
   exactly as before.
2. If the bridge never answered (nothing was sent) **and** the display is P2P-ready, upload
   **over WebRTC** (`src/api/p2pUpload.js`). The same display skips the 15 s bridge wait for the
   rest of that deployment.
3. Once bytes have been sent on one transport, a failure is shown and **never** retried on
   another.
4. With the flag on but the display not ready (REV4, offline), the customer sees: "This display
   does not support remote uploads yet. Please update the display software or connect to the same
   Wi-Fi network."
5. With the flag **off**, every step behaves exactly as before.

**Connection** (`src/api/p2pUploader.js`):

1. `RTCPeerConnection` with STUN only, then a reliable ordered DataChannel.
2. Gather all candidates (≤ 5 s), then `rtc-offer`.
3. Wait for the Pi's answer: `rtc-session`, held ≤ 8 s per request, until the answer deadline.
4. ICE / hole punching / DTLS (≤ 20 s), then HELLO with the session proof.
5. Send files with backpressure.
6. Success only on the Pi's acknowledgement with a matching SHA-256 and size.
7. Connections are opened on demand, reused for the next files to the same display, and closed at
   the end of the deployment, after 45 s idle, or when the page is left. At most 3 per tab.

**Signaling** (no new Vercel function, no separate server, no WebSocket):

- browser actions in `api/transfer.js`: `rtc-arm`, `rtc-offer`, `rtc-session`, `rtc-report`,
  `rtc-cancel`;
- Pi actions in `api/pi/sync.js`: capability report and offers piggybacked on the normal sync,
  plus `?action=rtc-poll|rtc-answer|rtc-report`.

**Arming.** Opening the Upload page arms the ready displays for 5 minutes. Only armed Pis
long-poll, so idle Pis cost nothing extra.

**UI.** Same pages, layout and styles. The only visible additions are the device line texts
"Ready: direct upload on the same Wi-Fi or from any network" and "Ready: direct upload from any
network", shown only for P2P-ready displays, plus the new error messages. Progress, speed, ETA,
cancel, retry and "Checksum verified by the display" reuse the existing components.

### 2.1 Modified files

| File | Change |
|---|---|
| `api/transfer.js` | `rtc-*` browser actions |
| `api/pi/sync.js` | `rtc` report/response (REV5 only, flag on only); `rtc-poll`, `rtc-answer`, `rtc-report` |
| `api/devices.js` | additive `p2p` fields in the device list |
| `api/cron/cleanup.js` | expires and purges signaling rows (tolerates a missing table) |
| `src/api/cloudApi.js` | keeps `p2p` per device and the STUN config |
| `src/pages/Upload.jsx` | transport selection described above |
| `.env.example` | new variables (commented, no values) |

### 2.2 New files

| File | Purpose |
|---|---|
| `supabase/migrations/20261215000000_webrtc_signaling.sql` | `device_rtc`, `rtc_sessions` (additive) |
| `api/_lib/rtc.js` | flag/config, SDP validation, readiness, session state machine |
| `shared/rtcFrames.js` | protocol constants, binary framing, HELLO verification |
| `shared/rtcTransport.js` | DataChannel sender (backpressure, acks, cancel, timeouts, integrity) |
| `src/api/p2pUploader.js` | connection set-up and pool, error texts (no app imports; Node-testable) |
| `src/api/p2pUpload.js` | app wiring of the uploader |
| `src/api/webrtcApi.js` | signaling client |
| `tests/rtc-transport.test.mjs`, `tests/rtc-signaling.test.mjs`, `tests/helpers/rtcPiSimulator.js` | tests + local Pi protocol simulator |
| `docs/WEBRTC-REV4-CONTRACT.md`, this file | documentation |

The suggested `src/hooks/useP2PConnection.js` and `api/_lib` split were adapted: no hook was
created (the Upload page needs none), and the Pi endpoints went into the existing `api/pi/sync.js`
instead of a new function.

## 3. Database migration

`supabase/migrations/20261215000000_webrtc_signaling.sql`. Additive and re-runnable. Not
applied anywhere.

- **`nsignage.device_rtc`** (device_id PK → devices, cascade): `protocol`, `service_version`,
  `state`, `reported_at`, `armed_until`.
  - RLS: `system`; the device's own row; owners read.
- **`nsignage.rtc_sessions`**: `id`, `user_id`, `device_id`, `operation`, `protocol`, `state`,
  `offer_sdp` / `answer_sdp` (≤ 16 KiB text, wiped on connect/end), `proof_nonce`,
  `proof_hash`, limits, candidate types, counts, timestamps, `expires_at`, `valid_until`.
  - RLS: customers see only their own sessions, for Pis they own; a Pi sees only its own.
  - A trigger makes the bindings immutable, and lets each party only *clear* the other's SDP.
  - Indexes for open sessions per device, per user, and cleanup.
- **No binary or JSON columns.** No media can be stored.
- **Apply.** Review it, then run it in the Supabase SQL editor as the project owner (or
  `npm run db:setup`). Apply it **before** setting `NSIGNAGE_P2P_ENABLED=true`. With the flag
  off, the code never touches these tables, so deploying the code first is safe.
- **Rollback (DB).** `drop table if exists nsignage.rtc_sessions, nsignage.device_rtc; drop
  function if exists nsignage.rtc_sessions_guard();`

## 4. Environment variables (Vercel → Production; same names in `.env` for dev)

| Variable | Default | Meaning |
|---|---|---|
| `NSIGNAGE_P2P_ENABLED` | off | master switch; only `true`/`1`/`on`/`yes` enable it |
| `NSIGNAGE_P2P_DEVICES` | empty = all capable | pilot allowlist of Pi device ids (comma-separated) |
| `NSIGNAGE_P2P_STUN_URLS` | Google + Cloudflare STUN | `stun:`/`stuns:` only; anything else is dropped |
| `NSIGNAGE_P2P_OFFER_TTL_SECONDS` | 90 | answer deadline |
| `NSIGNAGE_P2P_SESSION_MAX_SECONDS` | 1800 | connection lifetime |
| `NSIGNAGE_P2P_MAX_SESSIONS_PER_DEVICE` | 2 | open sessions per display |
| `NSIGNAGE_RTC_POLL_WAIT_SECONDS` | 8 | max hold of one signaling request; keep below the Vercel function duration limit |

No new secrets. Nothing is exposed to the browser bundle; there is no `VITE_` variable.

## 5. Development testing

```bash
npm ci
npm test            # all tests (in-process PostgreSQL with every migration)
npm run lint
npm run build
```

To try the signaling locally: set `NSIGNAGE_P2P_ENABLED=true` in `.env`, apply the migration to
your **test** database, and run `npm run dev`. Without a REV5 Pi every display shows
`p2p-unsupported`. That is the correct legacy behaviour. A real end-to-end transfer needs the REV5
service (contract §9–§10).

## 6. Test and build results (this workspace, 2026-12-15)

| Check | Before | After |
|---|---|---|
| `npm test` | 86 tests: 85 pass, 1 skipped, 0 fail | **116 tests: 115 pass, 1 skipped (same Python-43 skip), 0 fail** |
| `npm run lint` | 0 errors, 11 warnings | 0 errors, 11 warnings (same pre-existing ones) |
| `npm run build` | success (chunk-size warning) | success (same warning) |

**New tests** (30), against the **local protocol simulator and an `RTCPeerConnection` mock**, not
a Raspberry Pi:

- framing and golden vectors;
- malformed frames;
- HELLO identity (wrong device, session, proof; timeout);
- upload success and integrity (checksum/size mismatch);
- chunk sequencing;
- backpressure (buffer and window bounds, smaller negotiated frame);
- cancel;
- stall timeout;
- connection loss;
- busy;
- end-to-end uploader (STUN-only config, ordered channel, telemetry without addresses,
  connection reuse);
- legacy display and flag off (no connection attempted);
- NAT failure message;
- signaling timeout;
- two displays with the same private IP;
- file limits;
- through the real API handlers and PostgreSQL:
  - flag off (responses unchanged, new tables untouched);
  - REV4 Pi never ready;
  - full signaling lifecycle;
  - ownership isolation and unauthorized access;
  - expiry and replay;
  - session limits and re-delivery;
  - SDP validation;
  - no media through signaling;
  - arming / long-poll / Pi reports;
  - same private IP routing;
  - removed display;
  - Find IP / Add Device unchanged.

**Not verified** (needs hardware, contract §10): real NAT traversal rate, Pion interoperability
with Chrome, Firefox and Safari, Pi 3B+ throughput and CPU, mobile background-tab behaviour.

## 7. Security considerations

- **Signaling.** HTTPS; existing session cookie + same-origin check; strict ownership (SQL + RLS);
  the Pi authenticates with its existing secret (never sent to the browser); rate limits on every
  action; ≤ 2 open sessions per display.
- **Peer authentication.** DTLS fingerprints travel only inside website-relayed, authenticated
  SDPs. The HELLO proof is a per-session nonce known only to the authenticated Pi; the browser
  holds only its hash. The browser checks device id, session id and proof before sending any
  byte.
- **Replay.** Random session ids; single answer per session; answer deadline; bindings immutable
  (trigger); offers delivered only to the device they address while its customer still owns it.
- **SDP / ICE validation.** One data-channel m-line only; fingerprint; ICE credentials; DTLS role;
  ≤ 64 candidates; **relay candidates refused**; size ≤ 16 KiB; ASCII only.
- **Privacy.** ICE reveals the owner's public IP to their own Pi and vice versa (inherent to P2P).
  Only the owner can start a session. SDPs are never logged and are wiped once used. Telemetry
  stores candidate *types* only.
- **Pi side requirements.** Not a proxy: only `POST /api/upload` to `127.0.0.1:5000`; no public
  listening ports; temp files outside the media folder; strict name, type and size checks.
  Port 5000 is never exposed to the internet: WebRTC gives the browser no network access to the
  Pi beyond the DataChannel messages the service accepts.

### 7.1 Existing weaknesses noticed (documented only; not changed)

1. **LAN bridge identity.** The identity check of the LAN helper (`lanBridge.js`) trusts the
   device id that the page at `http://<ip>:5000` reports. On a hostile LAN, another host at that
   IP could serve a page claiming the right id. Device ids are visible on the LAN through the
   discovery responder. This is plain HTTP inside the LAN, by design of REV4.
2. **CSP.** `vercel.json` CSP `connect-src` includes `http://*:*`, which is broader than the
   same-Wi-Fi features appear to need.
3. **Dead tunnel checks.** The Upload page still calls `GET /api/transfer?action=target` (the
   tunnel receiver readiness check) for every display on every open, although REV4 has no
   receiver. This is wasted invocations, not a vulnerability. It can be removed when the tunnel
   code is retired.
4. **Pi Flask API.** It is unauthenticated on the LAN (`/api/upload`, port 5000).

## 8. Scaling (1,000+ Pis): estimates, not measurements

Assumptions:

- owned idle Pis sync every 60 s (unchanged);
- 10 % of Pis are armed once per hour (owner opens the Upload page);
- 5 remote upload sessions per Pi per day;
- signaling hold 8 s.

| | 1,000 Pis | 5,000 Pis |
|---|---|---|
| Existing syncs (unchanged; REV4 Pis add 0 queries) | 60,000 invocations/h | 300,000 invocations/h |
| Extra statements inside a REV5 sync (rtc upsert ≤ every 30 s + armed check + claim) | +3 small statements per sync, **0 extra invocations** | same |
| Armed long-polls (300 s window ÷ 8 s ≈ 37 calls, ~300 indexed 1-row checks) | ~3,700 invocations/h, ~30,000 queries/h | ~18,500 invocations/h, ~150,000 queries/h |
| Upload sessions (≈ 6 browser calls each: arm, offer, 1–3 session polls, 2 reports) | 5,000/day → ~30,000 invocations/day | ~150,000/day |
| Rows kept (7-day retention, SDP wiped) | ~35,000 small rows | ~175,000 |
| Media through Vercel / Supabase | **0 bytes** | **0 bytes** |

- **Bottleneck 1: the existing 60 s sync.** It dominates cost at any scale, before and after this
  update.
- **Bottleneck 2: concurrent held requests during armed windows.** Each holds a function instance
  for ≤ 8 s, and the pooler serves one 1-row query per second.
- **Bottleneck 3: rate-limit writes.** One upsert per signaling call.

If armed traffic grows, the wake-up channel can move to Supabase Realtime: a broadcast on an
unguessable per-device topic that carries only "check signaling". That would avoid long-polls.
It is not implemented, because it needs Supabase API keys and Realtime setup this project doesn't
use today.

**STUN.** Public Google and Cloudflare servers: free, no SLA. A self-hosted STUN-only server can
be configured with `NSIGNAGE_P2P_STUN_URLS`.

**Connection success rate.** Without TURN this is unknown for your customers. Sessions where both
sides are behind symmetric NAT or CGNAT (common on mobile data) **will fail by design**. The
`rtc_sessions` candidate types and failure reasons measure it during the pilot. Do not claim
"works everywhere".

## 9. Rollback

1. **Instant.** Remove or unset `NSIGNAGE_P2P_ENABLED` in Vercel and redeploy (or set `false`).
   - The website stops offering remote uploads.
   - The device list returns `p2p:{enabled:false}`.
   - REV5 Pis receive `rtc:{enabled:false}` and stop polling.
   - No new table is touched any more.
   - Same-Wi-Fi uploads are unaffected throughout.
2. **Pilot narrowing.** Set `NSIGNAGE_P2P_DEVICES` to fewer device ids.
3. **Code.** Revert the files in §2.1 and delete the files in §2.2. No existing table, row,
   identity or credential was changed, so nothing else needs undoing.
4. **Database (optional).** Drop the two tables (§3).

## 10. Known limitations

- **No relay, by design.** Strict NAT, CGNAT on both sides, or blocked UDP means no remote upload
  (clear message).
- **REV5 needed.** Remote uploads require the REV5 Pi service and REV5 cloud-agent change. Until
  then every display shows "does not support remote uploads yet" (flag on), or behaves exactly as
  before (flag off).
- **First file waits for the LAN helper.** On a different network, the first file per display in
  a deployment still waits up to 15 s for the LAN helper to time out before going remote. The
  popup must be allowed, as today.
- **Offer latency if not armed.** If the customer presses Upload before an armed Pi has noticed
  (its next 60 s sync), connecting can take up to ~60 s. The offer stays valid for 90 s.
- **No resume.** A transfer interrupted mid-way restarts from the beginning. The Pi discards
  partial files. Resume could be added in protocol 2.
- **History.** Remote transfers are not added to "Recent transfers" (that list belongs to the
  retired tunnel transfers). Signaling rows record counts for telemetry.
- **Background tabs.** Mobile browsers may suspend a background tab and drop the connection. The
  upload then fails with "connection lost".
- **Mocked tests only.** All WebRTC tests use mocks and a simulator. Real different-network
  transfers must be tested on hardware after REV5 exists.

## 11. Fix: remote displays shown Offline (2026-12-15)

### 11.1 Root cause

The website never used the Pi's authenticated cloud heartbeat for online status. Every counter
and badge (`src/utils/deviceStatus.js`, fed by `usePiStatus` → `getPiStatus` → `localHealth.js`)
decided **online only from this browser's direct request to `http://<pi-private-ip>:5000/api/status`**.
That request can only succeed on the same Wi-Fi, so a Pi on another network was always
"Offline", even though it synced with the website every 60 s.

Contributing problems:

- The Dashboard read the device list once (`useMemo(..., [])`), so new heartbeats never reached it.
- The device list was refreshed only at login and on the Devices page.
- "Last connection" showed the last time **this browser** reached the Pi (localStorage), not the Pi's last sync.
- The Devices page used yet another rule: the server's `online` value from page load, replaced by the LAN test after Test was pressed.
- The Upload page and Devices → Test still asked the removed REV3 tunnel receiver (`checkUploadReadiness`) whenever WebRTC was not ready. That produced the obsolete "Receiver service is not installed" text, and with remote uploads on, a not-ready display fell through to that dead path.
- Not a cause in the observed case, but a hazard: with `NSIGNAGE_P2P_ENABLED=true` on a backend whose database lacks the signaling migration, the RTC write inside the Pi's sync transaction would fail. The Pi's whole heartbeat would then fail, and the device list would fail too.

### 11.2 The fix

- **Three independent facts**, one rule (`src/utils/deviceStatus.js`) used by the sidebar, Dashboard, Devices, Media and Upload:
  - **online**: the authenticated heartbeat is fresh (server window `ONLINE_WINDOW_MS` = 3 × 60 s idle sync = 180 s), or the Pi answered this browser directly within that window.
  - **lan**: reachable or unreachable from this browser. It only decides the same-Wi-Fi upload.
  - **p2p**: WebRTC ready or unavailable, as reported by the website.
- **Clock-skew proof.** The API returns `heartbeatAgeMs` (measured on the server clock) and `onlineWindowMs`. The browser adds the time since it received them. A wrong computer clock cannot mark a display offline.
- `usePiStatus` reloads the device list (one `/api/devices` request) on every refresh. That brings heartbeat, storage, IP, orientation and WebRTC readiness. It then runs the same-Wi-Fi check.
- Upload routes (`chooseUploadRoute`, `remoteMethod`, `checkUploadRoute`):
  1. Same Wi-Fi first.
  2. Then WebRTC from any network.
  3. With remote uploads on and WebRTC not ready, the REV5 reason text is shown (e.g. "This display does not support remote uploads yet…").

  The legacy receiver is consulted only while `NSIGNAGE_P2P_ENABLED` is off, which keeps compatibility.
- `rtcSchemaReady()`: with the flag on but the migration missing, WebRTC stays off and the heartbeat and device list keep working. A warning is logged.
- The Pi's `rtc.protocol` is also accepted as the string `"ns-upload/1"`.
- `npm run dev:cloud -- --pglite` now also reads `NSIGNAGE_P2P_*` / `NSIGNAGE_RTC_*` from `.env`. Both modes print `Remote uploads (WebRTC): ON, pilot displays: N` at start-up.

Authentication, ownership checks, RLS, heartbeat expiry and the pilot allowlist are unchanged.

### 11.3 Files

Modified:
- `api/_lib/cloud.js`
- `api/_lib/rtc.js`
- `api/devices.js`
- `api/device.js`
- `api/pi/sync.js`
- `src/utils/deviceStatus.js`
- `src/hooks/usePiStatus.js`
- `src/api/piApi.js`
- `src/api/cloudApi.js`
- `src/api/localHealth.js` (comment only)
- `src/api/p2pUploader.js`
- `src/api/p2pUpload.js`
- `src/pages/Dashboard.jsx`
- `src/pages/Devices.jsx`
- `src/pages/Upload.jsx`
- `src/components/CloudDashboardDevices.jsx`
- `scripts/cloud-dev-server.mjs`

New:
- `tests/device-status.test.mjs` (18 tests)
- `tests/rtc-schema-guard.test.mjs` (1 test)

### 11.4 Deployment

**Both backends use one Supabase database.** The local dev server reads `DATABASE_URL` from
`.env`; production reads it from Vercel. The signaling schema is whatever that one database has.

1. **Database (once, shared by local and production).** Check whether the migration is applied by running this in the Supabase SQL editor:
   `select to_regclass('nsignage.device_rtc'), to_regclass('nsignage.rtc_sessions');`

   If either is null, paste and run `supabase/migrations/20261215000000_webrtc_signaling.sql` there. It is additive and can be re-run safely.

   Do **not** use `npm run db:setup` against production for this. It also rotates the `nsignage_api` password, which breaks the live site until Vercel's `DATABASE_URL` is updated.
2. **Local** (`http://localhost:5180`): `.env` already contains `NSIGNAGE_P2P_ENABLED=true` and `NSIGNAGE_P2P_DEVICES=205b0538eeec019d`.
   1. Run `npm run dev:cloud`.
   2. Check that the start-up line says `Remote uploads (WebRTC): ON, pilot displays: 1`.
3. **Production** (`https://software.nsinages.in`). The Pi syncs **only** with production, so production must run this code for the Pi's `rtc` report to be stored at all. Until then, `device_rtc` stays empty and the display shows "does not support remote uploads yet".
   1. In Vercel → Settings → Environment Variables (Production), set `NSIGNAGE_P2P_ENABLED=true` and `NSIGNAGE_P2P_DEVICES=205b0538eeec019d`.
   2. Deploy this code (a preview deployment first is recommended).
   3. Redeploy so the variables apply.
4. **Verify**:
   1. With the browser on a different network from the Pi, Dashboard, sidebar and Devices should all show the display Online.
   2. Devices → Test should show "Not on this Wi-Fi (connected through the internet)" and "Upload ready from any network".
   3. Then try a small image upload. Real cross-network transfer has **not** been validated yet.

**Rollback:** unset `NSIGNAGE_P2P_ENABLED`. The status fix itself has no flag; reverting it means redeploying the previous build.

