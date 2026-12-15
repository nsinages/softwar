# WebRTC direct upload: proposed technical contract (website ↔ Raspberry Pi)

> **Superseded (2026-12-15):** this document targets the removed port-8090 receiver and Cloudflare Tunnel (gone since REV3). The current design is [WEBRTC-REV4-CONTRACT.md](WEBRTC-REV4-CONTRACT.md).

**Status (2026-12-08): PROPOSAL, not implemented, not approved.** Branch `feat/webrtc-direct`.
Nothing in the website, the database, Vercel or any Pi has been changed. This document fixes
the wire formats that [WEBRTC-DIRECT-PLAN.md](WEBRTC-DIRECT-PLAN.md) left open, so the website
and the Pi can be built independently against the same contract.

Items marked **[APPROVAL Dn]** need the owner's decision. They are listed together in §10.
Everything else is a proposed default that changes only if one of those decisions changes it.

Conventions: "MUST" is a hard rule both sides test. All integers on the wire are **big-endian**
(network byte order). All JSON is UTF-8 without a BOM. Times are Unix milliseconds unless stated.

---

## 1. Phase 0: objectives and approvals

**Purpose.** Phase 0 answers two questions before any website, database or Vercel work. If
either answer is "no", the project stops there and Cloudflare stays the only path.

1. Can a Pi 3B+ receive a WebRTC DataChannel fast enough, while MPV keeps playing?
2. Does Pion (Go) work on the Pi's OS and architecture with the framing in §4?

**What Phase 0 builds.** None of it goes to production.

- `n-signage-p2p-spike`, a minimal Go/Pion binary on the dev Pi. It answers an offer pasted
  by hand (copy-paste signaling, no website) and implements the §4 framing.
- Its sink does **not** call `receiver.py`. A real chunk would need a real ticket, signed by
  the production key, for a transfer recorded in the production DB. Instead the sink simulates
  the receiver's load: AES-256-GCM decrypt with a test key, running SHA-256, write to a temp
  file, `fsync` every 4 MiB.
- A local test page served from the dev PC at `http://localhost` (a secure context, so the
  WebRTC APIs work). It creates the offer and sends synthetic encrypted 4 MiB chunks with the
  §4 framing and flow control.

**What Phase 0 measures, and the gate:**

