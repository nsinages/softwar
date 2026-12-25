// =============================================
// N Signage — WebRTC upload protocol "ns-upload/1": constants and binary framing
//
// Shared by the website (browser), the tests and the local Pi simulator. The future
// Raspberry Pi service (Go / Pion, REV5) implements the same bytes; the normative text is
// docs/WEBRTC-REV4-CONTRACT.md §6. Change NOTHING here without bumping RTC_PROTOCOL and
// updating the contract.
//
// Every DataChannel message is exactly ONE binary frame:
//
//   offset  size  field
//   0       1     type   u8    0x01 CTRL (JSON control message) | 0x02 DATA (file bytes)
//   1       1     flags  u8    bit0 = END (DATA only: last frame of the file); other bits 0
//   2       4     xfer   u32   big-endian. 0 = connection-level CTRL; 1..2^32-1 = a file transfer
//   6       ...   payload
//
//   CTRL payload: UTF-8 JSON object, ≤ 20480 bytes (a lane offer carries an SDP), always with a string field "t".
//   DATA payload: u32 big-endian sequence number (0, 1, 2, … per transfer), then 1..N file bytes.
//
// The header layout is the one already used by experiments/webrtc-phase0 (frames.go).
// =============================================

export const RTC_PROTOCOL = 1;
export const RTC_CHANNEL_LABEL = 'ns-upload-1';
/** Extra connections ("lanes", display service 1.0.3+): DATA frames only, set up over the main channel. */
export const RTC_LANE_LABEL = 'ns-upload-lane';
/** Channels per session the website uses (main + lanes), never more than the display announces. */
export const MAX_LANES = 6;
export const RTC_SERVICE = 'n-signage-rtc';

export const T_CTRL = 0x01;
export const T_DATA = 0x02;
export const FLAG_END = 0x01;

export const HEADER_BYTES = 6;
export const SEQ_BYTES = 4;
export const DATA_OVERHEAD = HEADER_BYTES + SEQ_BYTES;
/** Largest frame either side may send unless both HELLOs agree on less (Safari's SCTP limit is 64 KiB). */
export const MAX_FRAME = 65536;
/** Smallest frame size a peer may announce (keeps per-frame overhead sane). */
export const MIN_FRAME = 16384;
export const MAX_CTRL_JSON = 20480;

const MiB = 1024 * 1024;
/**
 * No size limit on the website: the display's free storage decides (it refuses the file with
 * 'insufficient-storage'). A display with older software (service up to 1.0.6) announces its own
 * 499 MB limit as maxFileBytes in its HELLO.
 */
export const MAX_FILE_BYTES = Number.MAX_SAFE_INTEGER;

// Flow control defaults (the Pi's HELLO / file-accept may lower the window)
export const BUFFER_HIGH = 1 * MiB;          // stop queueing while dc.bufferedAmount is above this
export const BUFFER_LOW = 256 * 1024;        // bufferedAmountLowThreshold
export const DEFAULT_WINDOW = 4 * MiB;       // unacknowledged bytes in flight
export const MAX_WINDOW = 16 * MiB;
export const READ_SLICE = 1 * MiB;           // Blob.slice() size: the file is never read into memory whole

// Timeouts (ms)
export const HELLO_TIMEOUT = 8000;
export const ACCEPT_TIMEOUT = 15000;
export const ACK_STALL_TIMEOUT = 30000;      // no ack progress while bytes are in flight
export const RESULT_TIMEOUT = 180000;        // after END: Pi verifies SHA-256 and forwards to its API (reset by each 'status')
export const PING_INTERVAL = 5000;
export const MAX_MISSED_PONGS = 3;

/** Structured reasons a Pi (or the browser) may put in error / file-reject / result messages. */
export const RTC_REASONS = [
  // fatal, connection level
  'bad-frame', 'unknown-type', 'protocol', 'hello-required', 'session-mismatch', 'session-expired', 'internal',
  // per transfer
  'unsupported-type', 'invalid-name', 'too-large', 'insufficient-storage', 'busy', 'bad-sequence', 'size-mismatch',
  'checksum-mismatch', 'cancelled', 'processing-failed', 'pi-api-unreachable', 'quota-exceeded',
];

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

export class FrameError extends Error {
  constructor(reason, message) {
    super(message || reason);
    this.name = 'FrameError';
    this.reason = reason;
  }
}

function header(type, flags, xfer, payloadLen) {
  if (!Number.isInteger(xfer) || xfer < 0 || xfer > 0xffffffff) throw new FrameError('bad-frame', 'transfer id out of range');
  const buf = new Uint8Array(HEADER_BYTES + payloadLen);
  buf[0] = type;
  buf[1] = flags;
  new DataView(buf.buffer).setUint32(2, xfer, false);
  return buf;
}

/** CTRL frame carrying `msg` (must have a string `t`). */
export function encodeCtrl(msg, xfer = 0) {
  if (!msg || typeof msg.t !== 'string') throw new FrameError('protocol', 'control message needs "t"');
  const json = enc.encode(JSON.stringify(msg));
  if (json.length > MAX_CTRL_JSON) throw new FrameError('protocol', 'control message too large');
  const buf = header(T_CTRL, 0, xfer, json.length);
  buf.set(json, HEADER_BYTES);
  return buf;
}

