// Local protocol simulator for the website-side WebRTC tests. NOT a real Raspberry Pi and NOT a
// real WebRTC stack: an in-memory, ordered, reliable message pipe stands in for the DataChannel,
// and PiSimulator implements the Pi side of "ns-upload/1" as docs/WEBRTC-REV4-CONTRACT.md §6
// specifies it. Passing tests here prove the browser code follows the contract; they say nothing
// about NAT traversal, Pion interoperability or the real Pi. Those need the hardware test (§12).
import crypto from 'node:crypto';
import {
  RTC_PROTOCOL, RTC_SERVICE, MAX_FRAME, encodeCtrl, decodeFrame, proofInput, MAX_FILE_BYTES, FrameError, dataBytesPerFrame,
} from '../../shared/rtcFrames.js';
import { mediaTypeOf } from '../../shared/mediaTypes.js';

// ---- in-memory DataChannel pair -------------------------------------------------------

class FakeChannel extends EventTarget {
  constructor(label, opts) {
    super();
    this.label = label;
    this.readyState = 'open';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this.binaryType = 'arraybuffer';
    this.peer = null;
    this.opts = opts;
    this.sentFrames = 0;
    this.maxBuffered = 0;
  }

  send(data) {
    if (this.readyState !== 'open') throw new Error('InvalidStateError: channel not open');
    const copy = Uint8Array.from(data instanceof Uint8Array ? data : new Uint8Array(data));
    if (copy.length > this.opts.maxMessage) throw new Error('OperationError: message too large');
    this.sentFrames += 1;
    this.bufferedAmount += copy.length;
    this.maxBuffered = Math.max(this.maxBuffered, this.bufferedAmount);
    this.totalSent = (this.totalSent || 0) + copy.length;
    // freezeAfterBytes: the link dies silently (nothing drains or arrives any more)
    if (this.opts.freezeAfterBytes != null && this.totalSent > this.opts.freezeAfterBytes) return;
    // bytesPerMs: one serial link of that speed: every frame queues behind the earlier ones (a slow 4G uplink)
    let delay = this.opts.drainDelayMs;
    if (this.opts.bytesPerMs) {
      const now = Date.now();
      this.busyUntil = Math.max(this.busyUntil || now, now) + copy.length / this.opts.bytesPerMs;
      delay = this.busyUntil - now;
    }
    setTimeout(() => {
      const before = this.bufferedAmount;
      this.bufferedAmount -= copy.length;
      if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
        this.dispatchEvent(new Event('bufferedamountlow'));
      }
      if (this.peer.readyState !== 'open') return;
      const ev = new Event('message');
      ev.data = copy.buffer;
      this.peer.dispatchEvent(ev);
    }, delay);
  }

  close() {
    for (const c of [this, this.peer]) {
      if (c.readyState === 'closed') continue;
      c.readyState = 'closed';
      setTimeout(() => c.dispatchEvent(new Event('close')), 0);
    }
  }
}

/**
 * Two connected channel ends: [browserEnd, piEnd]. drainDelayMs simulates a slow link (frames in
 * parallel); bytesPerMs a serial link of that speed; freezeAfterBytes a link that silently dies.
 */
export function channelPair({ drainDelayMs = 0, maxMessage = 262144, bytesPerMs = 0, freezeAfterBytes = null } = {}) {
  const a = new FakeChannel('ns-upload-1', { drainDelayMs, maxMessage, bytesPerMs, freezeAfterBytes });
  const b = new FakeChannel('ns-upload-1', { drainDelayMs, maxMessage, bytesPerMs });
  a.peer = b;
  b.peer = a;
  return [a, b];
}

// ---- Pi side of ns-upload/1 -------------------------------------------------------------

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/**
 * behaviour flags (all optional) to provoke failures:
 *   wrongDeviceId, badProof, noHello, wrongSession, rejectReason, noAcks, closeAfterBytes,
 *   corruptSha, wrongSize, processingFail, statusCount, refuseLanes
 * lanes > 1: announce lanes (display service 1.0.3) and accept striped files (frame i at i × per,
 * any order, duplicates ignored) on the main channel and on channels given to addLane().
 * thumbs { name: Uint8Array }: announce previews (service 1.0.4) and answer thumb-get in 12 KiB
 * base64 chunks like rtc-service/thumbs.go; other names → not-found.
 * media { name: { bytes, mime } }: announce media + freeze (service 1.0.5), answer media-get (stops
 * on media-cancel) and freeze-get / freeze-set (this.frozen).
 */