| # | Measurement | Gate to continue |
|---|---|---|
| a | Sustained throughput, browser on the same LAN as the Pi | **≥ 3 MB/s** |
| b | Throughput, browser on a mobile hotspot, Pi on its normal network | recorded; no gate (CGNAT may block it, see §7) |
| c | Bridge RSS during transfer | **< 128 MB** |
| d | Pi CPU, all cores, during transfer | recorded |
| e | MPV playback during transfer | **no visible stutter** on a 1080p test video |
| f | Same-LAN connect while Chrome hides its LAN IP behind an mDNS name (`*.local`) | must connect (verifies Pion's mDNS handling, §6.3) |
| g | Connect time (offer pasted → channel open) | recorded |

**Approvals needed before Phase 0 starts (plan §12):**

- **[APPROVAL D1]** Install Go 1.22+ on the dev PC. Build a test binary, copy it to the dev
  Pi, and run it there by hand. No systemd unit, no installer change, no change to existing
  Pi files.
- **Information needed (not an approval):** from the dev Pi, `uname -m` and
  `cat /etc/os-release`, to choose an armv7 or arm64 build.

**Approvals needed later, before Phase 1** (not needed for Phase 0): D3 (which database),
D4 (Vercel Preview), and the rest of §10.

## 2. Components and files (to be created after approval)

| Side | File | Role |
|---|---|---|
| Website | `api/transfer.js` (existing, extended) | browser actions `rtc-offer`, `rtc-answer`, `rtc-report`; `target` gains `p2p` |
| Website | `api/pi/receiver.js` (existing, extended) | Pi actions `rtc-poll`, `rtc-answer` |
| Website | `api/_lib/rtc.js` (new library, not a function) | SDP validation, session state machine, ICE server list, flag checks |
| Website | `api/cron/cleanup.js` (existing) | delete `rtc_sessions` older than 7 days |
| Website | `supabase/migrations/20261208000000_webrtc_signaling.sql` | `device_p2p`, `rtc_sessions` (§5.6) |
| Browser | `shared/rtcFrames.js` (new) | frame codec (§4) |
| Browser | `shared/rtcTransport.js` (new) | `createP2PFetch()`: fetch-compatible transport with fallback |
| Browser | `src/api/transferApi.js` (existing) | passes the P2P fetch as `fetchImpl` |
| Shared | `tests/fixtures/rtc-frames.json` (new) | golden frame vectors, used by both the JS and Go tests |
| Pi | `N-Signage/p2p-bridge/` (new Go module) | `n-signage-p2p`: signaling client, DataChannel server, bridge to `127.0.0.1:8090` |
| Pi | `N-Signage/p2p-bridge/n-signage-p2p.service` (new) | systemd unit (§6.5) |
| Pi | `install-upload-receiver.sh` (existing) | optional `--p2p` flag; default behaviour unchanged |

**Unchanged:**

- `receiver.py`
- `shared/directUpload.js`
- `shared/e2eCrypto.js`
- the Cloud Agent, the player, and the tunnel service
- `vercel.json`

Function count stays at 10 files, against a Hobby limit of 12.

## 3. Signaling API (HTTPS, JSON)

The Vercel functions in region `sin1` relay the offer and answer. Only small JSON passes
through them, never media.

**[APPROVAL D5]** The Pi learns about offers by long-polling the website, recommended for the
pilot. The alternatives are Supabase Realtime and short polling.

**[APPROVAL D6]** "Vanilla ICE": each side sends **one** SDP that already contains all its
gathered candidates. **There are no separate ICE-candidate messages and no trickle ICE.**

Common to every response:

- Error format (existing `handleError`): HTTP status plus `{ "ok": false, "error": "<text>", "reason": "<code>" }`.
- Every response carries `Cache-Control: no-store`.
- With the feature flag off (§9), every new action answers `404 { reason: "p2p-disabled" }`,
  and `target` has **no** `p2p` field. Responses are then byte-identical to today's.

### 3.1 Browser → website

Browser calls authenticate with the existing session cookie, as `withCustomer` does today.
POSTs also pass the existing `requireSameOrigin`.

#### `GET /api/transfer?action=target&deviceId=<16 hex>` (existing; additive field)

```json
{ "ok": true,
  "receiver": { "...existing fields unchanged...": "",
    "p2p": {
      "protocol": 1,
      "available": true,
      "reason": null,
      "iceServers": [ { "urls": ["stun:stun.l.google.com:19302"] },
                      { "urls": ["stun:stun.cloudflare.com:3478"] } ]
    } } }
```

- `available` is true only when **all** of these hold:
  - the flag is on, and the device is allowed (§9);
  - the receiver is ready (`receiverOnline`, key pinned; same rule as today);
  - the bridge polled within the last **60 s**;
  - the bridge's `protocol` equals 1.
- `reason` is set when `available` is false. Values: `p2p-disabled`, `device-not-in-pilot`,
  `receiver-not-ready`, `bridge-offline`, `bridge-outdated`.

#### `POST /api/transfer?action=rtc-offer`

Request:
```json
{ "deviceId": "0123456789abcdef", "purpose": "upload", "sdp": "v=0\r\n..." }
```
- `purpose` is one of `upload`, `thumbs`, `probe`. **[APPROVAL D11]** The pilot allows
  `upload` and `probe` only.
- `sdp` is the browser's complete `localDescription.sdp` (`type` is always `offer`).

Response `200`:
```json
{ "ok": true, "sessionId": "8c1f0f5e-3a51-4a51-9a0e-2b7d4c1e9f00", "expiresAt": 1765190445000, "pollMs": 750 }
```

| Error status and `reason` | When |
|---|---|
| `400 bad-sdp` | the SDP fails validation (§3.3) |
| `404` (existing ownership wording) | not the owner; same answer as for an unknown device |
| `409 p2p-unavailable` | `available` would be false; the `reason` field carries the §3.1 reason |
| `409 too-many-sessions` | the device already has ≥ 2 open sessions |
| `429 rate-limited` | the user/device rate limit is used up (§5.5) |

#### `GET /api/transfer?action=rtc-answer&sessionId=<uuid>`

The browser polls every `pollMs` until it gets an answer or **10 s** pass.

```json
{ "ok": true, "state": "answered", "sdp": "v=0\r\n...", "reason": null }
```
- `state` is `offered`, `delivered`, `answered`, `failed` or `expired`.
- `sdp` is present only when `state` is `answered`.
- `reason` is present only when `state` is `failed` (the code the Pi gave).
- A session belonging to another user answers `404`.

#### `POST /api/transfer?action=rtc-report`

The browser sends this **exactly once** per session, when the channel opens and HELLO
passes, or when it gives up.

```json
{ "sessionId": "8c1f…", "outcome": "connected", "localType": "srflx", "remoteType": "host",
  "connectMs": 1840, "reason": null }
```
- `outcome` is `connected` or `failed`.
- `localType` and `remoteType` are `host`, `srflx`, `prflx` or `null`. They come from the
  selected candidate pair in `getStats()`. **Never send IP addresses.**
- `reason`, when `failed`: `no-answer`, `ice-failed`, `open-timeout`, `hello-timeout`,
  `wrong-receiver`, `session-mismatch`, `protocol-error` or `skipped-recent-failure`.
- Response: `{ "ok": true }`. A second report for the same session answers
  `409 already-reported`.

### 3.2 Pi → website

All Pi calls use the existing receiver authentication:

- header `Authorization: Bearer <contents of data/cloud_secret>`;
- `deviceId` from `data/device_identity.json` in the body;
- `authenticate()` runs before the rate limit.

#### `POST /api/pi/receiver?action=rtc-poll` (long-poll)

Request:
```json
{ "deviceId": "0123456789abcdef", "version": "0.1.0", "protocol": 1, "waitMs": 20000, "openSessions": 0 }
```
- `waitMs` is clamped to 0–20000.
- `openSessions` is the bridge's current count of peer connections, for diagnostics only.

Response `200`, sent **as soon as** an offer is pending, otherwise after `waitMs`:
```json
{ "ok": true, "serverTime": 1765190400123,
  "session": { "sessionId": "8c1f…", "purpose": "upload", "sdp": "v=0\r\n...", "expiresAt": 1765190445000 },
  "iceServers": [ { "urls": ["stun:stun.l.google.com:19302"] }, { "urls": ["stun:stun.cloudflare.com:3478"] } ],
  "nextPollMs": 0 }
```

- `session` is `null` when nothing is pending. At most **one** session is returned per
  response, the oldest first. Returning it moves the session `offered → delivered`
  atomically (`update … where state='offered' … returning`), so it is never delivered twice.
- Every call updates `device_p2p.last_poll_at` and `version`.
- **The Pi MUST use the `iceServers` it was given**, not hard-coded ones, so the list can
  change without a Pi update.
- The Pi polls again immediately (after `nextPollMs`) and handles the offer concurrently.
- Pi client timeout: 30 s.
- On a network error or 5xx, the Pi backs off 2 → 4 → 8 → 16 → 30 → 60 s, capped at 60 s.
- On `401`, the Pi backs off 10 minutes and logs it, as the receiver does.
- On `404 p2p-disabled`, the Pi polls again after 5 minutes.

#### `POST /api/pi/receiver?action=rtc-answer`

Request, either an answer or a refusal:
```json
{ "deviceId": "0123456789abcdef", "sessionId": "8c1f…", "sdp": "v=0\r\n..." }
{ "deviceId": "0123456789abcdef", "sessionId": "8c1f…", "error": "busy" }
```
- `error` values: `busy` (2 peers already open), `bad-sdp`, `internal`.

Response `200 { "ok": true, "state": "answered" }`, or one of these errors:

| Error status and `reason` | When |
|---|---|
| `404` | not this device's session |
| `409 bad-state` | the session is not `delivered` |
| `410 expired` | past `expiresAt` |
| `400 bad-sdp` | the SDP fails validation |

An answer is **one-shot**: it can never be replaced.

### 3.3 SDP validation (website on both directions; Pi on the offer)

The SDP is refused unless **all** of these hold:

- size ≤ 16 384 bytes, US-ASCII, starts with `v=0`;
- **exactly one** `m=` line, and it is `m=application <port> UDP/DTLS/SCTP webrtc-datachannel`;
  no audio or video;
- exactly one `a=fingerprint:sha-256 <hex pairs>`, plus `a=ice-ufrag`, `a=ice-pwd` and
  `a=setup:`;
  - the offer has `a=setup:actpass`;
  - the answer has `a=setup:active` or `a=setup:passive`;
- `a=sctp-port` is present;
- no `a=candidate` is of type `relay` (no TURN; §7). TCP candidates, which Chrome may
  include, are **ignored, not refused**: the Pi gathers and uses UDP only.

The website stores the SDP as text and never logs it, because it contains IP addresses.

### 3.4 Session state machine (`rtc_sessions.state`)

```
offered ──rtc-poll──► delivered ──rtc-answer(sdp)──► answered ──rtc-report(connected)──► connected
   │                     │                              └──rtc-report(failed)──► failed
   │                     └──rtc-answer(error)──► failed
   └── (offered|delivered past expiresAt = created + 45 s) ──► expired
```

A session counts as **open** for the 2-per-device limit while it is `offered`, `delivered`
or `answered` and not expired, or while it is `connected` with a report less than 2 h old.

## 4. DataChannel protocol (`ns-v1`)

### 4.1 Peer connection and channel

| Setting | Browser | Pi (Pion) |
|---|---|---|
| `iceServers` | from `target.p2p.iceServers` | from `rtc-poll` |
| `iceTransportPolicy` | `all` | all (default) |
| `bundlePolicy` | `max-bundle` | n/a (answer) |
| Candidate gathering | wait for `iceGatheringState === 'complete'`, **at most 3 s**, then send `localDescription.sdp` | wait for `GatheringCompletePromise`, **at most 3 s**, then answer |
| Channel | the browser creates it: `createDataChannel('ns-v1', { ordered: true })` | accepts only label `ns-v1`; any other label → close that channel |
| Reliability | reliable: no `maxRetransmits`, no `maxPacketLifeTime`, `negotiated: false` | same |
| Message type | binary only; `binaryType = 'arraybuffer'` | a text message is a fatal protocol error |
| Channels per peer | exactly 1 | a second channel → close the peer |

SCTP retransmits in order, so the application layer has **no retransmission of its own**.
Retries happen per HTTP request (§4.7).

### 4.2 Frame format

Every DataChannel message is exactly one frame:

```
offset  size  field
0       1     type     (u8)
1       1     flags    (u8)  bit0 = END (only valid on 0x02 and 0x04); all other bits MUST be 0
2       4     reqId    (u32, big-endian)  0 = connection-level frame; 1..2^32-1 = a request
6       n     payload
```

- **MAX_FRAME = 65 536 bytes including the 6-byte header**, so a payload is at most
  65 530 bytes. That fits every browser's SCTP message limit; Safari's is 64 KiB.
- A frame shorter than 6 bytes, or longer than MAX_FRAME, is a fatal `bad-frame`.
- An unknown `type` is a fatal `unknown-type`.

| Type | Name | Direction | `reqId` | Payload |
|---|---|---|---|---|
| `0x01` | REQ_HEAD | browser → Pi | ≥ 1 | JSON (§4.4), ≤ 8 192 bytes |
| `0x02` | REQ_BODY | browser → Pi | ≥ 1 | 1–65 530 bytes of request body; END on the last |
| `0x03` | RES_HEAD | Pi → browser | ≥ 1 | JSON (§4.4), ≤ 1 024 bytes |
| `0x04` | RES_BODY | Pi → browser | ≥ 1 | 1–65 530 bytes of response body; END on the last |
| `0x05` | HELLO | both | 0 | JSON (§4.3), ≤ 1 024 bytes |
| `0x06` | PING | both | 0 | exactly 8 bytes, opaque |
| `0x07` | PONG | both | 0 | the 8 bytes of the PING, echoed |
| `0x08` | ERROR | both | 0 or ≥ 1 | JSON (§4.6), ≤ 1 024 bytes |
| `0x09` | CANCEL | browser → Pi | ≥ 1 | empty |

**Golden vectors** (to go in `tests/fixtures/rtc-frames.json`; hex):

```
PING  nonce=0000019b0e0f1a2b        06 00 00000000 0000019b0e0f1a2b
PONG  (echo)                        07 00 00000000 0000019b0e0f1a2b
CANCEL reqId=7                      09 00 00000007
REQ_BODY reqId=258, last slice "ab" 02 01 00000102 6162
REQ_HEAD reqId=1 + JSON             01 00 00000001 7b226d6574686f64223a...
```

### 4.3 HELLO (session binding and receiver check)

1. On channel `open`, the **browser** sends HELLO first:
   ```json
   { "proto": 1, "sessionId": "8c1f…", "client": "web/<app version>" }
   ```
2. The **Pi** checks `proto === 1` and that `sessionId` equals the session this peer
   connection was answered for. Otherwise it sends ERROR `session-mismatch` (fatal) and
   closes.
3. The Pi then calls `GET http://127.0.0.1:8090/v1/health` itself and replies with HELLO:
   ```json
   { "proto": 1, "service": "n-signage-p2p", "version": "0.1.0", "sessionId": "8c1f…",
     "deviceId": "0123456789abcdef",
     "receiver": { "service": "n-signage-upload", "version": "1.2.0", "fingerprint": "<64 hex>" },
     "maxFrame": 65536, "maxRequestBody": 8388624, "maxResponseBody": 16842752 }
   ```
   If the receiver doesn't answer: ERROR `receiver-unreachable` (fatal), then close.
4. The **browser** checks:
   - `sessionId` matches;
   - `deviceId` equals the target device;
   - `receiver.fingerprint` equals `target.fingerprint`, the key the website pinned.

   On any mismatch it closes, reports `wrong-receiver` or `session-mismatch`, and falls back
   to Cloudflare.
5. **Timeouts:**
   - the Pi closes the peer if the browser's HELLO doesn't arrive within **5 s** of `open`;
   - the browser gives up if the Pi's HELLO doesn't arrive within **5 s** of sending its own.
6. Any REQ_HEAD received before HELLO completes is a fatal `hello-required`.

### 4.4 Requests and responses (HTTP over frames)

**REQ_HEAD JSON:**
```json
{ "method": "PUT",
  "path": "/v1/transfers/AbCdEfGhIjKlMnOpQrStUv/chunks/3",
  "headers": { "authorization": "Bearer nst1....", "x-ns-epk": "<base64url>", "content-type": "application/octet-stream" },
  "bodyLength": 4194320 }
```

Rules the **Pi MUST enforce**, each refused with the code shown:

| Field | Rule | Refusal |
|---|---|---|
| `method` | `GET` or `PUT` | `ERROR bad-method` |
| `path`, method `GET` | matches `^/v1/health$`, or `^/v1/transfers/[A-Za-z0-9_-]{22}$`, or `^/v1/thumb/[^/?#]{1,600}$` (receiver.py's regexes) | `ERROR bad-path` |
| `path`, method `PUT` | matches `^/v1/transfers/[A-Za-z0-9_-]{22}/chunks/\d{1,7}$` | `ERROR bad-path` |
| `path`, any method | no query string, no `..`, no `%2F` (case-insensitive) | `ERROR bad-path` |
| `headers` | keys lower-case, only `authorization`, `x-ns-epk`, `content-type`; values printable ASCII, each ≤ 4 096 bytes | `ERROR bad-header` |
| `bodyLength`, `GET` | must be 0 | `ERROR bad-length` |
| `bodyLength`, `PUT` | 16 to **8 388 624** (8 MiB + 16-byte GCM tag; receiver's `MAX_CHUNK + TAG`) | `ERROR body-too-large` |

These refusals are **non-fatal**: they concern only that `reqId`, and the channel stays open.

**Forwarding to the receiver.** The Pi sends:

- method, path and the allowed headers, exactly as received;
- `Host: 127.0.0.1:8090`;
- `Content-Length: <bodyLength>` for a PUT;
- **never an `Origin` header**, and never `Transfer-Encoding`.

The receiver already accepts requests without an `Origin` (`receiver.py` `_origin_ok`), so
**`receiver.py` needs no change**. The ticket and the E2E checks apply exactly as today.

**Request body (large-body framing).**

- The browser sends `ceil(bodyLength / 65530)` REQ_BODY frames in order, with END set on the
  last one only.
- The Pi MUST accept any slice size from 1 to 65 530; only the total counts.
- Totals are checked at END. A total different from `bodyLength`, or more bytes than
  `bodyLength` before END, is a fatal `body-length`.
- The Pi MAY stream the body to the receiver as it arrives. Recommended: buffer at most one
  4 MiB slice of memory per request.
- If the receiver answers before the body is complete, which it does for early refusals:
  - the Pi sends the response immediately;
  - it **discards** any later REQ_BODY frames for that `reqId`;
  - the browser SHOULD stop sending once RES_HEAD arrives.

**RES_HEAD JSON:**
```json
{ "status": 200, "headers": { "content-type": "application/json" }, "bodyLength": 57 }
```

- Response headers are limited to `content-type` and `x-ns-type`, copied from the receiver.
  Nothing else is forwarded.
- `bodyLength` can be up to **16 842 752** (16 MiB + 64 KiB). That covers a thumbnail sent
  as-is: up to `MAX_THUMB_PASSTHROUGH` = 16 MiB, plus a 12-byte IV and a 16-byte tag.
- RES_BODY uses the same framing as REQ_BODY. With `bodyLength` 0, no RES_BODY frames
  follow.

**Errors generated by the bridge itself** are sent as normal HTTP responses, so
`uploadChunks` handles them with its existing retry logic. (`502` and `504` are already in
`RETRYABLE_STATUS`.)

| Situation | Pi sends RES_HEAD `status` | Body |
|---|---|---|
| Receiver connection refused or reset | `502` | `{"ok":false,"reason":"bridge-receiver-unreachable"}` |
| Receiver silent for 120 s | `504` | `{"ok":false,"reason":"bridge-timeout"}` |

Two new reason texts would be added to `RECEIVER_REASON_TEXT`.

**Concurrency.** **[APPROVAL D8]** **One request in flight per channel.**

- A REQ_HEAD arriving while another request is unfinished gets `ERROR busy`, non-fatal.
- The browser transport serialises requests in a queue, so a well-behaved browser never
  sees `busy`.
- `reqId`s are chosen by the browser, start at 1 and strictly increase. A `reqId` that
  doesn't increase is a fatal `bad-reqid`.

**CANCEL.**

- When the page aborts a fetch (an `AbortSignal`), the browser sends CANCEL and treats the
  `reqId` as dead. It ignores any later frames for it.
- The Pi closes its HTTP connection to the receiver for that request. That is safe: the
  receiver reads the whole chunk before decrypting, so a cut-off chunk is never committed.
  The §8 tests verify this.
- The next REQ_HEAD is accepted once that receiver connection is closed. A REQ_HEAD arriving
  before then waits (a queue of 1); it does not get `busy`.

### 4.5 Flow control and liveness

| Rule | Value |
|---|---|
| The sender stops queueing body frames while `bufferedAmount` > | **4 MiB** (high-water mark) |
| It resumes on `bufferedamountlow`, threshold | **1 MiB** (`bufferedAmountLowThreshold`; Pion `SetBufferedAmountLowThreshold`) |
| PING interval | every **5 s**, from the browser |
| The browser declares the channel dead after | **3** PONGs missed in a row (15 s) |
| The Pi answers every PING immediately with a PONG | — |
| The Pi closes an idle peer (no REQ_HEAD) after | **60 s** |
| The browser times out a request with no RES_HEAD after | **130 s** (the receiver's own timeout is 120 s); the channel counts as dead |

The Pi MAY send PINGs too; the browser answers them the same way.

### 4.6 ERROR frame

```json
{ "reason": "bad-path", "message": "path not allowed", "fatal": false }
```

- `reqId` is 0 for a connection-level error, or the request it concerns.
- `message` is for logs only: ≤ 200 characters, and never a ticket, key, SDP or IP.
- **Reason codes:**
  - fatal: `bad-frame`, `unknown-type`, `bad-reqid`, `body-length`, `hello-required`,
    `session-mismatch`, `receiver-unreachable` (HELLO only), `protocol`, `internal`;
  - non-fatal: `bad-method`, `bad-path`, `bad-header`, `bad-length`, `body-too-large`, `busy`.
- After sending a fatal ERROR, the sender closes the peer connection.
- When the browser receives a non-fatal ERROR, the fetch for that `reqId` rejects with a
  `TransferError` with `reason: 'p2p-protocol'`, not retryable. These errors mean a bug,
  not a network problem.

### 4.7 Mapping to `fetch`

`createP2PFetch({ deviceId, target, p2p })` returns a function `(url, init) → Promise<Response>`.

**Which URLs go over WebRTC.** Only URLs whose origin equals `target.url`, the tunnel
origin, go over the channel. Anything else goes to `globalThis.fetch` unchanged.

**The `Response`.** It is built as `new Response(body, { status, headers })` from RES_HEAD
and RES_BODY. So the existing `res.json()`, `res.ok` and `res.headers.get('X-NS-Type')`
work unchanged.

**`probeReceiver`.**

- It works unchanged over P2P. `/v1/health` is forwarded with no `Origin`, so the receiver
  answers `originAllowed: true`.
- `mode`, `cache` and `credentials` have no meaning on a DataChannel and are ignored.

**Network errors.** A dead channel (§4.5), a fatal ERROR or a peer close makes the pending
fetch **reject with `TypeError('P2P connection lost')`**. That is the same as a network
error, so `uploadChunks` retries with its existing back-off.

**Rebuilds.** On the next call after a rejection, the transport builds a **new** session with
new signaling. After **2** failed rebuilds in one transfer, it switches to
`globalThis.fetch(url)` (Cloudflare) for the rest of that transfer. The receiver keeps one
resume state per transfer, so the upload continues from `nextIndex`.

**Before switching transports mid-request,** the transport closes the peer connection (§4.4
CANCEL semantics). No chunk is then in flight on both paths at once. Even if one were, the
receiver tolerates it: an identical retry of the last chunk is a no-op, and anything else
answers `409` with `nextIndex`.

## 5. Authentication and authorisation

### 5.1 Trust roots (unchanged from today)

| Party | Proves itself with |
|---|---|
| Customer | session cookie (`withCustomer`), plus same-origin check on POSTs |
| Pi | device secret `data/cloud_secret` (website stores only its SHA-256) + device id |
| Website | its TLS certificate for `software.nsinages.in` |
| Receiver | its P-256 key, pinned by the website, the same key the E2E chunk encryption uses |
| An upload | the Ed25519 ticket (`nst1.…`) + `X-NS-EPK`, verified by `receiver.py` |

### 5.2 Who may do what

| Action | Check |
|---|---|
| `rtc-offer` | `requireOwnedDevice` (404 for anyone else), `available === true`, rate limits. The row stores `user_id` and `device_id` |
| `rtc-answer` (GET), `rtc-report` | `session.user_id = current user`, enforced in SQL **and** by RLS |
| `rtc-poll` | device secret; returns only rows with `device_id = ctx_device()` (RLS) |
| `rtc-answer` (Pi) | device secret; the session must belong to this device and be in state `delivered` |
| Bridge → receiver | **adds no authority.** Every chunk and status request still needs a valid ticket for that device, transfer and browser key. The bridge can't create, extend or bypass a ticket |

### 5.3 Peer authentication (who is on the other end of the DataChannel)

- **DTLS fingerprints.** Each side's DTLS certificate fingerprint is in its SDP. The browser
  receives the Pi's answer only from the website over TLS, and the Pi submitted it with its
  device secret. The Pi receives the browser's offer the same way, from an authenticated
  owner. A third party would have to compromise the website or steal the device secret to
  put itself in the middle.
- **HELLO** (§4.3) adds two checks:
  - the session id binds the channel to the signaled session;
  - the receiver fingerprint check catches a bridge that is talking to the wrong receiver.
- **Even a malicious peer gains nothing.** The chunks are encrypted end-to-end to the
  *pinned* receiver key, and every request needs a ticket.

### 5.4 The `Origin` check

Today the receiver refuses a request whose browser `Origin` is not the website's, as
defence in depth. Over P2P there is no Origin. The equivalent protection is that only a
session created by the logged-in owner, through a same-origin POST, can reach the bridge.

**[APPROVAL D18]** Accept that P2P requests reach the receiver with no `Origin`. The receiver
already accepts that today, for `curl` and the tunnel health check.

### 5.5 Abuse limits (proposed numbers)

| Limit | Value |
|---|---|
| `rtc-offer` per user | 60 per hour |
| `rtc-offer` per device | 120 per hour |
| Open sessions per device | 2 (website) and 2 peer connections (bridge) |
| `rtc-answer` polls per session | ≤ 20 (10 s ÷ 750 ms, with margin) |
| `rtc-poll` per device | 400 per hour (~180 at a 20 s hold) |
| SDP size | 16 KiB |
| Signaling lifetime | 45 s (`expiresAt`) |

### 5.6 Database (refines plan §6)

The tables are as in plan §6, with these changes:

- `rtc_sessions.user_id` gets `references nsignage.users(id) on delete cascade`;
- add `delivered_at`, `answered_at` and `reported_at` (timestamptz);
- `local_type` and `remote_type` get `check (… in ('host','srflx','prflx'))`;
- `fail_reason` holds a §3.1 code;
- `device_p2p` gains `protocol int`.

RLS mirrors `device_receivers`:

- `system_all`;
- device: select/update own rows;
- user: insert/select/update own rows on a device they own.

The cron job deletes sessions older than 7 days. **No IP addresses are stored**, and SDP
columns are nulled when a session ends (`connected`, `failed` or `expired`).

## 6. Raspberry Pi side (`n-signage-p2p`)

### 6.1 Main loop

1. Read the device id from `device_identity.json` and the secret from `cloud_secret`, via
   systemd credentials (§6.5).
2. Loop `rtc-poll`. For each `session`:
   - validate the offer SDP (§3.3);
   - create a Pion peer connection with the received `iceServers`;
   - set the remote description and create the answer;
   - wait for gathering, at most 3 s;
   - send `rtc-answer`. If 2 peers are already open, send `rtc-answer {error:'busy'}`.
3. Run the DataChannel protocol (§4), bridging to `127.0.0.1:8090`.
4. Close the peer on idle (60 s), on a fatal error, or on DTLS/ICE failure.

### 6.2 What the bridge logs

Session id, purpose, candidate pair *types*, connect time, bytes in and out, request count,
and close reason. **It never logs tickets, `X-NS-EPK` values, SDP or IP addresses.**

### 6.3 Pion settings

| Setting | Value |
|---|---|
| Network types | UDP4 and UDP6 only; no TCP candidates |
| Interfaces | skip loopback and down interfaces |
| mDNS | `MulticastDNSModeQueryOnly`, so the Pi can resolve the browser's `*.local` host candidates on the same LAN. Phase 0 test f verifies this |
| DataChannel | `DetachDataChannels` is optional; stay with message mode |
| SCTP | Pion's default max message size, ≥ 64 KiB |

### 6.4 Resource limits

Under `MemoryMax=128M`, the bridge holds per peer at most:

- one in-flight request body (streamed, ≤ 4 MiB buffered);
- one response body (≤ 16.1 MiB, but only for thumbnails; uploads return small JSON).

### 6.5 systemd unit (sketch; Phase 3)

```
[Service]
DynamicUser=yes
LoadCredential=device_identity.json:/home/ns/n-signage/data/device_identity.json
LoadCredential=cloud_secret:/home/ns/n-signage/data/cloud_secret
ExecStart=/usr/local/lib/n-signage-p2p/n-signage-p2p
Environment=NSIGNAGE_CLOUD_URL=https://software.nsinages.in
Nice=10
MemoryHigh=64M
MemoryMax=128M
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK
Restart=always
RestartSec=5
```

`AF_NETLINK` lets Pion list interfaces. Multicast for mDNS needs no extra address family.

## 7. STUN-only limitations and the Cloudflare fallback

### 7.1 When a direct connection cannot work without TURN

| Situation | Result |
|---|---|
| Browser and Pi on the same LAN | works (host candidates; mDNS on the browser side) |
| At least one side has a "cone" NAT (most home routers) | usually works (srflx candidate) |
| **Both** sides behind symmetric NAT (many carrier CGNATs, some corporate firewalls) | **fails**. Only TURN could relay, and TURN is excluded |
| Outbound UDP blocked (guest or office Wi-Fi) | **fails** |
| One side IPv6, the other IPv4 only | that pair is impossible; IPv4 is tried too |
| STUN servers unreachable | only host candidates; works on the same LAN only |

Nobody can predict the success rate for customer networks. The pilot measures it in
`rtc_sessions` (§3.1 `rtc-report`).

**[APPROVAL D7]** STUN servers `stun.l.google.com:19302` and `stun.cloudflare.com:3478`.
**No TURN** in the pilot. A TURN server would carry ciphertext only, but costs bandwidth
money. Decide about it after the pilot data.

### 7.2 Fallback rules (browser)

The direct attempt is skipped, and Cloudflare is used straight away, when any of these hold:

- `p2p.available` is false;
- the browser has no `RTCPeerConnection`;
- this device failed a direct attempt in this browser in the last **1 hour**. This is stored
  in localStorage per account and device (**[APPROVAL D9]**).

Otherwise the browser falls back to Cloudflare when it hits any of these limits:

| Step | Limit |
|---|---|
| Gathering own candidates | 3 s (then sends what it has) |
| `rtc-offer` refused (409/429) | immediately |
| No answer | 10 s |
| Channel not `open` after the answer | 12 s, or earlier on `iceConnectionState === 'failed'` |
| HELLO exchange | 5 s |
| HELLO mismatch | immediately; reported as `wrong-receiver` |
| Mid-transfer | 2 failed rebuilds (§4.7), then Cloudflare continues from `nextIndex` |

**Worst-case extra wait** before Cloudflare takes over: about 3 + 10 + 12 + 5 = **30 s**. The
plan said ≤ 25 s; it omitted the HELLO step. The typical failure (ICE fails) costs about
10–15 s. It costs that once per hour per device, because of the skip memory.

**[APPROVAL D10] Readiness when the tunnel is down.** Today the Upload page refuses to send
when the tunnel probe fails. Choose:

- **(a) recommended for the pilot:** unchanged. The tunnel must be healthy, so the fallback
  is guaranteed.
- **(b)** a working P2P path alone also counts as ready.

The page shows "Direct connection" or "Via Cloudflare" per transfer. Nothing else in the UI
changes.

## 8. Risks and testing

### 8.1 Risks

| Risk | Likelihood / impact | Mitigation / where measured |
|---|---|---|
| Pi 3B+ CPU: DTLS + AES-GCM + SHA-256 in software, no ARMv8 crypto extensions | **high / blocks the project** | Phase 0 gate a, d, e |
| Direct success rate too low on Indian mobile CGNAT (Jio, Airtel, Vi) | **high / limits the benefit** | pilot matrix; Cloudflare fallback always remains |
| **Vercel function duration**: a 20 s long-poll needs `maxDuration` ≥ 30 s on `api/pi/receiver.js`. Without Fluid compute, the Hobby default may be shorter | medium / signaling breaks | check the project's Fluid setting and set `export const config = { maxDuration: 30 }` in Phase 1; verify on a Preview |
| Vercel cost of long-polling (~180 invocations/h/Pi) | low for 1–3 Pis, real for hundreds | measured during the pilot; Supabase Realtime later (D5) |
| Pion mDNS on the Pi fails → same-LAN connects fail | medium | Phase 0 test f |
| Safari DataChannel quirks (message size, background suspend) | medium | 64 KiB frames; resume from `nextIndex` |
| SCTP throughput on lossy mobile links below Cloudflare's TCP/QUIC | medium | pilot compares both paths on the same networks |
| Bugs in the fallback switch → stuck or duplicate chunks | medium | close before switch (§4.7); receiver tolerates retries; resilience tests |
| IP exposure: the owner's browser and Pi learn each other's public IP | low; owner-only | documented; no IPs stored or logged |
| Extra attack surface on the Pi: a new parser of untrusted frames | medium | strict allowlist (§4.4), Go fuzz tests on the frame decoder, no authority in the bridge |
| Wait added when direct fails (≤ 30 s, once per hour) | low / UX | 1-hour skip memory |

### 8.2 Tests required

**Shared:** `tests/fixtures/rtc-frames.json` golden vectors. The JS codec and the Go codec
must both encode and decode every vector byte-for-byte, including the invalid ones (short
frame, bad flags, oversize).

**Website (Node, existing `tests/` style):**

- every new action off → 404, and `target` unchanged;
- owner can create an offer; another account gets 404, and can't read the answer or
  report on the session;
- a Pi receives only its own device's sessions (RLS test);
- one-shot answer: a second answer gets 409; an answer after expiry gets 410;
- SDP validation: audio/video, two `m=` lines, `relay` candidates and oversize are all
  refused; `tcp` candidates are accepted and ignored;
- rate limits and the 2-open-session limit;
- cleanup purges sessions older than 7 days and nulls SDPs;
- **all existing tests stay green unchanged**.

**Browser transport** (unit tests, fake DataChannel):

- framing of 0 B, 1 B, 65 530 B, 65 531 B and 8 388 624 B bodies;
- flow control stops at the high-water mark;
- PING timeout → reject;
- CANCEL;
- HELLO mismatch → fallback;
- 2 failed rebuilds → Cloudflare;
- `probeReceiver` and `uploadChunks` work unchanged through `createP2PFetch`.

**Pi bridge** (Go tests against the **real** `receiver.py`, started as
`tests/helpers/test_receiver.py` does):

- path, method and header allowlists;
- no `Origin` ever forwarded;
- body length limits;
- early receiver refusal → remaining frames discarded;
- receiver down → 502;
- a cut-off body is not committed by the receiver;
- idle close at 60 s;
- busy;
- fuzz the frame decoder.

**Field pilot (Phase 4, dev Pi, plan §10):** the functional, resilience, isolation and
network-matrix tests, each matrix cell recording direct ✓/✗, candidate types, MB/s and Pi
CPU %. The Cloudflare tunnel on the dev Pi must be running again first (plan §11).

## 9. Feature flag

**[APPROVAL D14]** Two environment variables control the feature:

- `NSIGNAGE_P2P=on|off`, default `off`;
- `NSIGNAGE_P2P_DEVICES=<comma-separated device ids>`. When set, only those devices get
  `available: true`. It is meant for a pilot limited to the dev Pi.

With the flag off, the website behaves exactly as today. The bridge then idles: it polls
every 5 minutes after `404 p2p-disabled`.

## 10. Decisions that need your approval

| ID | Decision | Recommendation |
|---|---|---|
| **D1** | Start Phase 0: install Go on the dev PC, build and run a test binary on the dev Pi by hand | **approve** (no website, DB, Vercel or Pi-file change) |
| **D2** | Pi language: Go/Pion or Python/aiortc | **Go/Pion** (single binary, faster SCTP; aiortc needs FFmpeg and has no armv7 wheels) |
| **D3** | Database for Phases 1–4: separate free Supabase project, or the shared production DB | **separate project** |
| **D4** | Testing: local `npm run dev:cloud` only, or also a Vercel Preview (needs secrets copied to Preview) | local first; Preview only to verify `maxDuration` |
| **D5** | Pi learns of offers by: long-poll / Supabase Realtime / short poll | **long-poll** for the pilot |
| **D6** | Vanilla ICE (one SDP each, no candidate messages) or trickle ICE | **vanilla** |
| **D7** | STUN: Google + Cloudflare; no TURN in the pilot | **approve** |
| **D8** | Requests in flight per channel: 1 or 2 | **1** |
| **D9** | Fallback budget (≤ 30 s) and the 1-hour per-device skip memory | **approve** |
| **D10** | Is a working P2P path "ready" when the Cloudflare tunnel is down? | **no** (option a) for the pilot |
| **D11** | Purposes in the pilot: upload + probe, or also thumbnails | **upload + probe** |
| **D14** | Flag `NSIGNAGE_P2P` + device allowlist `NSIGNAGE_P2P_DEVICES` | **approve** |
| **D18** | P2P requests reach the receiver without an `Origin` header (§5.4) | **approve** |

Also still needed (information, not a decision): `uname -m` and `cat /etc/os-release` from
the dev Pi.

**Nothing in this contract will be implemented until you approve it.**