/** DATA frame: transfer `xfer`, sequence `seq`, file bytes `bytes` (Uint8Array, ≥ 1 byte). */
export function encodeData(xfer, seq, bytes, end = false) {
  if (xfer < 1) throw new FrameError('bad-frame', 'DATA needs a transfer id');
  if (!(bytes instanceof Uint8Array) || bytes.length < 1) throw new FrameError('bad-frame', 'empty DATA frame');
  if (!Number.isInteger(seq) || seq < 0 || seq > 0xffffffff) throw new FrameError('bad-sequence', 'sequence out of range');
  if (DATA_OVERHEAD + bytes.length > MAX_FRAME) throw new FrameError('bad-frame', 'DATA frame too large');
  const buf = header(T_DATA, end ? FLAG_END : 0, xfer, SEQ_BYTES + bytes.length);
  new DataView(buf.buffer).setUint32(HEADER_BYTES, seq, false);
  buf.set(bytes, DATA_OVERHEAD);
  return buf;
}

/**
 * Parse one received frame.
 * @returns {{type:'ctrl', xfer:number, msg:object} | {type:'data', xfer:number, seq:number, end:boolean, bytes:Uint8Array}}
 * @throws FrameError (reason 'bad-frame' | 'unknown-type' | 'protocol')
 */
export function decodeFrame(data, maxFrame = MAX_FRAME) {
  const b = data instanceof Uint8Array ? data : data instanceof ArrayBuffer ? new Uint8Array(data)
    : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
  if (!b) throw new FrameError('protocol', 'text messages are not allowed');
  if (b.length < HEADER_BYTES || b.length > maxFrame) throw new FrameError('bad-frame', 'frame size out of range');
  const type = b[0];
  const flags = b[1];
  const xfer = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(2, false);
  if (type === T_CTRL) {
    if (flags !== 0) throw new FrameError('bad-frame', 'flags on a CTRL frame');
    const raw = b.subarray(HEADER_BYTES);
    if (raw.length < 2 || raw.length > MAX_CTRL_JSON) throw new FrameError('bad-frame', 'control payload size');
    let msg;
    try { msg = JSON.parse(dec.decode(raw)); } catch { throw new FrameError('protocol', 'control payload is not JSON'); }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') throw new FrameError('protocol', 'control message needs "t"');
    return { type: 'ctrl', xfer, msg };
  }
  if (type === T_DATA) {
    if (flags & ~FLAG_END) throw new FrameError('bad-frame', 'unknown flag bits');
    if (xfer < 1) throw new FrameError('bad-frame', 'DATA without a transfer id');
    if (b.length < DATA_OVERHEAD + 1) throw new FrameError('bad-frame', 'empty DATA frame');
    const seq = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(HEADER_BYTES, false);
    return { type: 'data', xfer, seq, end: (flags & FLAG_END) !== 0, bytes: b.subarray(DATA_OVERHEAD) };
  }
  throw new FrameError('unknown-type', `unknown frame type ${type}`);
}

/** Bytes of file data per DATA frame for a negotiated frame size. */
export const dataBytesPerFrame = (maxFrame) => Math.max(MIN_FRAME, Math.min(MAX_FRAME, maxFrame)) - DATA_OVERHEAD;

/** Clamp a frame size announced by a peer to [MIN_FRAME, MAX_FRAME]. */
export const negotiateFrame = (a, b) => {
  const pick = (v) => (Number.isInteger(v) && v >= MIN_FRAME ? Math.min(v, MAX_FRAME) : MAX_FRAME);
  return Math.min(pick(a), pick(b));
};

// ---- Message checks ---------------------------------------------------------------

const DEVICE_ID_RX = /^[a-f0-9]{16}$/;
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RX = /^[a-f0-9]{64}$/;
const PROOF_RX = /^[A-Za-z0-9_-]{43}$/;

/** The domain-separated proof the Pi shows in HELLO: SHA-256("ns-rtc-proof/1|<sessionId>|<nonce>"). */
export const proofInput = (sessionId, nonce) => `ns-rtc-proof/1|${sessionId}|${nonce}`;

/**
 * Validate the Pi's HELLO against what the website's signaling said.
 * `sha256Hex(string) → Promise<hex>` is injected (WebCrypto in the browser, node:crypto in tests).
 * @returns {Promise<{ok:true, hello:object} | {ok:false, reason:string, message:string}>}
 */
export async function checkPiHello(msg, { deviceId, sessionId, proofHash, sha256Hex }) {
  const bad = (reason, message) => ({ ok: false, reason, message });
  if (!msg || msg.t !== 'hello') return bad('protocol', 'expected hello');
  if (msg.proto !== RTC_PROTOCOL) return bad('protocol', `unsupported protocol ${msg.proto}`);
  if (msg.service !== RTC_SERVICE) return bad('protocol', 'not an N-Signage display service');
  if (!UUID_RX.test(String(msg.sessionId || '')) || msg.sessionId.toLowerCase() !== String(sessionId).toLowerCase()) {
    return bad('session-mismatch', 'the display answered for another session');
  }
  if (!DEVICE_ID_RX.test(String(msg.deviceId || '')) || msg.deviceId !== deviceId) {
    return bad('wrong-device', `the display reports device ${String(msg.deviceId || 'unknown').slice(0, 16)}`);
  }
  if (!PROOF_RX.test(String(msg.proof || '')) || !SHA256_RX.test(String(proofHash || ''))) return bad('wrong-device', 'missing session proof');
  const h = await sha256Hex(proofInput(sessionId, msg.proof));
  if (h !== proofHash) return bad('wrong-device', 'session proof does not match');
  return { ok: true, hello: msg };
}
