# N-Signage WebRTC remote upload — website ↔ Raspberry Pi contract (protocol `ns-upload/1`)

**Status:** the website side is implemented (feature flag off by default). The Pi side, called the
**REV5 WebRTC service** below, does not exist yet. This document is the complete specification for
building it. It supersedes `docs/WEBRTC-DIRECT-PLAN.md` and `docs/WEBRTC-CONTRACT.md`. Those
documents assumed the port-8090 receiver and the Cloudflare Tunnel, which REV3 removed.

**Normative words.** MUST / MUST NOT / SHOULD / MAY as in RFC 2119.

**Reference implementation of the browser side.** The website code is normative where this text
is unclear:

- `shared/rtcFrames.js`: constants, framing, HELLO check
- `shared/rtcTransport.js`: browser sender
- `src/api/p2pUploader.js`: connection set-up
- `api/_lib/rtc.js`: signaling server and SDP rules
- `api/pi/sync.js`: Pi endpoints
- `tests/helpers/rtcPiSimulator.js`: a JavaScript model of the Pi behaviour required here, used by the tests

---

## 1. Overview

```
 Customer browser                     N-Signage website (Vercel + Supabase)            Raspberry Pi (REV5)
 ────────────────                     ─────────────────────────────────────            ───────────────────
 1 POST /api/transfer?action=rtc-offer ─► stores offer (rtc_sessions)
                                         ◄── POST /api/pi/sync  or  /api/pi/sync?action=rtc-poll   (device secret)
                                         ──► offer {sessionId, offerSdp, proofNonce, limits, iceServers}
                                         ◄── POST /api/pi/sync?action=rtc-answer {sessionId, sdp}
 2 GET  /api/transfer?action=rtc-session ◄─ answer SDP
 3 ICE checks / UDP hole punching (STUN for public address discovery only) ◄══════════════════► Pion
 4 DTLS-encrypted DataChannel "ns-upload-1" ═════ HELLO ═ file-start ═ DATA… ═ result ═════════► service
                                                                                                 │ POST multipart
                                                                                                 ▼
                                                                              http://127.0.0.1:5000/api/upload
```

- **The website never sees media bytes.** It relays connection metadata only: one SDP offer, one
  SDP answer, states and timestamps.
- **STUN only.** No TURN, no relay, no Cloudflare Tunnel, no VPN, no cloud media storage. If no
  direct path exists, the upload fails with a clear message. It never silently falls back.
- **Vanilla ICE.** Every candidate is inside the SDP, so there is no separate candidate exchange.
  Both sides MUST finish gathering, bounded by time, before sending their SDP.
- **The existing same-Wi-Fi upload** (the `/lan-upload` helper popup) is unchanged. The browser
  uses it first. WebRTC is used only when that helper doesn't answer (customer on another
  network) and the display reports a ready WebRTC service.

## 2. Identity and authentication

| Party | Proves itself with |
|---|---|
| Customer browser | existing session cookie (`__Host-ns_acct`) + same-origin check on every POST |
| Raspberry Pi | existing device id (`data/device_identity.json` → `device_id`, 16 lowercase hex) + existing secret (`data/cloud_secret`). Sent as `Authorization: Bearer <secret>`. The website stores only its SHA-256 |
| Website | its TLS certificate for `software.nsinages.in` |
| The DataChannel peer | DTLS certificate fingerprints carried in the authenticated SDPs, plus the **session proof** in HELLO (§6.4) |

Rules:

- The REV5 service MUST reuse the existing device id and secret. It MUST NOT generate,
  rotate or replace either. It needs read-only access to these two files.
- The secret MUST never be sent anywhere except in the `Authorization` header to the website
  over HTTPS. It MUST NOT appear in logs, SDP, the DataChannel, or the local API.
- A customer can only create sessions for Pis they own. This is enforced in SQL and by
  Postgres RLS. The website routes every session by **device id, never by IP address**.
- A Pi only ever receives sessions addressed to its own device id, and only while the
  session's customer is still the Pi's owner.

## 3. Capability: how a Pi becomes "ready"

A Pi is ready for remote uploads only when **all** of these hold:

- the website flag `NSIGNAGE_P2P_ENABLED` is on;
- the Pi is on the pilot list `NSIGNAGE_P2P_DEVICES`, if one is set;
- the Pi is online (normal sync within the online window);
- in the last **3 minutes** it reported `rtc.state = "ready"` with a supported `rtc.protocol`
  (currently `1`).

Being online alone never makes a Pi ready. REV4 Pis send no `rtc` field and are never ready.

### 3.1 The report (in the existing sync)