export class PiSimulator {
  constructor(channel, { deviceId, sessionId, proofNonce, freeBytes = 10 * 1024 ** 3, maxFileBytes = MAX_FILE_BYTES, window = 1024 * 1024, ackEvery = 256 * 1024,
    maxFrame = MAX_FRAME, existing = [], behaviour = {}, lanes = 1, thumbs = null, media = null, canDelete = false } = {}) {
    // contract §6.6: ack at least every window/2 bytes (otherwise a small window deadlocks)
    Object.assign(this, { channel, deviceId, sessionId, proofNonce, freeBytes, maxFileBytes, window, ackEvery: Math.min(ackEvery, Math.floor(window / 2)), maxFrame, behaviour });
    this.helloDone = false;
    this.cur = null;
    this.saved = [];
    this.names = new Set(existing);
    this.discarded = 0;
    this.errors = [];
    this.maxUnacked = 0;
    this.maxFrameSeen = 0;
    this.lanes = lanes;
    this.thumbs = thumbs;
    this.media = media;
    this.canDelete = canDelete; // service 1.0.6
    this.frozen = null;
    this.cancelled = new Set();
    this.mediaChunksSent = 0;
    this.thumbGets = [];
    this.laneFrames = [];  // DATA frames received per lane channel
    this.duplicates = 0;
    channel.addEventListener('message', (e) => this.receive(e.data));
  }

  send(msg, xfer = 0) {
    if (this.channel.readyState === 'open') this.channel.send(encodeCtrl(msg, xfer));
  }

  fatal(reason) {
    this.errors.push(reason);
    this.send({ t: 'error', reason, message: reason, fatal: true });
    this.channel.close();
  }

  receive(data) {
    let f;
    try {
      f = decodeFrame(data, this.maxFrame);
    } catch (err) {
      this.fatal(err instanceof FrameError ? err.reason : 'protocol');
      return;
    }
    this.maxFrameSeen = Math.max(this.maxFrameSeen, data.byteLength);
    if (f.type === 'ctrl' && f.xfer === 0) return this.connCtrl(f.msg);
    if (!this.helloDone) return this.fatal('hello-required');
    if (f.type === 'ctrl') return this.fileCtrl(f.xfer, f.msg);
    return this.data(f);
  }

  connCtrl(m) {
    if (m.t === 'hello') {
      if (m.proto !== RTC_PROTOCOL) return this.fatal('protocol');
      if (m.sessionId !== this.sessionId) return this.fatal('session-mismatch');
      if (this.behaviour.noHello) return undefined;
      this.helloDone = true;
      return this.send({
        t: 'hello', proto: RTC_PROTOCOL, service: RTC_SERVICE, version: 'sim-1.0.0',
        deviceId: this.behaviour.wrongDeviceId || this.deviceId,
        sessionId: this.behaviour.wrongSession || this.sessionId,
        proof: this.behaviour.badProof ? 'A'.repeat(43) : this.proofNonce,
        maxFrame: this.maxFrame, maxFileBytes: this.maxFileBytes, freeBytes: this.freeBytes, window: this.window,
        ...(this.lanes > 1 ? { lanes: this.lanes } : {}),
        ...(this.thumbs ? { thumbs: true } : {}),
        ...(this.media ? { media: true, freeze: true } : {}),
        ...(this.canDelete ? { delete: true } : {}),
      });
    }
    if (m.t === 'ping') return this.send({ t: 'pong', n: m.n });
    if (m.t === 'lane-offer') {
      if (this.lanes < 2 || this.behaviour.refuseLanes) return this.send({ t: 'lane-refused', lane: m.lane });
      return this.send({ t: 'lane-answer', lane: m.lane, sdp: `v=0 simulated answer for lane ${m.lane}` });
    }
    if (m.t === 'thumb-get' && this.thumbs) {
      this.thumbGets.push(m.name);
      const jpg = Object.hasOwn(this.thumbs, m.name) ? this.thumbs[m.name] : null;
      if (!jpg) return this.send({ t: 'thumb', id: m.id, ok: false, reason: 'not-found' });
      const CH = 12 * 1024;
      const n = Math.ceil(jpg.length / CH);
      for (let i = 0; i < n; i += 1) {
        const part = jpg.subarray(i * CH, (i + 1) * CH);
        this.send({ t: 'thumb', id: m.id, i, n, size: jpg.length, mime: 'image/jpeg', data: Buffer.from(part).toString('base64') });
      }
      return undefined;
    }
    if (m.t === 'media-get' && this.media) {
      const f = Object.hasOwn(this.media, m.name) ? this.media[m.name] : null;
      if (!f) return this.send({ t: 'media', id: m.id, ok: false, reason: 'not-found' });
      const CH = 12 * 1024;
      const n = Math.ceil(f.bytes.length / CH);
      let i = 0;
      const pump = () => { // asynchronous like the Pi, so a cancel can arrive mid-file
        for (let k = 0; k < 8 && i < n; k += 1, i += 1) {
          if (this.cancelled.has(m.id) || this.channel.readyState !== 'open') return;
          this.mediaChunksSent += 1;
          this.send({ t: 'media', id: m.id, i, n, size: f.bytes.length, mime: f.mime, data: Buffer.from(f.bytes.subarray(i * CH, (i + 1) * CH)).toString('base64') });
        }
        if (i < n) setTimeout(pump, 1);
      };
      pump();
      return undefined;
    }
    if (m.t === 'media-cancel') { this.cancelled.add(m.id); return undefined; }
    if ((m.t === 'freeze-get' || m.t === 'freeze-set') && this.media) {
      if (m.t === 'freeze-set') {
        if (m.file && !Object.hasOwn(this.media, m.file)) return this.send({ t: 'freeze', id: m.id, ok: false, error: `"${m.file}" is no longer on the display.` });
        this.frozen = m.file || null;
      }
      return this.send({ t: 'freeze', id: m.id, ok: true, file: this.frozen });
    }
    if (m.t === 'delete' && this.canDelete) {
      for (const f of m.files) delete this.media[f];
      return this.send({ t: 'delete', id: m.id, ok: true, deleted: m.files, failed: [] });
    }
    if (m.t === 'bye') return this.channel.close();
    return undefined;
  }

