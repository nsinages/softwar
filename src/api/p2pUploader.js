// =============================================
// N Signage — remote upload over WebRTC (Transport B: display on a DIFFERENT network)
//
//   this browser ──SDP offer/answer only──► N-Signage website ◄──── display's WebRTC service (REV5)
//   this browser ◄═══ STUN: public address discovery only, never data ═══► public STUN servers
//   this browser ════ encrypted DataChannel (DTLS), UDP hole punching ═════► display ─► its own /api/upload
//
// No TURN, no relay, no cloud storage: if a direct connection cannot be made (strict NAT/CGNAT,
// UDP blocked) the upload fails with a clear message and nothing is sent anywhere else.
// Connections are made on demand when the customer presses Upload, reused for the next files of
// the same deployment, and closed when the deployment ends or after IDLE_CLOSE_MS.
//
// Same result shape as transferApi.sendFileDirect, so the Upload page shows progress, cancel,
// retry and "verified" exactly as before. Success ONLY after the display's authenticated
// acknowledgement that it saved the file with the same SHA-256 and size.
// =============================================
// This module has NO app imports (explicit .js paths, everything app-specific injected) so the Node
// tests run it unchanged against an RTCPeerConnection mock and the local Pi simulator. The app
// wiring (website signaling, device config, checksum cache) is in ./p2pUpload.js.
import { RtcUploadChannel, RtcTransferError } from '../../shared/rtcTransport.js';
import { RTC_CHANNEL_LABEL, RTC_LANE_LABEL, MAX_LANES, MAX_FILE_BYTES } from '../../shared/rtcFrames.js';
import { mediaTypeOf, safeMediaName } from '../../shared/mediaTypes.js';

export const GATHER_TIMEOUT_MS = 5000;
export const CONNECT_TIMEOUT_MS = 20000;
export const IDLE_CLOSE_MS = 45000;
export const MAX_PEERS = 3;
const ANSWER_WAIT_S = 8;

const GENERIC_DIRECT_FAIL = 'Unable to establish a direct connection to this display. The network may restrict peer-to-peer communication. Try another network or upload using the same Wi-Fi as the display.';
export const UNSUPPORTED_TEXT = 'This display does not support remote uploads yet. Please update the display software or connect to the same Wi-Fi network.';

/** Customer-facing text for every failure reason (signaling, connection, protocol, display). */
export const P2P_TEXT = {
  'p2p-unsupported': UNSUPPORTED_TEXT,
  'p2p-disabled': 'Remote uploads are not available. Connect this phone or computer to the same Wi-Fi as the display.',
  'display-offline': 'The display is offline, so the file cannot be sent now. Nothing was uploaded. Try again when the display is online.',
  'device-not-verified': 'This display is saved in your account but not connected yet, so files cannot be sent to it. Add it with Find IP first.',
  'browser-unsupported': 'This browser cannot make direct connections (WebRTC). Use a current version of Chrome, Edge, Firefox or Safari, or upload on the same Wi-Fi as the display.',
  'ice-gathering-failed': GENERIC_DIRECT_FAIL,
  'nat-traversal-failed': GENERIC_DIRECT_FAIL,
  'connect-timeout': GENERIC_DIRECT_FAIL,
  'bad-sdp': GENERIC_DIRECT_FAIL,
  'answer-timeout': 'The display did not answer the connection request in time (it may be offline, restarting or busy). Nothing was uploaded. Try again in a moment.',
  'session-expired': 'The display did not answer the connection request in time (it may be offline, restarting or busy). Nothing was uploaded. Try again in a moment.',
  'pi-refused': 'The display refused the connection request. Nothing was uploaded.',
  'too-many-sessions': 'A connection to this display is already being set up. Wait a moment and try again.',
  'rate-limited': 'Too many connection attempts. Please wait a minute and try again.',
  'signaling-timeout': 'The N-Signage website did not answer in time. Check your internet connection and try again.',
  'network': 'Could not reach the N-Signage website. Check your internet connection and try again.',
  'hello-timeout': 'The display did not identify itself over the direct connection. Nothing was uploaded.',
  'wrong-device': 'Security check failed: the device that answered is not this display. Nothing was uploaded.',
  'session-mismatch': 'Security check failed: the display answered for another connection. Nothing was uploaded.',
  'unsupported-type': 'The display does not accept this file type.',
  'invalid-name': 'The display refused the file name. Rename the file (letters, numbers, spaces, - and _) and try again.',
  'too-large': 'This display still has the older software, which accepts files up to 499 MB. Update the display software to send larger files.',
  'insufficient-storage': 'The display does not have enough free storage for this file. Delete some media on the display and try again.',
  'busy': 'The display is busy receiving another file. Try again in a moment.',
  'quota-exceeded': 'This connection has reached its file limit. Press Upload again to continue.',
  'checksum-mismatch': 'The file arrived damaged on the display (checksum mismatch), so it was not added. Send it again.',
  'size-mismatch': 'The file arrived incomplete on the display, so it was not added. Send it again.',
  'processing-failed': 'The display received the file but could not save it.',
  'pi-api-unreachable': 'The display received the file but its media service did not respond, so it was not saved.',
  'accept-timeout': 'The display did not accept the file in time. Nothing was saved.',
  'transfer-stalled': 'The transfer to the display stopped making progress. The display discards incomplete files: send it again.',
  'result-timeout': 'The display did not confirm that it saved the file. Check its media list before sending again.',
  'connection-lost': 'The direct connection to the display was lost. The display discards incomplete files: send it again.',
  'bad-sequence': 'The transfer was damaged on the way to the display. Send it again.',
  'protocol': 'The display answered with an unexpected message. Update the display software and try again.',
};

