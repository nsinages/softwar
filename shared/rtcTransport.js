// =============================================
// N Signage — "ns-upload/1" sender over an open RTCDataChannel (browser side)
//
// Transport-agnostic on purpose: it only needs an object shaped like RTCDataChannel
// (send, readyState, bufferedAmount, bufferedAmountLowThreshold, binaryType,
// addEventListener 'message' | 'close' | 'bufferedamountlow'), so the same code runs in the
// browser and in the Node tests against a simulated Pi (tests/helpers/rtcPiSimulator.js).
//
// What it guarantees:
//   - the Pi is authenticated before any file byte is sent (HELLO: device id, session id and
//     the session proof from the website's authenticated signaling);
//   - files are read in READ_SLICE pieces (Blob.slice), never whole, and sent as binary DATA
//     frames ≤ the negotiated frame size, with per-transfer sequence numbers;
//   - backpressure on two levels: the DataChannel buffer (bufferedAmount / bufferedamountlow)
//     and an application window of unacknowledged bytes (the Pi's 'ack' messages);
//   - success ONLY after the Pi's 'result' says it saved the file AND its SHA-256 and size equal
//     what this browser computed;
//   - one transfer at a time per channel; cancel, timeouts and a lost channel end it cleanly.
// =============================================
import {
  RTC_PROTOCOL, MAX_FRAME, BUFFER_HIGH, BUFFER_LOW, DEFAULT_WINDOW, MAX_WINDOW, READ_SLICE, HELLO_TIMEOUT,
  ACCEPT_TIMEOUT, ACK_STALL_TIMEOUT, RESULT_TIMEOUT, PING_INTERVAL, MAX_MISSED_PONGS, FrameError,
  encodeCtrl, encodeData, decodeFrame, dataBytesPerFrame, negotiateFrame, checkPiHello,
} from './rtcFrames.js';

const SAVED_NAME_RX = /^[A-Za-z0-9][A-Za-z0-9._ ()-]{0,219}$/;
const MIN_WINDOW = 64 * 1024;
const THUMB_TIMEOUT = 90000;       // a video preview is made with ffmpeg on the Pi first
const THUMB_MAX_BYTES = 1 << 20;   // = maxThumbBytes in rtc-service/thumbs.go
const MEDIA_MAX_BYTES = 200 << 20; // = maxMediaGetBytes in rtc-service/remote.go
const MEDIA_CHUNK_TIMEOUT = 60000; // longest wait for the next piece of a full file

/** Error with a machine reason; `started` = file bytes had already been sent. */
export class RtcTransferError extends Error {
  constructor(reason, message, { started = false } = {}) {
    super(message || reason);
    this.name = 'RtcTransferError';
    this.reason = reason;
    this.started = started;
  }
}

const DEFAULT_TIMEOUTS = {
  hello: HELLO_TIMEOUT, accept: ACCEPT_TIMEOUT, ackStall: ACK_STALL_TIMEOUT, result: RESULT_TIMEOUT,
  ping: PING_INTERVAL, cancelGrace: 3000,
};

export class RtcUploadChannel {
  /**
   * @param {RTCDataChannel-like} dc  an OPEN, reliable, ordered channel
   * @param {{ timeouts?: object, maxFrame?: number, client?: string }} [opts]
   */
  constructor(dc, opts = {}) {
    this.dc = dc;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...(opts.timeouts || {}) };
    this.localMaxFrame = opts.maxFrame || MAX_FRAME;
    this.client = opts.client || 'web';
    this.maxFrame = this.localMaxFrame;
    this.hello = null;
    this.closed = false;
    this.closeReason = null;
    this.active = null;          // the running transfer
    this.nextXfer = 0;
    this.waiters = new Set();
    this.missedPongs = 0;
    this.pingN = 0;
    this.queued = 0;             // bytes handed to dc.send (drained = queued - dc.bufferedAmount)
    this.drainMark = 0;
    this.lanes = [];             // extra channels carrying DATA frames (see addLane)
    this.laneDrained = 0;        // bytes that left on lanes that are gone
    this.laneWaits = new Map();  // lane number -> pending lane-offer
    this.requests = new Map();   // Media-page request id -> pending preview / file / freeze
    this.reqSeq = 0;
    this.helloMsg = null;