  fileCtrl(xfer, m) {
    if (m.t === 'file-start') {
      if (this.cur) return this.send({ t: 'file-reject', reason: 'busy' }, xfer);
      const type = mediaTypeOf(m.name);
      if (this.behaviour.rejectReason) return this.send({ t: 'file-reject', reason: this.behaviour.rejectReason, message: 'simulated' }, xfer);
      if (!type || typeof m.name !== 'string' || m.name.includes('/') || m.name.startsWith('.')) return this.send({ t: 'file-reject', reason: 'unsupported-type' }, xfer);
      if (!Number.isSafeInteger(m.size) || m.size < 1 || m.size > this.maxFileBytes) return this.send({ t: 'file-reject', reason: 'too-large' }, xfer);
      if (m.size > this.freeBytes) return this.send({ t: 'file-reject', reason: 'insufficient-storage' }, xfer);
      if (!/^[a-f0-9]{64}$/.test(String(m.sha256))) return this.send({ t: 'file-reject', reason: 'protocol' }, xfer);
      this.cur = { xfer, name: m.name, size: m.size, sha256: m.sha256, mime: m.mime, chunks: [], received: 0, acked: 0, seq: 0 };
      if (m.striped === true && this.lanes > 1) Object.assign(this.cur, { striped: true, per: dataBytesPerFrame(this.maxFrame), parts: new Map() });
      return this.send({ t: 'file-accept', window: this.window }, xfer);
    }
    if (m.t === 'cancel' && this.cur?.xfer === xfer) {
      this.cur = null;
      this.discarded += 1;
      return this.send({ t: 'result', ok: false, reason: 'cancelled' }, xfer);
    }
    return undefined;
  }

  /** A lane channel (the Pi end of a channelPair): DATA frames only, for the current striped file. */
  addLane(channel) {
    const i = this.laneFrames.push(0) - 1;
    channel.addEventListener('message', (e) => {
      const f = decodeFrame(e.data, this.maxFrame);
      if (f.type !== 'data') { this.errors.push('ctrl-on-lane'); channel.close(); return; }
      this.laneFrames[i] += 1;
      if (this.cur?.striped && f.xfer === this.cur.xfer) this.data(f);
    });
  }