Who reports: the process that already sends `POST /api/pi/sync`, i.e. the REV5 cloud agent. It
adds one field and sends everything else exactly as today:

```json
"rtc": { "protocol": 1, "version": "1.0.0", "state": "ready", "deliverOffers": false }
```

| Field | Rule |
|---|---|
| `protocol` | integer 1–99; the `ns-upload` version the service implements. Website supports `1`. The name form `"ns-upload/1"` is accepted as the same value; anything else means "no WebRTC service" |
| `version` | service version, `^[A-Za-z0-9._+-]{1,20}$` (informational) |
| `state` | `"ready"` only when the local WebRTC service is running and healthy (the agent SHOULD check it locally each sync), otherwise `"unavailable"` |
| `deliverOffers` | `false` (RECOMMENDED): the sync response only *announces* pending offers. The WebRTC service fetches them itself with `rtc-poll` (§4.2), so the cloud agent never handles SDP. `true` / absent: offers are handed out inside the sync response, and the agent MUST pass them to the service |

The website stores the report at most every 30 s unless a value changes.

### 3.2 The `rtc` block in the sync response

Present **only** if the request carried `rtc`. REV4 responses are unchanged.

```json
"rtc": {
  "enabled": true,
  "protocol": 1,
  "armed": true,
  "armedUntil": 1765790000000,
  "offers": [],
  "pending": 1,
  "iceServers": [{ "urls": "stun:stun.l.google.com:19302" }, { "urls": "stun:stun.cloudflare.com:3478" }]
}
```

- `enabled: false` (the only field then) means the feature is off, the Pi isn't on the pilot
  list, or the Pi has no owner. The service MUST NOT poll, and SHOULD idle.
- `armed` means the owner has the Upload page open, so a connection request is likely within the
  next 5 minutes (`armedUntil`, epoch ms).
- `pending > 0` means offers are waiting (only with `deliverOffers: false`).
- `offers` holds offer objects (§4.3), only with `deliverOffers: true`.

**What the Pi does with it.** When `armed` is true or `pending > 0`, the service SHOULD start
long-polling `rtc-poll` (§4.2) until `armed` turns false and nothing is pending. Otherwise it
waits for the next normal sync. An owned idle Pi syncs every 60 s, so without arming the offer
latency can reach 60 s. The offer lifetime (90 s) covers that.

## 4. Pi ↔ website signaling API

Every endpoint:

- method `POST`, `Content-Type: application/json`, `Authorization: Bearer <device secret>`;
- body always includes `"deviceId": "<16 hex>"`;
- base URL: the same `CLOUD_URL` the cloud agent uses.

These actions authenticate an **existing** device only. They never register one: a wrong or
unknown secret gives `401` with `reason: "bad-device-secret"`. Error responses always look like
`{ "ok": false, "error": "<text>", "reason": "<code>" }`.

| Status | Meaning | Pi action |
|---|---|---|
| 400 | invalid input (`bad-sdp`, `bad-session`, `bad-report`) | log the reason; don't retry the same input |
| 401 | authentication failed | stop the rtc actions; let the cloud agent's sync resolve it |
| 404 | unknown action / session not for this Pi (`session-not-found`) | drop the session |
| 409 | wrong state (`bad-state`, `session-expired`, `rtc-not-reported`) | drop the session (`rtc-not-reported`: wait for the next sync) |
| 429 | rate limit (`rate-limited`) | honour `Retry-After` |
| 5xx | server or database trouble | retry with back-off (1 s, 2 s, 4 s … max 30 s) |

### 4.1 Rate limits (per device, per hour)

| Action | Limit |
|---|---|
| `rtc-poll` | 1200 |
| `rtc-answer` | 240 |
| `rtc-report` | 600 |

### 4.2 `POST /api/pi/sync?action=rtc-poll`

```json
{ "deviceId": "0123456789abcdef", "waitSeconds": 8 }
```

The call returns at once if an offer is waiting, the Pi isn't armed, or the feature is off.
Otherwise the website holds it for up to `min(waitSeconds, NSIGNAGE_RTC_POLL_WAIT_SECONDS)`
seconds (default 8) and re-checks every second. Pending offers are **claimed** by this call.

```json
{ "ok": true, "serverTime": 1765789700000, "rtc": { /* same shape as §3.2, with offers[] */ } }
```

If the Pi never sent an `rtc` report in a sync, the call returns `409 rtc-not-reported`.

Loop: while `rtc.enabled && (rtc.armed || offers arrived)`, call again right away. Otherwise go
back to idle.

### 4.3 Offer object