    try { dc.binaryType = 'arraybuffer'; } catch { /* mock */ }
    try { dc.bufferedAmountLowThreshold = BUFFER_LOW; } catch { /* mock */ }
    this._onMessage = (e) => this._receive(e.data);
    this._onClose = () => this._lost('connection-lost', 'The direct connection to the display closed.');
    this._onLow = () => this._wake();
    dc.addEventListener('message', this._onMessage);
    dc.addEventListener('close', this._onClose);
    dc.addEventListener('error', this._onClose);
    dc.addEventListener('bufferedamountlow', this._onLow);
    this.pinger = setInterval(() => this._ping(), this.timeouts.ping);
    this.pinger?.unref?.(); // Node (tests): never keeps the process alive; browsers return a number
  }

  // ---- connection-level -------------------------------------------------------------

  /**
   * Send our HELLO and wait for the Pi's. Verifies device id, session id and session proof.
   * @returns {Promise<object>} the Pi's hello
   */
  async handshake({ deviceId, sessionId, proofHash, sha256Hex }) {
    this._send(encodeCtrl({ t: 'hello', proto: RTC_PROTOCOL, sessionId, client: this.client, maxFrame: this.localMaxFrame }));
    await this._waitFor(() => this.helloMsg, this.timeouts.hello, 'hello-timeout', 'The display did not identify itself in time.');
    const check = await checkPiHello(this.helloMsg, { deviceId, sessionId, proofHash, sha256Hex });
    if (!check.ok) {
      this._fatal(check.reason === 'wrong-device' ? 'session-mismatch' : check.reason, check.message);
      throw new RtcTransferError(check.reason, check.message);
    }
    this.hello = check.hello;
    this.maxFrame = negotiateFrame(this.localMaxFrame, this.hello.maxFrame);
    return this.hello;
  }

  // ---- lanes: extra peer connections for one striped file (display service 1.0.3+) ------------

  /** Channels the display accepts per session (1 = no lanes: an older display). */
  laneCapacity() {
    const n = this.helloMsg?.lanes;
    return Number.isInteger(n) && n >= 1 && n <= 16 ? n : 1;
  }

  /** Send a lane offer over this (authenticated) channel; resolves with the display's answer SDP. */
  requestLane(n, sdp, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new RtcTransferError('connection-lost', 'closed')); return; }
      const timer = setTimeout(() => { this.laneWaits.delete(n); reject(new RtcTransferError('lane-timeout', 'The display did not answer the lane offer.')); }, timeoutMs);
      this.laneWaits.set(n, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        this._send(encodeCtrl({ t: 'lane-offer', lane: n, sdp }));
      } catch (err) {
        this.laneWaits.get(n)?.reject(err);
        this.laneWaits.delete(n);
      }
    });
  }

  // ---- Media page over the connection: previews (service 1.0.4+, §6.6b), full files and Freeze
  //      (1.0.5+, §6.6c). Older displays ignore these messages, so each is used only when the
  //      display's hello announces it.

  /** Does the display send previews over this connection? */
  supportsThumbs() {
    return this.helloMsg?.thumbs === true;
  }

  /** Does the display send full files and take Freeze over this connection? */
  supportsMedia() {
    return this.helloMsg?.media === true && this.helloMsg?.freeze === true;
  }

  /**
   * The display's small JPEG preview of media file `name` (the same one same-Wi-Fi previews use).
   * Rejects with RtcTransferError: not-found | unavailable | busy | too-large | thumb-timeout | connection reasons.
   */
  getThumb(name, timeoutMs = THUMB_TIMEOUT) {
    if (!this.closed && !this.supportsThumbs()) return Promise.reject(new RtcTransferError('thumbs-unsupported', 'This display does not send previews yet.'));
    return this._download('thumb', { t: 'thumb-get', name }, { timeoutMs, maxBytes: THUMB_MAX_BYTES, mimeOk: (m) => m === 'image/jpeg' });
  }

  /**
   * The full media file `name` (preview window), as a Blob of the display's own type.
   * onProgress(received, total); signal aborts (the display stops sending).
   */
  getMedia(name, { onProgress, signal, timeoutMs = MEDIA_CHUNK_TIMEOUT } = {}) {
    if (!this.closed && !this.supportsMedia()) return Promise.reject(new RtcTransferError('media-unsupported', 'This display does not send files over the internet yet.'));
    return this._download('media', { t: 'media-get', name }, {
      timeoutMs, maxBytes: MEDIA_MAX_BYTES, onProgress, signal, mimeOk: (m) => /^(image|video)\/[a-z0-9.+-]{1,60}$/.test(m),
    });
  }

  /**
   * Freeze over the connection: without `set`, what the display is frozen on; with `set`, freeze it
   * on `file` (null = unfreeze). → { ok, file } | { ok:false, error }
   */
  freeze({ set = false, file = null } = {}, timeoutMs = 20000) {
    if (!this.closed && !this.supportsMedia()) return Promise.reject(new RtcTransferError('media-unsupported', 'This display does not take Freeze over the internet yet.'));
    return this._ask('freeze', set ? { t: 'freeze-set', file: file || null } : { t: 'freeze-get' }, timeoutMs);
  }

  /**
   * Delete media files from the display (service 1.0.6+, §6.6d; at most 50 names per call).
   * → { ok, deleted: [names], failed: [{ name, error }] } | { ok:false, error }
   */
  deleteFiles(names, timeoutMs = 20000) {
    if (!this.closed && this.helloMsg?.delete !== true) return Promise.reject(new RtcTransferError('delete-unsupported', 'This display does not delete over the internet connection yet.'));
    return this._ask('delete', { t: 'delete', files: names }, timeoutMs);
  }

  /** One request with one answer (of type `kind`). */
  _ask(kind, msg, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new RtcTransferError(this.closeReason?.reason || 'connection-lost', 'closed')); return; }
      this.reqSeq += 1;
      const id = this.reqSeq;
      const w = { kind };
      const done = (fn, v) => { clearTimeout(w.timer); this.requests.delete(id); fn(v); };
      w.resolve = (v) => done(resolve, v);
      w.reject = (e) => done(reject, e);
      w.timer = setTimeout(() => w.reject(new RtcTransferError(`${kind}-timeout`, 'The display did not answer in time.')), timeoutMs);
      this.requests.set(id, w);
      try {
        this._send(encodeCtrl({ ...msg, id }));
      } catch (err) {
        w.reject(err instanceof RtcTransferError ? err : new RtcTransferError('connection-lost', err?.message));
      }
    });
  }

  _download(kind, msg, { timeoutMs, maxBytes, mimeOk, onProgress, signal }) {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new RtcTransferError(this.closeReason?.reason || 'connection-lost', 'closed')); return; }
      if (signal?.aborted) { reject(new RtcTransferError('cancelled', 'Cancelled.')); return; }
      this.reqSeq += 1;
      const id = this.reqSeq;
      const w = { kind, parts: [], got: 0, size: -1, mime: null, maxBytes, mimeOk, onProgress };
      const onAbort = () => {
        try { this._send(encodeCtrl({ t: `${kind}-cancel`, id })); } catch { /* closed */ }
        w.reject(new RtcTransferError('cancelled', 'Cancelled.'));
      };
      const done = (fn, v) => { clearTimeout(w.timer); signal?.removeEventListener('abort', onAbort); this.requests.delete(id); fn(v); };
      w.resolve = (v) => done(resolve, v);
      w.reject = (e) => done(reject, e);
      w.arm = () => {
        clearTimeout(w.timer);
        w.timer = setTimeout(() => w.reject(new RtcTransferError(`${kind}-timeout`, 'The display did not send the file in time.')), timeoutMs);
      };
      w.arm();
      signal?.addEventListener('abort', onAbort);
      this.requests.set(id, w);
      try {
        this._send(encodeCtrl({ ...msg, id }));
      } catch (err) {
        w.reject(err instanceof RtcTransferError ? err : new RtcTransferError('connection-lost', err?.message));
      }
    });
  }

  _onReply(m) {
    const w = this.requests.get(m.id);
    if (!w || w.kind !== m.t) return; // finished, cancelled or timed out already
    if (m.t === 'freeze') {
      w.resolve(m.ok === true
        ? { ok: true, file: typeof m.file === 'string' && m.file ? m.file : null }
        : { ok: false, error: typeof m.error === 'string' ? m.error.slice(0, 300) : 'The display could not change Freeze.' });
      return;
    }
    if (m.t === 'delete') {
      w.resolve(m.ok === true && Array.isArray(m.deleted)
        ? { ok: true, deleted: m.deleted.filter((n) => typeof n === 'string'),
          failed: (Array.isArray(m.failed) ? m.failed : []).filter((f) => typeof f?.name === 'string').map((f) => ({ name: f.name, error: String(f.error || 'The display could not delete it.').slice(0, 200) })) }
        : { ok: false, error: typeof m.error === 'string' ? m.error.slice(0, 300) : 'The display could not delete the files.' });
      return;
    }
    if (m.ok === false) {
      w.reject(new RtcTransferError(typeof m.reason === 'string' ? m.reason.slice(0, 40) : 'unavailable', 'The display could not send this file.'));
      return;
    }
    const bad = () => w.reject(new RtcTransferError('protocol', 'The display sent a damaged file.'));
    const n = Math.ceil(m.size / 12288);
    if (!Number.isInteger(m.i) || !Number.isInteger(m.n) || m.n < 1 || m.n !== n || m.i !== w.parts.length
      || !Number.isInteger(m.size) || m.size < 1 || m.size > w.maxBytes || (w.size >= 0 && m.size !== w.size)
      || typeof m.mime !== 'string' || !w.mimeOk(m.mime) || (w.mime && m.mime !== w.mime) || typeof m.data !== 'string') { bad(); return; }
    let bytes;
    try {
      const bin = atob(m.data);
      bytes = new Uint8Array(bin.length);
      for (let k = 0; k < bin.length; k += 1) bytes[k] = bin.charCodeAt(k);
    } catch { bad(); return; }
    w.size = m.size;
    w.mime = m.mime;
    w.got += bytes.length;
    w.parts.push(bytes);
    if (w.got > w.size) { bad(); return; }
    w.onProgress?.(w.got, w.size);
    if (m.i < m.n - 1) { w.arm(); return; }
    if (w.got !== w.size) { bad(); return; }
    w.resolve(new Blob(w.parts, { type: w.mime }));
  }

  /** Use an OPEN lane DataChannel for DATA frames from now on (also in the middle of a file). */
  addLane(dc) {
    if (this.closed || dc.readyState !== 'open') {
      try { dc.close(); } catch { /* ignore */ }
      return false;
    }
    const lane = { dc, queued: 0, seqs: [], dead: false };
    try { dc.binaryType = 'arraybuffer'; } catch { /* mock */ }
    try { dc.bufferedAmountLowThreshold = BUFFER_LOW; } catch { /* mock */ }
    lane.onLow = () => this._wake();
    lane.onClose = () => this._laneLost(lane);
    dc.addEventListener('bufferedamountlow', lane.onLow);
    dc.addEventListener('close', lane.onClose);
    dc.addEventListener('error', lane.onClose);
    this.lanes.push(lane);
    this._wake();
    return true;
  }

  openLanes() { return this.lanes.length; }

  /** A lane closed: its frames of the running file are presumed lost and sent again elsewhere. */
  _laneLost(lane) {
    if (lane.dead) return;
    lane.dead = true;
    lane.dc.removeEventListener('bufferedamountlow', lane.onLow);
    lane.dc.removeEventListener('close', lane.onClose);
    lane.dc.removeEventListener('error', lane.onClose);
    this.laneDrained += lane.queued - (Number(lane.dc.bufferedAmount) || 0);
    try { lane.dc.close(); } catch { /* ignore */ }
    this.lanes = this.lanes.filter((l) => l !== lane);
    const tr = this.active;
    if (tr?.striped && lane.xfer === tr.xfer) {
      for (const seq of lane.seqs) {
        tr.resend.push(seq);
        tr.sent -= tr.frameLen(seq);
      }
    }
    lane.seqs = [];
    this._wake();
  }

  /**
   * The least-loaded open channel with room in its buffer: null = the main channel, a lane object,
   * or undefined when every channel is full.
   */
  _pickChannel() {
    let pick;
    let best = Infinity;
    if (this.dc.readyState === 'open' && this.dc.bufferedAmount <= BUFFER_HIGH) {
      pick = null;
      best = this.dc.bufferedAmount;
    }
    for (const lane of this.lanes) {
      const a = lane.dc.bufferedAmount;
      if (lane.dc.readyState === 'open' && a <= BUFFER_HIGH && a < best) {
        pick = lane;
        best = a;
      }
    }
    return pick;
  }

  close(reason = 'done') {
    if (this.closed) return;
    try { this._send(encodeCtrl({ t: 'bye', reason })); } catch { /* already closed */ }
    this._lost('closed', 'Closed.');
  }

  _send(frame) {
    if (this.closed || this.dc.readyState !== 'open') throw new RtcTransferError('connection-lost', 'The direct connection to the display is closed.');
    this.dc.send(frame);
    this.queued += frame.byteLength ?? frame.length ?? 0;
  }

  /**
   * Bytes that have left the browser. The DataChannel only drains when the display's SCTP stack
   * confirms receipt, so progress here proves the display is alive even while its pongs and acks
   * still wait behind the file data on a slow (mobile) link.
   */
  _drained() {
    let n = this.queued - (Number(this.dc.bufferedAmount) || 0) + this.laneDrained;
    for (const l of this.lanes) n += l.queued - (Number(l.dc.bufferedAmount) || 0);
    return n;
  }

  _ping() {
    if (this.closed) return;
    const drained = this._drained();
    if (drained > this.drainMark) {
      this.drainMark = drained;
      this.missedPongs = 0;
    }
    if (this.missedPongs >= MAX_MISSED_PONGS) {
      this._lost('connection-lost', 'The display stopped answering over the direct connection.');
      return;
    }
    this.missedPongs += 1;
    try { this._send(encodeCtrl({ t: 'ping', n: (this.pingN += 1) })); } catch { /* close handler runs */ }
  }

  _fatal(reason, message) {
    try { this._send(encodeCtrl({ t: 'error', reason, message: String(message || '').slice(0, 200), fatal: true })); } catch { /* closed */ }
    this._lost(reason, message);
  }

  _lost(reason, message) {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = { reason, message };
    clearInterval(this.pinger);
    this.dc.removeEventListener('message', this._onMessage);
    this.dc.removeEventListener('close', this._onClose);
    this.dc.removeEventListener('error', this._onClose);
    this.dc.removeEventListener('bufferedamountlow', this._onLow);
    try { this.dc.close(); } catch { /* ignore */ }
    for (const lane of [...this.lanes]) this._laneLost(lane);
    for (const w of this.laneWaits.values()) w.reject(new RtcTransferError(reason, message));
    this.laneWaits.clear();
    for (const w of [...this.requests.values()]) w.reject(new RtcTransferError(reason, message));
    this._wake();
  }

  _receive(data) {
    if (this.closed) return;
    let f;
    try {
      f = decodeFrame(data, MAX_FRAME);
    } catch (err) {
      this._fatal(err instanceof FrameError ? err.reason : 'protocol', err.message);
      return;
    }
    if (f.type === 'data') { this._fatal('protocol', 'the display must not send DATA frames'); return; }
    const m = f.msg;
    this.missedPongs = 0; // any traffic proves the peer is alive
    if (f.xfer === 0) {
      switch (m.t) {
        case 'hello': if (!this.helloMsg) this.helloMsg = m; break;
        case 'ping': try { this._send(encodeCtrl({ t: 'pong', n: m.n })); } catch { /* closed */ } break;
        case 'pong': break;
        case 'lane-answer':
        case 'lane-refused': {
          const w = this.laneWaits.get(m.lane);
          if (!w) break;
          this.laneWaits.delete(m.lane);
          if (m.t === 'lane-answer' && typeof m.sdp === 'string') w.resolve(m.sdp);
          else w.reject(new RtcTransferError('lane-refused', 'The display refused the lane.'));
          break;
        }
        case 'thumb': case 'media': case 'freeze': case 'delete': this._onReply(m); break;
        case 'error': this._lost(typeof m.reason === 'string' ? m.reason.slice(0, 40) : 'protocol', 'The display reported a connection error.'); return;
        case 'bye': this._lost('connection-lost', 'The display closed the direct connection.'); return;
        default: break; // unknown connection-level messages are ignored (forward compatible)
      }
      this._wake();
      return;
    }
    const tr = this.active;
    if (!tr || f.xfer !== tr.xfer) { this._wake(); return; } // a finished/stale transfer
    switch (m.t) {
      case 'file-accept':
        tr.accepted = true;
        if (Number.isInteger(m.window)) tr.window = Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, m.window));
        break;
      case 'file-reject':
        tr.error = new RtcTransferError(String(m.reason || 'rejected').slice(0, 40), typeof m.message === 'string' ? m.message.slice(0, 300) : '', { started: false });
        break;
      case 'ack':
        // striped: frames resent after a lane closed may arrive twice, so "sent" can lag behind
        if (!Number.isSafeInteger(m.received) || m.received < tr.acked || m.received > (tr.striped ? tr.size : tr.sent)) {
          this._fatal('protocol', 'invalid ack');
          return;
        }
        tr.acked = m.received;
        tr.onProgress?.(tr.acked, tr.size);
        break;
      case 'status':
        tr.statusAt += 1;
        tr.onStatus?.(String(m.phase || ''));
        break;
      case 'result':
        tr.result = m;
        break;
      case 'error':
        tr.error = new RtcTransferError(String(m.reason || 'protocol').slice(0, 40), typeof m.message === 'string' ? m.message.slice(0, 300) : '', { started: tr.sent > 0 });
        if (m.fatal) { this._lost(tr.error.reason, tr.error.message); return; }
        break;
      default: break;
    }
    this._wake();
  }

  // ---- waiting ------------------------------------------------------------------------

  _wake() {
    for (const w of [...this.waiters]) w.check();
  }

  /** Resolve when cond() is truthy; reject on transfer error/result failure, lost channel, abort or timeout. */
  _waitFor(cond, timeoutMs, timeoutReason, timeoutMessage, { signal, tr } = {}) {
    return new Promise((resolve, reject) => {
      const w = {};
      const done = (fn, v) => {
        this.waiters.delete(w);
        clearTimeout(w.timer);
        signal?.removeEventListener('abort', w.check);
        fn(v);
      };
      w.check = () => {
        try {
          if (signal?.aborted) return done(reject, new RtcTransferError('cancelled', 'Cancelled.', { started: Boolean(tr?.sent) }));
          if (tr?.error) return done(reject, tr.error);
          if (tr?.result && tr.result.ok !== true && !tr.endSent) {
            return done(reject, new RtcTransferError(String(tr.result.reason || 'processing-failed').slice(0, 40), String(tr.result.message || '').slice(0, 300), { started: Boolean(tr.sent) }));
          }
          const v = cond();
          if (v) return done(resolve, v);
          if (this.closed) {
            return done(reject, new RtcTransferError(this.closeReason?.reason || 'connection-lost', this.closeReason?.message, { started: Boolean(tr?.sent) }));
          }
        } catch (err) {
          return done(reject, err);
        }
        return undefined;
      };
      w.timer = setTimeout(() => done(reject, new RtcTransferError(timeoutReason, timeoutMessage, { started: Boolean(tr?.sent) })), timeoutMs);
      signal?.addEventListener('abort', w.check);
      this.waiters.add(w);
      w.check();
    });
  }

  /**
   * _waitFor with the stall timeout counted from the last sign of progress: an ack, or bytes leaving
   * the browser. A slow link is never "stalled" while data still moves; a dead one is, after ackStall.
   */
  async _waitProgress(cond, message, { signal, tr }) {
    const stall = this.timeouts.ackStall;
    let drained = this._drained();
    let acked = tr.acked;
    let since = Date.now();
    for (;;) {
      try {
        return await this._waitFor(cond, Math.max(1, Math.min(stall, since + stall - Date.now())), 'transfer-stalled', message, { signal, tr });
      } catch (err) {
        if (err?.reason !== 'transfer-stalled') throw err;
        const nowDrained = this._drained();
        if (nowDrained > drained || tr.acked > acked) {
          drained = nowDrained;
          acked = tr.acked;
          since = Date.now();
          continue;
        }
        throw err;
      }
    }
  }

  // ---- file transfer ------------------------------------------------------------------

  /**
   * Send one file. Resolves { ok:true, savedAs, sha256, size } only after the Pi confirmed it saved
   * the file with the same SHA-256 and size. Rejects with RtcTransferError otherwise.
   * @param {Blob} file
   * @param {{ name:string, mime:string, sha256:string, onProgress?:(acked,total)=>void,
   *           onStatus?:(phase)=>void, signal?:AbortSignal }} meta
   */
  async sendFile(file, { name, mime, sha256, onProgress, onStatus, signal }) {
    if (!this.hello) throw new RtcTransferError('hello-required', 'The display has not identified itself.');
    if (this.active) throw new RtcTransferError('busy', 'Another file is being sent on this connection.');
    if (this.closed) throw new RtcTransferError(this.closeReason?.reason || 'connection-lost', this.closeReason?.message);
    const size = file.size;
    const tr = {
      xfer: (this.nextXfer += 1), size, sent: 0, acked: 0, seq: 0, accepted: false, endSent: false,
      window: Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, Number.isInteger(this.hello.window) ? this.hello.window : DEFAULT_WINDOW)),
      result: null, error: null, statusAt: 0, onProgress, onStatus,
      striped: this.laneCapacity() > 1, resend: [], frameLen: null,
    };
    this.active = tr;
    try {
      this._send(encodeCtrl({ t: 'file-start', name, size, mime, sha256, ...(tr.striped ? { striped: true } : {}) }, tr.xfer));
      if (tr.striped) {
        await this._waitFor(() => tr.accepted, this.timeouts.accept, 'accept-timeout', 'The display did not accept the file in time.', { signal, tr });
        await this._sendStriped(file, tr, signal);
        return this._verifyResult(tr, sha256, size);
      }
      await this._waitFor(() => tr.accepted, this.timeouts.accept, 'accept-timeout', 'The display did not accept the file in time.', { signal, tr });
      const per = dataBytesPerFrame(this.maxFrame);
      for (let off = 0; off < size; off += READ_SLICE) {
        const slice = new Uint8Array(await file.slice(off, Math.min(size, off + READ_SLICE)).arrayBuffer());
        for (let p = 0; p < slice.length; p += per) {
          const piece = slice.subarray(p, Math.min(slice.length, p + per));
          // application window: unacknowledged bytes stay ≤ window
          await this._waitProgress(() => tr.sent - tr.acked + piece.length <= tr.window,
            'The display stopped confirming received data.', { signal, tr });
          // DataChannel buffer
          await this._waitProgress(() => this.dc.bufferedAmount <= BUFFER_HIGH,
            'The connection to the display stopped sending.', { signal, tr });
          const last = tr.sent + piece.length === size;
          this._send(encodeData(tr.xfer, tr.seq, piece, last));
          tr.seq += 1;
          tr.sent += piece.length;
          if (last) tr.endSent = true;
        }
      }
      // wait for the result; each 'status' (verifying / processing) restarts the timer
      while (!tr.result) {
        const seenStatus = tr.statusAt;
        await this._waitFor(() => tr.result || tr.statusAt !== seenStatus, this.timeouts.result,
          'result-timeout', 'The display did not confirm that it saved the file.', { signal, tr });
      }
      return this._verifyResult(tr, sha256, size);
    } catch (err) {
      const e = err instanceof RtcTransferError ? err : new RtcTransferError('protocol', err?.message, { started: tr.sent > 0 });
      if (e.reason === 'cancelled' || e.reason.endsWith('-timeout') || e.reason === 'transfer-stalled') {
        try { this._send(encodeCtrl({ t: 'cancel', reason: e.reason }, tr.xfer)); } catch { /* closed */ }
      }
      e.started = tr.sent > 0;
      throw e;
    } finally {
      this.active = null;
    }
  }

  /**
   * Striped send: frame i (payload `per` bytes, the last one shorter) goes to the least-loaded
   * open channel; the display stores it at i × per. Lanes may join or close at any time; a closed
   * lane's frames are sent again (the display ignores a frame it already has).
   */
  async _sendStriped(file, tr, signal) {
    const { size } = tr;
    const per = dataBytesPerFrame(this.maxFrame);
    const frames = Math.ceil(size / per);
    tr.frameLen = (i) => Math.min(per, size - i * per);
    const perSlice = Math.max(1, Math.floor(READ_SLICE / per));
    let cache = null; // { first, bytes } frames first … first+perSlice-1
    const read = async (i) => {
      const first = Math.floor(i / perSlice) * perSlice;
      if (!cache || cache.first !== first) {
        if (i < (cache?.first ?? Infinity) && cache) { // a resend far behind: read just that frame
          return new Uint8Array(await file.slice(i * per, i * per + tr.frameLen(i)).arrayBuffer());
        }
        cache = { first, bytes: new Uint8Array(await file.slice(first * per, Math.min(size, (first + perSlice) * per)).arrayBuffer()) };
      }
      const off = (i - first) * per;
      return cache.bytes.subarray(off, off + tr.frameLen(i));
    };
    let next = 0;
    for (;;) {
      while (next < frames || tr.resend.length) {
        const i = tr.resend.length ? tr.resend.shift() : next++;
        const piece = await read(i);
        await this._waitProgress(() => tr.sent - tr.acked + piece.length <= tr.window,
          'The display stopped confirming received data.', { signal, tr });
        let lane;
        await this._waitProgress(() => (lane = this._pickChannel()) !== undefined,
          'The connection to the display stopped sending.', { signal, tr });
        const frame = encodeData(tr.xfer, i, piece, i === frames - 1);
        if (lane === null) {
          this._send(frame);
        } else {
          try {
            lane.dc.send(frame);
          } catch {
            this._laneLost(lane);
            tr.resend.push(i);
            continue;
          }
          lane.queued += frame.byteLength;
          if (lane.xfer !== tr.xfer) { lane.xfer = tr.xfer; lane.seqs = []; }
          lane.seqs.push(i);
        }
        tr.sent += piece.length;
      }
      tr.endSent = true;
      // wait for the result; each 'status' restarts the timer; a lane closing now means resending
      const seenStatus = tr.statusAt;
      await this._waitFor(() => tr.result || tr.statusAt !== seenStatus || tr.resend.length > 0, this.timeouts.result,
        'result-timeout', 'The display did not confirm that it saved the file.', { signal, tr });
      if (tr.result) return;
      if (tr.resend.length) tr.endSent = false;
    }
  }

  _verifyResult(tr, sha256, size) {
    const r = tr.result;
    if (r.ok !== true) {
      throw new RtcTransferError(String(r.reason || 'processing-failed').slice(0, 40), String(r.message || '').slice(0, 300), { started: true });
    }
    if (typeof r.savedAs !== 'string' || !SAVED_NAME_RX.test(r.savedAs) || r.savedAs.includes('..')) {
      throw new RtcTransferError('protocol', 'The display did not say which file it saved.', { started: true });
    }
    if (r.sha256 !== sha256) throw new RtcTransferError('checksum-mismatch', `The display saved "${r.savedAs}" but its checksum does not match.`, { started: true });
    if (r.size !== size) throw new RtcTransferError('size-mismatch', `The display saved "${r.savedAs}" but its size does not match.`, { started: true });
    return { ok: true, savedAs: r.savedAs, sha256: r.sha256, size: r.size };
  }
}