  stripedData(f) {
    const c = this.cur;
    const frames = Math.ceil(c.size / c.per);
    const want = f.seq === frames - 1 ? c.size - f.seq * c.per : c.per;
    if (f.seq >= frames || f.bytes.length !== want) {
      this.errors.push('bad-sequence');
      this.cur = null;
      this.discarded += 1;
      return this.send({ t: 'result', ok: false, reason: 'bad-sequence' }, f.xfer);
    }
    if (c.parts.has(f.seq)) { this.duplicates += 1; return undefined; }
    c.parts.set(f.seq, Buffer.from(f.bytes));
    c.received += f.bytes.length;
    this.maxUnacked = Math.max(this.maxUnacked, c.received - c.acked);
    const done = c.received === c.size;
    if (!this.behaviour.noAcks && (c.received - c.acked >= this.ackEvery || done)) {
      c.acked = c.received;
      this.send({ t: 'ack', received: c.received }, f.xfer);
    }
    if (!done) return undefined;
    c.chunks = [...c.parts.keys()].sort((a, b) => a - b).map((k) => c.parts.get(k));
    return this.finish(c, f.xfer);
  }

  data(f) {
    const c = this.cur;
    if (!c || f.xfer !== c.xfer) return this.fatal('protocol');
    if (c.striped) return this.stripedData(f);
    if (f.seq !== c.seq) {
      this.errors.push('bad-sequence');
      this.cur = null;
      this.discarded += 1;
      return this.send({ t: 'result', ok: false, reason: 'bad-sequence' }, f.xfer);
    }
    c.seq += 1;
    c.chunks.push(Buffer.from(f.bytes));
    c.received += f.bytes.length;
    this.maxUnacked = Math.max(this.maxUnacked, c.received - c.acked);
    if (c.received > c.size) {
      this.cur = null;
      this.discarded += 1;
      return this.send({ t: 'result', ok: false, reason: 'size-mismatch' }, f.xfer);
    }
    if (this.behaviour.closeAfterBytes && c.received >= this.behaviour.closeAfterBytes) {
      this.cur = null;
      this.discarded += 1;
      this.channel.close();
      return undefined;
    }
    if (!this.behaviour.noAcks && (c.received - c.acked >= this.ackEvery || f.end)) {
      c.acked = c.received;
      this.send({ t: 'ack', received: c.received }, f.xfer);
    }
    if (!f.end) return undefined;
    return this.finish(c, f.xfer);
  }

  finish(c, xfer) {
    const f = { xfer };
    this.cur = null;
    const bytes = Buffer.concat(c.chunks);
    if (bytes.length !== c.size) { this.discarded += 1; return this.send({ t: 'result', ok: false, reason: 'size-mismatch' }, f.xfer); }
    for (let i = 0; i < (this.behaviour.statusCount ?? 2); i += 1) this.send({ t: 'status', phase: i ? 'processing' : 'verifying' }, f.xfer);
    const got = sha(bytes);
    if (got !== c.sha256) { this.discarded += 1; return this.send({ t: 'result', ok: false, reason: 'checksum-mismatch' }, f.xfer); }
    if (this.behaviour.processingFail) { this.discarded += 1; return this.send({ t: 'result', ok: false, reason: 'processing-failed', message: 'disk full' }, f.xfer); }
    // like Flask's /api/upload: never overwrite, add a numeric suffix
    let savedAs = c.name;
    for (let n = 1; this.names.has(savedAs); n += 1) savedAs = c.name.replace(/(\.[^.]+)$/, `_${n}$1`);
    this.names.add(savedAs);
    this.freeBytes -= c.size;
    this.saved.push({ name: savedAs, size: c.size, sha256: got, bytes });
    return this.send({
      t: 'result', ok: true, savedAs,
      sha256: this.behaviour.corruptSha ? '0'.repeat(64) : got,
      size: this.behaviour.wrongSize ? c.size + 1 : c.size,
    }, f.xfer);
  }
}

// ---- RTCPeerConnection mock + fake signaling (for src/api/p2pUploader.js) ----------------

export const FAKE_OFFER = [
  'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
  'a=candidate:1 1 udp 2122260223 a1b2c3d4.local 54321 typ host',
  'a=candidate:2 1 udp 1686052607 203.0.113.7 54321 typ srflx raddr 0.0.0.0 rport 0',
  'a=ice-ufrag:abcd', 'a=ice-pwd:abcdefghijklmnopqrstuvwx',
  `a=fingerprint:sha-256 ${Array(32).fill('AB').join(':')}`, 'a=setup:actpass', 'a=mid:0', 'a=sctp-port:5000', '',
].join('\r\n');

/**
 * A fake website signaling server + RTCPeerConnection mock wired to PiSimulators.
 * pis: { [deviceId]: { behaviour, freeBytes, iceFails, noAnswer, simOpts } }
 */