```json
{
  "sessionId": "8c1f0f8e-4c5e-4d0a-9a51-2f1a7c3e9b10",
  "operation": "upload",
  "protocol": 1,
  "offerSdp": "v=0\r\n…",
  "proofNonce": "<43 chars base64url>",
  "expiresAt": 1765789790000,
  "validUntil": 1765791500000,
  "limits": { "maxFileBytes": 523239424, "maxFiles": 100, "extensions": ["jpg","jpeg","png","gif","bmp","webp","mp4","m4v","mov","mkv","webm","avi"] },
  "iceServers": [{ "urls": "stun:stun.l.google.com:19302" }]
}
```

Rules for the Pi:

- **Answer deadline.** Answer before `expiresAt` (epoch ms). A later answer gets
  `409 session-expired`.
- **Lifetime.** Close the peer connection by `validUntil` at the latest, except that a file already on its way may finish (service 1.0.7+). Default lifetime is 30 min.
- **De-duplication.** An offer that was delivered but not answered within 20 s is handed out
  again, because a response may have been lost. The Pi MUST de-duplicate by `sessionId` and
  answer each session at most once. The website accepts exactly one answer.
- **Limits.** Enforce `operation` (only `upload` exists), `limits.maxFiles` per peer
  connection, and `limits.maxFileBytes` per file.
- **Secrets.** Keep `proofNonce` secret: memory only, never logged.
- **Validation.** Validate `offerSdp` with the same rules as §5 before using it, with
  `a=setup:actpass` required. On any failure, send `rtc-answer` with an `error`.

### 4.4 `POST /api/pi/sync?action=rtc-answer`

```json
{ "deviceId": "…", "sessionId": "…", "sdp": "v=0\r\n…" }
```

or, to refuse:

```json
{ "deviceId": "…", "sessionId": "…", "error": { "reason": "busy" } }
```

`reason` must match `^[a-z0-9][a-z0-9-]{0,39}$`. Suggested values: `busy`, `bad-offer`,
`internal`, `storage-full`.

```json
{ "ok": true, "state": "answered" }
```

or, after a refusal, `{ "ok": true, "state": "failed" }`.

- The answer is accepted only while the session is `delivered`, not expired, and its customer
  still owns the Pi. Otherwise: `409`.
- The answer SDP MUST pass §5, with `a=setup:active` or `a=setup:passive`.

### 4.5 `POST /api/pi/sync?action=rtc-report`

```json
{ "deviceId": "…", "sessionId": "…", "state": "connected", "filesSaved": 0, "bytesSaved": 0, "reason": "…" }
```

| `state` | When the Pi MUST send it | Effect |
|---|---|---|
| `connected` | the browser's HELLO was verified (§6.4) | session → `connected` (answer SDP deleted) |
| `closed` | the peer connection ended after `connected` | → `completed`, or `failed` if it never connected |
| `failed` | set-up failed after answering (ICE/DTLS timeout, bad HELLO) | → `failed` with `reason` |

Reports are lifecycle and telemetry only. Upload success is decided between the browser and the
Pi over the DataChannel (§6). Best effort: retry 5xx a few times, then give up.

## 5. SDP rules (the website enforces them on both offer and answer)

An SDP is refused (`400 bad-sdp`) unless:

- Size ≤ 16 384 bytes, printable US-ASCII plus CR/LF only. The first line is `v=0`.
- **Exactly one** `m=` line, which is `m=application <port> UDP/DTLS/SCTP webrtc-datachannel`.
  No audio or video.
- 1–3 `a=fingerprint:` lines, at least one of them `sha-256` with 32 hex pairs.
- `a=ice-ufrag:` (4–256 chars), `a=ice-pwd:` (22–256 chars), `a=sctp-port:`.
- Exactly one `a=setup:`: `actpass` in an offer; `active` or `passive` in an answer.
- At most 64 `a=candidate:` lines, each in standard grammar. **No `typ relay`** (TURN is
  forbidden). **At least one UDP candidate.** TCP candidates are tolerated; Pion SHOULD gather
  UDP only.

The website never logs SDPs. They contain IP addresses. They are deleted from the database as
soon as the session is connected or ended.

## 6. DataChannel protocol `ns-upload/1`

### 6.1 Peer connection

| Setting | Browser (implemented) | Pi (Pion) — MUST |
|---|---|---|
| ICE servers | STUN from the website (`iceServers`) | use the offer's `iceServers` (STUN only); never configure TURN |
| ICE gathering | waits for `complete`, max 5 s | wait for gathering complete, max 5 s, then answer |
| Channel | browser creates `ns-upload-1`, `{ ordered: true }` (reliable) | accept only label `ns-upload-1`, reliable + ordered. Any other channel → close it. A second channel → close the peer |
| Connect timeout | DataChannel open ≤ 20 s after the answer | close the peer if the channel isn't open 30 s after answering; report `failed` (`connect-timeout`) |
| Messages | binary only | a text message is a fatal `protocol` error |