const reasonText = (reason, fallback) => P2P_TEXT[reason] || fallback || 'Remote upload failed.';
const CONNECTION_LEVEL = new Set(['connection-lost', 'hello-timeout', 'wrong-device', 'session-mismatch', 'protocol', 'bad-frame', 'unknown-type', 'internal', 'transfer-stalled', 'result-timeout', 'closed']);

export async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

class P2PError extends Error {
  constructor(reason, message) {
    super(message || reasonText(reason));
    this.reason = reason;
  }
}

const abortError = () => new P2PError('cancelled', 'Cancelled.');

function waitEvent(target, ev, cond, timeoutMs, timeoutReason, signal) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => {
      clearTimeout(timer);
      target.removeEventListener(ev, check);
      signal?.removeEventListener('abort', onAbort);
      fn(v);
    };
    const onAbort = () => done(reject, abortError());
    function check() {
      try {
        const r = cond();
        if (r === true) done(resolve);
        else if (r instanceof Error) done(reject, r);
      } catch (e) { done(reject, e); }
    }
    const timer = setTimeout(() => done(reject, new P2PError(timeoutReason)), timeoutMs);
    target.addEventListener(ev, check);
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) onAbort(); else check();
  });
}

/** Resolve when the DataChannel opens; reject as soon as ICE / the peer connection fails, or on timeout. */
function waitOpen(pc, dc, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const events = [[dc, 'open'], [dc, 'close'], [pc, 'connectionstatechange'], [pc, 'iceconnectionstatechange']];
    const done = (fn, v) => {
      clearTimeout(timer);
      for (const [t, e] of events) t.removeEventListener(e, check);
      signal?.removeEventListener('abort', onAbort);
      fn(v);
    };
    const onAbort = () => done(reject, abortError());
    function check() {
      if (dc.readyState === 'open') done(resolve);
      else if (['failed', 'closed'].includes(pc.connectionState) || pc.iceConnectionState === 'failed' || dc.readyState === 'closed') {
        done(reject, new P2PError('nat-traversal-failed'));
      }
    }
    const timer = setTimeout(() => done(reject, new P2PError('connect-timeout')), timeoutMs);
    for (const [t, e] of events) t.addEventListener(e, check);
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) onAbort(); else check();
  });
}

/** Candidate TYPES of the selected pair (never addresses), for the success-rate telemetry. */
async function candidateTypes(pc) {
  try {
    const stats = await pc.getStats();
    let pair = null;
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
    });
    if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && (s.selected || s.nominated) && s.state === 'succeeded') pair = pair || s; });
    const type = (id) => {
      const t = id && stats.get(id)?.candidateType;
      return ['host', 'srflx', 'prflx', 'relay'].includes(t) ? t : 'unknown';
    };
    return pair ? { localCandidateType: type(pair.localCandidateId), remoteCandidateType: type(pair.remoteCandidateId) } : {};
  } catch {
    return {};
  }
}

/**
 * The uploader, with its dependencies injectable for the tests (an RTCPeerConnection mock and a
 * fake signaling server). The app uses the default instance below.
 */