export function fakeWorld(pis = {}) {
  const sessions = new Map();
  const reports = [];
  const sims = [];
  const peers = [];

  const createRtcSession = async (deviceId, sdp) => {
    if (!/a=candidate:/.test(sdp)) throw Object.assign(new Error('bad sdp'), { reason: 'bad-sdp' });
    const id = crypto.randomUUID();
    const nonce = crypto.randomBytes(32).toString('base64url');
    const s = {
      id, deviceId, state: 'offered', proofHash: sha(proofInput(id, nonce)), nonce,
      limits: { maxFileBytes: MAX_FILE_BYTES, maxFiles: 100 }, expiresAt: Date.now() + 90000,
    };
    sessions.set(id, s);
    // the "Pi" answers on its next poll unless told not to
    if (!pis[deviceId]?.noAnswer) setTimeout(() => { s.state = 'answered'; s.answerSdp = `v=0\r\na=x-session:${id}\r\n`; }, 5);
    return { session: { ...s, nonce: undefined } };
  };
  const getRtcSession = async (id) => {
    const s = sessions.get(id);
    if (s.state === 'offered' && Date.now() > s.expiresAt) s.state = 'expired';
    await new Promise((r) => setTimeout(r, 2));
    return { ...s, nonce: undefined };
  };

  class MockPC extends EventTarget {
    constructor(cfg) {
      super();
      this.cfg = cfg;
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.iceGatheringState = 'new';
      peers.push(this);
    }
    createDataChannel(label, opts) {
      this.label = label;
      this.dcOpts = opts;
      [this.local, this.remote] = channelPair({ drainDelayMs: 0 });
      this.local.readyState = 'connecting';
      this.local.label = label;
      return this.local;
    }
    async createOffer() { return { type: 'offer', sdp: FAKE_OFFER }; }
    async setLocalDescription(d) {
      this.localDescription = d;
      this.iceGatheringState = 'gathering';
      setTimeout(() => { this.iceGatheringState = 'complete'; this.dispatchEvent(new Event('icegatheringstatechange')); }, 2);
    }
    async setRemoteDescription(d) {
      const lane = /simulated answer for lane (\d+)/.exec(d.sdp);
      if (lane) { // a lane answered over the main channel: connect it to that display's simulator
        const sim = sims.at(-1);
        setTimeout(() => {
          this.connectionState = 'connected';
          sim.addLane(this.remote);
          this.local.readyState = 'open';
          this.local.dispatchEvent(new Event('open'));
        }, 3);
        return;
      }
      const id = /a=x-session:(\S+)/.exec(d.sdp)?.[1];
      const s = sessions.get(id);
      const cfg = pis[s.deviceId] || {};
      setTimeout(() => {
        if (cfg.iceFails) {
          this.iceConnectionState = 'failed';
          this.connectionState = 'failed';
          this.dispatchEvent(new Event('iceconnectionstatechange'));
          this.dispatchEvent(new Event('connectionstatechange'));
          return;
        }
        this.connectionState = 'connected';
        sims.push(new PiSimulator(this.remote, {
          deviceId: s.deviceId, sessionId: s.id, proofNonce: s.nonce, behaviour: cfg.behaviour || {}, freeBytes: cfg.freeBytes, ...(cfg.simOpts || {}),
        }));
        this.local.readyState = 'open';
        this.local.dispatchEvent(new Event('open'));
      }, 3);
    }
    async getStats() {
      return new Map([
        ['T', { type: 'transport', selectedCandidatePairId: 'P' }],
        ['P', { type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R', state: 'succeeded' }],
        ['L', { type: 'local-candidate', candidateType: 'srflx' }],
        ['R', { type: 'remote-candidate', candidateType: 'srflx' }],
      ]);
    }
    close() {
      this.connectionState = 'closed';
      try { this.local?.close(); } catch { /* ignore */ }
    }
  }

  return {
    sessions, reports, sims, peers, MockPC,
    deps: {
      RTCPeerConnection: MockPC, createRtcSession, getRtcSession,
      reportRtcSession: async (id, r) => { reports.push({ id, ...r }); },
      cancelRtcSession: async (id) => { reports.push({ id, state: 'cancel' }); },
      getP2PConfig: () => ({ enabled: true, iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }),
      fileChecksum: async (file) => sha(Buffer.from(await file.arrayBuffer())),
      answerWaitS: 0,
    },
  };
}