### 6.2 Frame format

Every message is exactly ONE frame. All integers are big-endian.

```
offset  size  field
0       1     type   0x01 CTRL | 0x02 DATA
1       1     flags  bit0 = END (DATA only: last frame of the file). All other bits MUST be 0. CTRL flags MUST be 0
2       4     xfer   u32. 0 = connection-level CTRL; 1..2^32-1 = transfer number (the browser counts 1, 2, 3 … per connection)
6       …     payload
```

- **CTRL payload.** A UTF-8 JSON object, 2–20480 bytes (4096 before service 1.0.3; raised so a lane offer/answer with its SDP fits), always with a string field `t`. Unknown
  fields MUST be ignored. Unknown `t` on `xfer = 0` MUST be ignored. Unknown `t` on a transfer
  SHOULD be ignored.
- **DATA payload.** A `u32` sequence number, then 1…N file bytes. Sequence numbers start at 0
  for each transfer and increase by exactly 1.
- **MAX_FRAME** = 65 536 bytes including the header, unless a HELLO announces less. The minimum
  is 16 384. Both sides use the smaller announced value. A frame that is too short or too long
  is a fatal `bad-frame`. An unknown `type` is a fatal `unknown-type`.

Golden vectors (hex):

```
CTRL {"t":"ping","n":1}, xfer 0   01 00 00000000 7b2274223a2270696e67222c226e223a317d
DATA xfer 258, seq 7, END, "ab"    02 01 00000102 00000007 6162
```

The 6-byte header is the one in `experiments/webrtc-phase0/frames.go`. Only the type values
differ, so that codec can be adapted directly.

### 6.3 Messages