export function createP2PUploader(deps = {}) {
  const d = {
    RTCPeerConnection: deps.RTCPeerConnection || globalThis.RTCPeerConnection,
    createRtcSession: deps.createRtcSession,
    getRtcSession: deps.getRtcSession,
    reportRtcSession: deps.reportRtcSession || (async () => {}),
    cancelRtcSession: deps.cancelRtcSession || (async () => {}),
    getP2PConfig: deps.getP2PConfig,
    fileChecksum: deps.fileChecksum,
    sha256Hex: deps.sha256Hex || sha256Hex,
    timeouts: { gather: GATHER_TIMEOUT_MS, connect: CONNECT_TIMEOUT_MS, idle: IDLE_CLOSE_MS, ...(deps.timeouts || {}) },
    channelTimeouts: deps.channelTimeouts,
    answerWaitS: deps.answerWaitS ?? ANSWER_WAIT_S,
    maxLanes: deps.maxLanes ?? MAX_LANES,
  };
  const pool = new Map();   // piDeviceId → Promise<Conn>

  function closeConn(conn, { report = 'completed', reason } = {}) {
    if (conn.closed) return;
    conn.closed = true;
    clearTimeout(conn.idleTimer);
    if (pool.get(conn.deviceId) === conn.promise) pool.delete(conn.deviceId);
    try { conn.ch?.close('done'); } catch { /* ignore */ }
    for (const lanePc of conn.lanePcs || []) { try { lanePc.close(); } catch { /* ignore */ } }
    try { conn.pc.close(); } catch { /* ignore */ }
    if (conn.session) {
      d.reportRtcSession(conn.session.id, report === 'completed' && conn.connected
        ? { state: 'completed', filesSaved: conn.files, bytesSaved: conn.bytes }
        : { state: 'failed', reason: reason || 'closed', filesSaved: conn.files, bytesSaved: conn.bytes });
    }
  }

  async function openConnection(device, { signal, onPhase }) {
    if (typeof d.RTCPeerConnection !== 'function') throw new P2PError('browser-unsupported');
    const cfg = d.getP2PConfig();
    const pc = new d.RTCPeerConnection({ iceServers: cfg.iceServers, iceTransportPolicy: 'all', bundlePolicy: 'max-bundle' });
    const conn = { deviceId: device.piDeviceId, pc, ch: null, session: null, files: 0, bytes: 0, closed: false, connected: false };
    try {
      const dc = pc.createDataChannel(RTC_CHANNEL_LABEL, { ordered: true });
      dc.binaryType = 'arraybuffer';
      await pc.setLocalDescription(await pc.createOffer());
      // Vanilla ICE: wait (bounded) until every candidate, including the STUN-discovered public one, is in the SDP
      await waitEvent(pc, 'icegatheringstatechange', () => pc.iceGatheringState === 'complete', d.timeouts.gather, 'gather-timeout', signal)
        .catch((e) => { if (e.reason !== 'gather-timeout') throw e; });
      const sdp = pc.localDescription?.sdp || '';
      if (!/^a=candidate:\S+ \d+ udp /im.test(sdp)) throw new P2PError('ice-gathering-failed');

      const created = await d.createRtcSession(device.piDeviceId, sdp, { signal });
      conn.session = created.session;
      onPhase?.('connecting');
      // Wait for the display's answer (the website holds each poll a few seconds)
      const deadline = Math.min(Date.now() + 120000, (conn.session.expiresAt || Date.now() + 90000) + 5000);
      let s = conn.session;
      while (['offered', 'delivered'].includes(s.state)) {
        if (signal?.aborted) throw abortError();
        if (Date.now() > deadline) throw new P2PError('answer-timeout');
        s = await d.getRtcSession(conn.session.id, { wait: d.answerWaitS, signal });
      }
      if (s.state !== 'answered' || !s.answerSdp) {
        throw new P2PError(s.state === 'expired' ? 'answer-timeout' : s.failureReason === 'pi-refused' || s.state === 'failed' ? 'pi-refused' : 'answer-timeout');
      }
      await pc.setRemoteDescription({ type: 'answer', sdp: s.answerSdp });
      // ICE connectivity checks + UDP hole punching + DTLS, bounded
      await waitOpen(pc, dc, d.timeouts.connect, signal);
      conn.ch = new RtcUploadChannel(dc, { client: 'web/1', timeouts: d.channelTimeouts });
      await conn.ch.handshake({ deviceId: device.piDeviceId, sessionId: conn.session.id, proofHash: conn.session.proofHash, sha256Hex: d.sha256Hex });
      conn.connected = true;
      d.reportRtcSession(conn.session.id, { state: 'connected', ...(await candidateTypes(pc)) });
      pc.addEventListener('connectionstatechange', () => {
        if (['failed', 'closed'].includes(pc.connectionState)) closeConn(conn, { report: 'failed', reason: 'connection-lost' });
      });
      return conn;
    } catch (err) {
      const reason = err?.reason || 'nat-traversal-failed';
      conn.closed = true;
      try { conn.ch?.close('failed'); } catch { /* ignore */ }
      try { pc.close(); } catch { /* ignore */ }
      if (conn.session) {
        if (reason === 'cancelled') d.cancelRtcSession(conn.session.id);
        else d.reportRtcSession(conn.session.id, { state: 'failed', reason: reason.slice(0, 40) });
      }
      throw err instanceof P2PError || err instanceof RtcTransferError ? err : new P2PError(reason, P2P_TEXT[reason] ? undefined : err?.message);
    }
  }

  /**
   * Extra connections ("lanes") to the same display, negotiated over the verified main channel (no
   * website request). One connection slows down hard on every packet a mobile network loses;
   * several share the link far better. Opened in the background: a file starts on the main
   * channel at once and lanes join as they open. A lane that fails is simply not used.
   */
  function startLanes(conn) {
    if (conn.lanesStarted) return;
    conn.lanesStarted = true;
    const want = Math.min(conn.ch.laneCapacity(), d.maxLanes);
    conn.lanePcs = [];
    for (let n = 1; n < want; n += 1) openLane(conn, n).catch(() => {});
  }

  async function openLane(conn, n) {
    const cfg = d.getP2PConfig();
    const pc = new d.RTCPeerConnection({ iceServers: cfg.iceServers, iceTransportPolicy: 'all', bundlePolicy: 'max-bundle' });
    conn.lanePcs.push(pc);
    try {
      const dc = pc.createDataChannel(RTC_LANE_LABEL, { ordered: true });
      dc.binaryType = 'arraybuffer';
      await pc.setLocalDescription(await pc.createOffer());
      await waitEvent(pc, 'icegatheringstatechange', () => pc.iceGatheringState === 'complete', d.timeouts.gather, 'gather-timeout')
        .catch((e) => { if (e.reason !== 'gather-timeout') throw e; });
      if (conn.closed) throw new P2PError('closed');
      const answer = await conn.ch.requestLane(n, pc.localDescription?.sdp || '');
      await pc.setRemoteDescription({ type: 'answer', sdp: answer });
      await waitOpen(pc, dc, d.timeouts.connect);
      if (conn.closed || !conn.ch.addLane(dc)) throw new P2PError('closed');
    } catch (err) {
      try { pc.close(); } catch { /* ignore */ }
      throw err;
    }
  }

  async function getConnection(device, opts) {
    const existing = pool.get(device.piDeviceId);
    if (existing) {
      const conn = await existing.catch(() => null);
      if (conn && !conn.closed && !conn.ch.closed) {
        clearTimeout(conn.idleTimer);
        return conn;
      }
      pool.delete(device.piDeviceId);
    }
    // Bounded number of peer connections per browser tab: close the least recently used one
    while (pool.size >= MAX_PEERS) {
      const [oldId, oldP] = pool.entries().next().value;
      pool.delete(oldId);
      oldP.then((c) => closeConn(c)).catch(() => {});
    }
    const promise = openConnection(device, opts);
    pool.set(device.piDeviceId, promise);
    try {
      const conn = await promise;
      conn.promise = promise;
      return conn;
    } catch (err) {
      if (pool.get(device.piDeviceId) === promise) pool.delete(device.piDeviceId);
      throw err;
    }
  }

  function scheduleIdleClose(conn) {
    clearTimeout(conn.idleTimer);
    if (conn.busy > 0) return; // a file or a preview is still on its way: the last one to end schedules it
    conn.idleTimer = setTimeout(() => closeConn(conn), d.timeouts.idle);
    conn.idleTimer?.unref?.(); // Node (tests) only
  }

  /**
   * Send one file to one display over WebRTC.
   * onUpdate({ phase, loaded, total, transfer, error }): checking | hashing | uploading | confirming | completed | failed | cancelled
   * @returns {Promise<{ok:boolean, phase:string, transfer?:object, error?:string, reason?:string, started?:boolean}>}
   */
  async function sendFileP2P(device, file, { onUpdate, signal } = {}) {
    const emit = (u) => onUpdate?.(u);
    let started = false;
    let conn = null;
    let busyConn = null;
    const release = () => { if (busyConn) { busyConn.busy -= 1; busyConn = null; } };
    try {
      emit({ phase: 'checking' });
      if (!p2pAvailableWith(d, device)) throw new P2PError(p2pUnavailableReasonWith(d, device));
      const type = mediaTypeOf(file.name);
      if (!type) throw new P2PError('unsupported-type');
      emit({ phase: 'hashing', loaded: 0, total: file.size });
      const sha256 = await d.fileChecksum(file, { signal, onProgress: (f) => emit({ phase: 'hashing', loaded: f * file.size, total: file.size }) });
      if (signal?.aborted) throw abortError();
      emit({ phase: 'checking' });
      conn = await getConnection(device, { signal });
      if (file.size > Math.min(conn.session.limits?.maxFileBytes || MAX_FILE_BYTES, conn.ch.hello?.maxFileBytes || MAX_FILE_BYTES)) throw new P2PError('too-large');
      if (conn.files >= (conn.session.limits?.maxFiles || Infinity)) {
        closeConn(conn);
        conn = await getConnection(device, { signal });
      }
      conn.busy = (conn.busy || 0) + 1;
      busyConn = conn;
      startLanes(conn);
      emit({ phase: 'uploading', loaded: 0, total: file.size });
      started = true;
      const r = await conn.ch.sendFile(file, {
        name: safeMediaName(file.name), mime: type.mime, sha256, signal,
        onProgress: (loaded, total) => emit({ phase: 'uploading', loaded, total }),
        onStatus: () => emit({ phase: 'confirming' }),
      });
      conn.files += 1;
      conn.bytes += file.size;
      release();
      scheduleIdleClose(conn);
      const transfer = { verified: true, savedAs: r.savedAs, state: 'completed', method: 'p2p' };
      emit({ phase: 'completed', transfer });
      return { ok: true, phase: 'completed', transfer };
    } catch (err) {
      const reason = err?.reason || 'protocol';
      const sent = Boolean(err?.started);
      release();
      if (conn) {
        if (CONNECTION_LEVEL.has(reason) || conn.ch?.closed) closeConn(conn, { report: 'failed', reason });
        else scheduleIdleClose(conn);
      }
      if (reason === 'cancelled' || signal?.aborted) {
        const error = sent || started ? 'Cancelled. The display discards the incomplete file.' : 'Cancelled. Nothing was sent.';
        emit({ phase: 'cancelled', error });
        return { ok: false, phase: 'cancelled', error, started: sent };
      }
      const detail = err instanceof RtcTransferError && err.message && ['processing-failed'].includes(reason) ? ` ${err.message}` : '';
      const error = reasonText(reason, err?.message) + detail;
      emit({ phase: 'failed', error });
      return { ok: false, phase: 'failed', error, reason, started: sent };
    }
  }

  /**
   * The display's small JPEG preview of media file `name` (Media page, display on another network),
   * over the same verified connection uploads use (reused, opened if needed). No lanes are opened
   * for previews.
   * @returns {Promise<Blob>}  rejects with P2PError / RtcTransferError (reason: thumbs-unsupported,
   *   not-found, … or a connection reason with its P2P_TEXT)
   */
  async function getThumbP2P(device, name, { signal } = {}) {
    return withConn(device, signal, (conn) => conn.ch.getThumb(name));
  }

  /** The full media file (preview window), over the same connection. onProgress(received, total). */
  async function getMediaP2P(device, name, { signal, onProgress } = {}) {
    return withConn(device, signal, (conn) => conn.ch.getMedia(name, { signal, onProgress }));
  }

  /** Freeze over the connection: { set, file } → { ok, file } | { ok:false, error } (see RtcUploadChannel.freeze). */
  async function freezeP2P(device, request = {}, { signal } = {}) {
    return withConn(device, signal, (conn) => conn.ch.freeze(request));
  }

  /**
   * Delete files (≤ 50) over the connection. An aborted signal stops it as long as the request was
   * not sent, so a connection that opens too late never deletes behind the caller's back.
   */
  async function deleteP2P(device, names, { signal } = {}) {
    return withConn(device, signal, (conn) => {
      if (signal?.aborted) throw abortError();
      return conn.ch.deleteFiles(names);
    });
  }

  /** Run `fn(conn)` on the display's connection (opened if needed), keeping it busy meanwhile. */
  async function withConn(device, signal, fn) {
    if (!p2pAvailableWith(d, device)) throw new P2PError(p2pUnavailableReasonWith(d, device));
    const conn = await getConnection(device, { signal });
    conn.busy = (conn.busy || 0) + 1;
    try {
      return await fn(conn);
    } catch (err) {
      if (CONNECTION_LEVEL.has(err?.reason) || conn.ch.closed) closeConn(conn, { report: 'failed', reason: err?.reason || 'closed' });
      throw err;
    } finally {
      conn.busy -= 1;
      if (!conn.closed) scheduleIdleClose(conn);
    }
  }

  /** What the display behind the (opened if needed) connection can do over it. */
  async function remoteFeatures(device, { signal } = {}) {
    return withConn(device, signal, async (conn) => ({ thumbs: conn.ch.supportsThumbs(), media: conn.ch.supportsMedia() }));
  }

  /** Does the display send previews over the connection? (opens one if needed) */
  async function thumbsSupported(device, opts) {
    return (await remoteFeatures(device, opts)).thumbs;
  }

  /** Close every connection (end of a deployment, page left). */
  function closeAll() {
    for (const p of [...pool.values()]) p.then((c) => closeConn(c)).catch(() => {});
    pool.clear();
  }

  return { sendFileP2P, getThumbP2P, getMediaP2P, freezeP2P, deleteP2P, remoteFeatures, thumbsSupported, closeAll, openConnections: () => pool.size };
}

/** Can this display receive remote uploads right now (website flag on + display's WebRTC service ready)? */
export function p2pAvailableWith(d, device) {
  return Boolean(d.getP2PConfig().enabled && device?.cloud && device.piDeviceId && device.registration === 'verified' && device.p2p?.ready === true);
}
/** Why not, as a reason code for P2P_TEXT. */
export function p2pUnavailableReasonWith(d, device) {
  if (!d.getP2PConfig().enabled) return 'p2p-disabled';
  return device?.p2p?.reason || 'p2p-unsupported';
}


/**
 * How a file can reach one cloud display, shown on the Upload page and by Test on Devices.
 * Same Wi-Fi first (direct, or through the display's helper page), then WebRTC from any network.
 * A failed same-Wi-Fi check never blocks a remote upload, and the old tunnel receiver (removed in
 * REV4) is consulted only while remote uploads are switched off on the website (compatibility).
 *   → { ready, method: 'lan'|'bridge'|'p2p'|null, lan?, bridge?, p2p?, remoteReady?, reason?, message? }
 */
export function chooseUploadRoute({ lan = false, bridge = false, p2pEnabled = false, p2pReady = false, p2pReason = null, legacy = null } = {}) {
  const p2p = Boolean(p2pEnabled && p2pReady);
  if (lan) return { ready: true, method: 'lan', lan: true, p2p };
  if (bridge) return { ready: true, method: 'bridge', lan: true, bridge: true, p2p, remoteReady: Boolean(legacy?.ready) };
  if (p2p) return { ready: true, method: 'p2p', p2p: true };
  if (p2pEnabled) {
    const reason = p2pReason && P2P_TEXT[p2pReason] ? p2pReason : 'p2p-unsupported';
    return { ready: false, method: null, reason, message: P2P_TEXT[reason] };
  }
  return legacy || { ready: false, method: null, reason: 'network', message: 'Could not check this display. Try again.' };
}

/**
 * Transport for a cloud upload once the same Wi-Fi did not work:
 *   'p2p'     WebRTC (website flag on, display's WebRTC service ready)
 *   'none'    remote uploads are on but this display cannot take one (show its P2P_TEXT reason)
 *   'legacy'  remote uploads off on the website, or resuming an old tunnel transfer (unchanged behaviour)
 */
export function remoteMethod({ p2pEnabled = false, p2pReady = false, resume = false } = {}) {
  if (resume) return 'legacy';
  if (p2pEnabled && p2pReady) return 'p2p';
  return p2pEnabled ? 'none' : 'legacy';
}