| `t` | Direction | `xfer` | Fields |
|---|---|---|---|
| `hello` | browser → Pi (first message) | 0 | `proto: 1`, `sessionId`, `client`, `maxFrame` |
| `hello` | Pi → browser (reply) | 0 | `proto: 1`, `service: "n-signage-rtc"`, `version`, `deviceId`, `sessionId`, `proof`, `maxFrame`, `maxFileBytes`, `freeBytes`, `window` |
| `ping` / `pong` | both | 0 | `n` (number, echoed in the pong) |
| `error` | both | 0 or n | `reason`, `message` (≤ 200 chars, never secrets/SDP/IPs), `fatal` (bool) |
| `bye` | both | 0 | `reason` (then close) |
| `file-start` | browser → Pi | n | `name`, `size`, `mime`, `sha256` (64 lowercase hex of the WHOLE file) |
| `file-accept` | Pi → browser | n | `window` (bytes, optional; 64 KiB … 16 MiB; default from HELLO) |
| `file-reject` | Pi → browser | n | `reason`, `message?` — no DATA follows |
| DATA frames | browser → Pi | n | file bytes, sequenced; last one has END |
| `ack` | Pi → browser | n | `received` (total bytes of this file received so far, monotonic) |
| `status` | Pi → browser | n | `phase`: `verifying` \| `processing` (each one resets the browser's result timer) |
| `result` | Pi → browser | n | success: `ok: true`, `savedAs`, `sha256`, `size`. Failure: `ok: false`, `reason`, `message?` |
| `cancel` | browser → Pi | n | `reason?` |

### 6.4 HELLO and peer authentication

1. When the channel opens, the browser sends `hello` **first**. The Pi MUST NOT send anything
   before receiving it. Any other frame first is a fatal `hello-required`.
2. The Pi MUST check:
   - `proto === 1`; otherwise fatal `protocol`;
   - `sessionId` equals the session this peer connection answered; otherwise fatal
     `session-mismatch`.
   The Pi MUST close the peer if the browser's HELLO doesn't arrive within 10 s of open.
3. The Pi replies with `hello`:
   - `deviceId`: its own id;
   - `sessionId`: echoed;
   - `proof`: the **`proofNonce`** from the offer, verbatim;
   - `maxFrame`: ≤ 65 536;
   - `maxFileBytes`: ≤ 523 239 424;
   - `freeBytes`: current free bytes on the media filesystem;
   - `window`: default ack window, RECOMMENDED 4 MiB.
4. The browser verifies all of these (`checkPiHello`):
   - `service`, `proto` and `sessionId` match;
   - `deviceId` equals the device the customer chose;
   - `SHA-256("ns-rtc-proof/1|" + sessionId + "|" + proof)` (UTF-8, lowercase hex) equals the
     `proofHash` the website gave the browser.

   Only the authenticated Pi that collected the offer knows `proofNonce`. On any mismatch the
   browser sends fatal `session-mismatch`, closes, and **no file byte is sent**.
5. The Pi then sends `rtc-report connected` (§4.5).

Together, the DTLS fingerprints in the website-relayed SDPs and the proof bind the encrypted
channel to one authenticated session, one owner and one Pi. Replaying an old SDP or proof fails,
because every session has a new id, nonce and DTLS fingerprints.

### 6.5 One file transfer (the Pi MUST implement exactly this)

1. **Check `file-start`.** One transfer at a time per connection: another active one → reject
   `busy`.
   - `name`: basename only. Refuse `/`, `\`, `..`, a leading `.`, control characters and > 200
     characters (→ `invalid-name`).
   - The extension is in `limits.extensions` (→ `unsupported-type`).
   - `size` is an integer 1 … min(`maxFileBytes`, offer limit) (→ `too-large`).
   - `size` + 64 MiB margin ≤ free space (→ `insufficient-storage`).
   - `sha256` matches `^[a-f0-9]{64}$` (→ `protocol`).
   - The connection is still under `limits.maxFiles` (→ `quota-exceeded`).

   Reply `file-accept`, or `file-reject`.
2. **Receive DATA.** Use a NEW private temp file **outside** `/home/ns/n-signage/media/`, for
   example `/home/ns/n-signage/data/rtc-tmp/`, mode 0600. Check each frame:
   - same `xfer` as the active transfer; otherwise fatal `protocol`;
   - `seq` equals the expected sequence; otherwise `result {ok:false, reason:"bad-sequence"}`,
     then delete the temp file;
   - running total ≤ `size`; otherwise `size-mismatch`, then delete.

   Hash the bytes incrementally with SHA-256.
3. **Ack.** Send `ack {received}` at least every **min(window/2, 1 MiB)** bytes, and after the
   END frame. The browser never has more than `window` unacknowledged bytes in flight. A Pi that
   stops acking stalls the browser, which cancels after 30 s.
4. **On END.**
   - Total ≠ `size` → `size-mismatch`.
   - Send `status {phase:"verifying"}`. Computed SHA-256 ≠ `sha256` → `checksum-mismatch`.
   - Delete the temp file on every failure.
5. **Forward.** Send `status {phase:"processing"}`. Then make ONE request:

   ```
   POST http://127.0.0.1:5000/api/upload   (multipart/form-data, field "file", filename = name, Content-Type = mime)
   ```

   streamed from the temp file. Expect `201` with `{"success": true, "filename": "<saved name>"}`
   (`app.py upload_media`). The API never overwrites: it may add a suffix (`photo_1.jpg`). Then
   delete the temp file.
   - Connection refused or timeout (allow 120 s) → `pi-api-unreachable`.
   - Any other status → `processing-failed` with the API's `error` text in `message`.
6. **Confirm.** Optionally confirm the saved size (`HEAD /media/<savedAs>` or `stat`), as the
   LAN helper does. Then send:

   ```json
   { "t": "result", "ok": true, "savedAs": "<filename from the API>", "sha256": "<computed>", "size": <bytes> }
   ```

   The browser reports success **only** if `sha256` and `size` equal its own values and
   `savedAs` is a plain file name.
7. **Cancel.** On `cancel` for the active transfer: stop, delete the temp file, and reply
   `result {ok:false, reason:"cancelled"}`. On a closed channel or peer during a transfer: delete
   the temp file. Partial files MUST never reach the media folder or the playlist.

### 6.6 Flow control, liveness, limits

| Rule | Value |
|---|---|
| Browser frame size | ≤ negotiated MAX_FRAME (data ≤ MAX_FRAME − 10 bytes) |
| Browser reads the file | in 1 MiB `Blob.slice()` pieces (never whole in memory) |
| Browser stops queueing while `bufferedAmount` > | 1 MiB; resumes on `bufferedamountlow` (threshold 256 KiB) |
| Unacknowledged window | from `file-accept` / HELLO, clamped 64 KiB … 16 MiB |
| Pi ack interval | ≤ min(window/2, 1 MiB) |
| Ping | the browser sends `ping` every 5 s and gives up after 3 unanswered (any received frame, or file bytes leaving the browser's DataChannel buffers, counts as alive: on a slow link pongs wait behind the file data). The Pi MUST answer `pong` immediately and MAY ping too |
| Browser timeouts | HELLO 8 s · `file-accept` 15 s · no ack progress 30 s · result 180 s after END (reset by each `status`) |
| Pi idle timeout | close the peer after 60 s without a `file-start` or DATA (the browser closes idle connections after 45 s) |
| Pi resources | at most **2** simultaneous peer connections and 1 active transfer per connection; refuse further offers with `rtc-answer error busy` |
| Max file | None since service 1.0.7 (`maxFileBytes` = 2^53 − 1): the display's free storage decides. Service ≤ 1.0.6 or an app.py without `/lan-ingest`: 523 239 424 bytes |

### 6.6a Lanes: several connections for one file (service 1.0.3, website 3.3.5)

One SCTP association slows down hard on every lost packet; over a mobile network with 1–2 % loss
a single connection reaches only ~50 KB/s. Measured on a Pi 3B+ with 2 % loss + 75 ms added: one
connection 34–71 KB/s, six connections ~490 KB/s (12 MB in 25 s instead of 2 min 53 s).

- The Pi's HELLO announces `"lanes": N` (1.0.3: 6 = main channel + 5 lanes). A display without the
  field gets the unchanged sequential protocol.
- After HELLO the browser MAY send, on the main channel (xfer 0), `{t:"lane-offer", lane:n, sdp}`
  for n = 1 … N−1. The Pi answers `{t:"lane-answer", lane:n, sdp}` (vanilla ICE, same SDP rules and
  STUN servers as the session) or `{t:"lane-refused", lane:n}`. No website request is involved; the
  SDPs travel inside the authenticated, DTLS-protected main channel.
- A lane is its own RTCPeerConnection with one reliable, ordered DataChannel labelled
  `ns-upload-lane`. It carries **DATA frames only**; any CTRL frame closes that lane. Acks, status
  and results stay on the main channel. A lane failing never fails the session.
- `file-start` with `"striped": true` (only toward a Pi that announced lanes): DATA frame `seq` is
  the frame index i; its payload is exactly `per = MAX_FRAME − 10` bytes except the last frame
  (`size − i·per`); the Pi stores it at offset `i·per`. Frames arrive in any order on any channel;
  a frame received twice is ignored; any other length is `bad-sequence`. The END flag is ignored —
  the file is complete when every frame arrived. The Pi then hashes the stored file (SHA-256) and
  continues exactly as in 6.5. Acks report the number of distinct bytes received.
- When a lane closes, the browser sends that lane's frames of the current file again on the other
  channels. Lanes open in the background: a file starts on the main channel at once.

### 6.6b Media-page previews (service 1.0.4)

A display on another network cannot be reached at its LAN address, so the Media page asks for the
same small JPEG the Pi makes for same-Wi-Fi previews (`lan_upload.py` `GET /lan-thumb/<name>`:
480 px, first frame of a video, cached in `data/thumbs`) over the verified main channel.

- The Pi's HELLO carries `"thumbs": true`. A browser MUST NOT send `thumb-get` to a Pi without it
  (service ≤ 1.0.3 silently ignores unknown connection messages).
- Browser → Pi, connection level (xfer 0): `{t:"thumb-get", id, name}`. `id` is a positive integer
  chosen by the browser (unique per connection); `name` a plain media file name.
- Pi → browser: `{t:"thumb", id, i, n, size, mime:"image/jpeg", data}` for `i = 0 … n-1` in order;
  `data` is base64 of at most 12 KiB of the JPEG, `size` its total length (≤ 1 MiB). Or one
  `{t:"thumb", id, ok:false, reason}` with `not-found | unavailable | busy | too-large`.
- The Pi fetches only `<apiURL>/lan-thumb/<url-escaped name>` on loopback, refuses names with `/`,
  `\`, a leading `.` or control characters without calling it, makes at most 2 at a time and
  queues at most 64 per connection (`busy` above that). Chunks wait while the channel holds more
  than 1 MiB, so an upload's acks are never crowded out. A request resets the idle timer.
- The browser checks order, size and mime, and keeps the picture only in memory (blob: URL). The
  website never sees it. Previews open no lanes; lanes start with the first file.

### 6.6c Full files and Freeze over the connection (service 1.0.5)

The Pi's HELLO carries `"media": true, "freeze": true`; a browser sends these only then.

- `{t:"media-get", id, name}` → `{t:"media", id, i, n, size, mime, data}` × n, same chunking as
  §6.6b (12 KiB raw per chunk, `n = ceil(size / 12288)`), `mime` the media API's `image/*` or
  `video/*`, `size` ≤ 200 MiB (else `reason: too-large`; bigger files only on the same Wi-Fi).
  The Pi streams `GET <apiURL>/media/<name>` (never whole in memory), one file at a time per
  connection (`busy`), and stops on `{t:"media-cancel", id}` or when the connection closes.
- `{t:"freeze-get", id}` / `{t:"freeze-set", id, file|null}` → `{t:"freeze", id, ok:true, file}` or
  `{t:"freeze", id, ok:false, error}`. The Pi calls its own `lan_upload.py` `/lan-freeze` on loopback
  with its own device id, so the same checks apply and the choice stays in `data/freeze.json`
  (never the website).

### 6.6d Delete media files over the connection (service 1.0.6)

The Pi's HELLO carries `"delete": true`; a browser sends this only then.

- `{t:"delete", id, files:[1-50 names]}` → `{t:"delete", id, ok:true, deleted:[names], failed:[{name, error}]}`
  or `{t:"delete", id, ok:false, error}`. The Pi calls its own `lan_upload.py` `/lan-delete` on loopback
  with its own device id (one bad name refuses the whole request; a missing file counts as deleted).
  On `ok:false`, or without an answer, the website uses its cloud delete queue instead.

### 6.7 Reason codes

- **Fatal, connection level** (send `error {fatal:true}`, then close): `bad-frame`,
  `unknown-type`, `protocol`, `hello-required`, `session-mismatch`, `session-expired`,
  `internal`.
- **Per transfer** (`file-reject` or `result {ok:false}`): `unsupported-type`, `invalid-name`,
  `too-large`, `insufficient-storage`, `busy`, `quota-exceeded`, `bad-sequence`,
  `size-mismatch`, `checksum-mismatch`, `cancelled`, `processing-failed`, `pi-api-unreachable`.

The browser shows a specific customer-facing message for each code (`P2P_TEXT` in
`src/api/p2pUploader.js`).

## 7. Session lifecycle (`nsignage.rtc_sessions.state`)

```
offered ──(sync / rtc-poll claims it)──► delivered ──rtc-answer sdp──► answered ──browser|Pi "connected"──► connected
   │                                         │   └──rtc-answer error──► failed        │                         │
   │                                         │                                       └─ "failed" ─► failed     ├─ browser "completed" / Pi "closed" ─► completed
   └──── past expires_at (offered/delivered) ┴─► expired     answered/connected past valid_until ─► expired     └─ "failed" ─► failed
 any open state ── browser rtc-cancel ──► cancelled
```

| Parameter | Default | Setting |
|---|---|---|
| Answer deadline (`expires_at`) | created + 90 s | `NSIGNAGE_P2P_OFFER_TTL_SECONDS` (20–300) |
| Max lifetime (`valid_until`) | created + 30 min | `NSIGNAGE_P2P_SESSION_MAX_SECONDS` (120–7200) |
| Open sessions per display | 2 | `NSIGNAGE_P2P_MAX_SESSIONS_PER_DEVICE` |
| Open sessions per customer | 10 | fixed |
| Re-delivery of an unanswered offer | after 20 s, same Pi only | fixed |
| Retention | SDP/nonce wiped on connect/end; rows deleted after 7 days (daily cron) | fixed |

Bindings fixed at creation and protected by a database trigger: customer, device, operation,
limits, proof hash, creation time, answer deadline, lifetime.

## 8. Browser ↔ website endpoints (for completeness; the Pi doesn't call these)

All are on `/api/transfer?action=…`. POST requests need the session cookie and a same-origin
`Origin`.

| Action | Request | Response | Notes |
|---|---|---|---|
| `GET /api/devices` | — | additive: `p2p: {enabled, iceServers, protocol}`; per device `p2p: {ready, protocol}` or `{ready:false, reason}` | only `p2p:{enabled:false}` when the flag is off |
| `rtc-arm` (POST) | `{deviceIds}` | `{armed: [...]}` | owned + ready displays only; 240/h per user |
| `rtc-offer` (POST) | `{deviceId, sdp}` | `{session, iceServers}` | `session = {id, deviceId, operation, protocol, state, proofHash, answerSdp:null, limits, createdAt, expiresAt, validUntil}`; 120/h per user, 240/h per device |
| `rtc-session` (GET) | `id`, `wait` (s) | `{session}` | `answerSdp` only while `answered`/`connected`; waits up to `NSIGNAGE_RTC_POLL_WAIT_SECONDS`; 3600/h per user |
| `rtc-report` (POST) | `{sessionId, state: connected\|completed\|failed, reason?, localCandidateType?, remoteCandidateType?, filesSaved?, bytesSaved?}` | `{session}` | candidate **types** only, never addresses |
| `rtc-cancel` (POST) | `{sessionId}` | `{session}` | |

Browser error reasons: `p2p-disabled`, `p2p-unsupported`, `display-offline`,
`device-not-verified`, `not-owner` (404), `too-many-sessions` (429), `rate-limited` (429),
`bad-sdp` (400), `session-not-found` (404), `bad-state` (409).

## 9. Exact requirements for the REV5 Raspberry Pi service

**Scope.** These are additions on the Pi. Do not change `app.py`, `lan_upload.py`, the player,
discovery, the device identity, or the existing secret.

1. **Process.** A new Go binary using Pion WebRTC (static, `GOOS=linux GOARCH=arm64
   CGO_ENABLED=0`), installed as a new systemd unit, e.g. `n-signage-rtc.service`.
   - Run as an unprivileged user (`ns`, or `DynamicUser` with `LoadCredential=` for the two
     identity files).
   - Hardening: `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=` only its temp
     folder, `MemoryMax=128M`, `Nice=10`.
   - Starting and stopping it MUST NOT affect `n-signage.service` or the cloud agent.
2. **No listening on public interfaces.**
   - The only network traffic: outbound HTTPS to the website, UDP for STUN/ICE, and
     `127.0.0.1:5000`.
   - The DataChannel accepts only the messages in §6.3.
   - It is **not** a generic proxy: it can only `POST /api/upload` to `127.0.0.1:5000`, never
     any other URL, method or host, and it never runs shell commands from peer input.
   - An optional local health endpoint for the cloud agent MUST bind to `127.0.0.1` only.
3. **Cloud agent change (REV5 agent).**
   - Add `rtc: {protocol:1, version, state, deliverOffers:false}` to every sync (§3.1). Set
     `state` from the local health of the service.
   - When the response has `rtc.enabled && (rtc.armed || rtc.pending > 0)`, wake the service,
     e.g. through its loopback health endpoint or a file flag.
   - Nothing else changes in the agent.
4. **Signaling loop.** Implement §4.2–§4.5: long-poll while armed or pending, back-off on
   errors, de-duplicate offers by `sessionId`, answer before `expiresAt`, and send the reports.
5. **Pion configuration.**
   - STUN only, from the offer's `iceServers`. **Never TURN.**
   - Gather UDP host and srflx candidates. Enable mDNS candidate resolution
     (`SettingEngine.SetICEMulticastDNSMode(ice.MulticastDNSModeQueryOnly)` or `QueryAndGather`),
     because browsers hide host IPs behind `.local` names.
   - DTLS role per §5. SCTP max message ≥ 65 536 bytes.
6. **Protocol.** Implement §6 exactly: framing, HELLO with `proof`, file-start checks, sequenced
   DATA, acks, SHA-256 verification, forwarding to `/api/upload`, result, cancel, ping/pong,
   timeouts and limits.
7. **Cleanup.**
   - Delete temp files on every failure path and at service start.
   - Close each peer connection by `validUntil`, after 60 s idle, or on `bye`.
   - At most 2 peers.
8. **Logging.** Log session ids, candidate **types**, byte counts, durations and reason codes.
   Never log the secret, `proofNonce`, SDPs, IP addresses of the customer, file contents or
   tickets.
9. **Tests the Pi implementation MUST pass before the pilot:**
   - the golden vectors in §6.2;
   - a loopback test of a Pion client sending the browser messages (adapt
     `experiments/webrtc-phase0/phase0_test.go`);
   - a run of the website's browser code against the service: open the Upload page on the pilot
     website with the flag on;
   - error cases: wrong session id, bad sequence, checksum mismatch, cancel, disk full, Flask
     down;
   - a 450 MB video;
   - the real network matrix in §10.

## 10. Hardware validation still required (cannot be done in website tests)

The website tests run against a JavaScript protocol simulator and an `RTCPeerConnection` mock.
They prove the website follows this contract. They do **not** prove NAT traversal, Pion
interoperability, Pi throughput or memory use. Before enabling the flag for customers, measure on
a real Pi 3B+ running REV5:

| Test | Expected |
|---|---|
| Same Wi-Fi | still uses the LAN helper (unchanged path) |
| Customer on mobile data (4G/5G) → Pi on home/shop broadband | direct connection, or a clear failure message |
| Customer on another Wi-Fi (home ↔ office) | direct connection |
| Both behind CGNAT / symmetric NAT | expected to FAIL with the "Unable to establish a direct connection…" message. No relay exists by design |
| UDP blocked by a firewall on either side | clear failure message |
| Throughput (Pi 3B+ DTLS/SCTP, no AES instructions) | record MB/s and CPU; MPV playback must not stutter |
| 450 MB video, cancel at 50 %, Pi reboot during transfer, Wi-Fi drop | correct messages; no partial file in the playlist |
