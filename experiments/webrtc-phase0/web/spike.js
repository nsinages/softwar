// N-Signage WebRTC Phase 0 test page (browser side).
// Framing and HELLO/PING follow docs/WEBRTC-CONTRACT.md §4. Test only: random data, throwaway key.

const $ = (id) => document.getElementById(id);
const T = { REQ_HEAD: 1, REQ_BODY: 2, RES_HEAD: 3, RES_BODY: 4, HELLO: 5, PING: 6, PONG: 7, ERROR: 8, CANCEL: 9 };
const END = 1;
const HEADER = 6;
const CHUNK = 4 * 1024 * 1024; // plaintext per chunk, as in production
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 130_000;
const HELLO_TIMEOUT_MS = 5_000;
const STUN = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
const enc = new TextEncoder();
const dec = new TextDecoder();

let pc = null;
let dc = null;
let offer = null; // what went into the offer token
let aesKey = null;
let answerAppliedAt = 0;
let connectMs = null;
let pairInfo = null;
let nextReqId = 1;
const pending = new Map();
let helloWaiter = null;
let pingTimer = null;
let missedPongs = 0;
let stopRequested = false;
let sentBytes = 0;

// ------------------------------------------------------------------ helpers
function log(msg) {
  const el = $('log');
  el.textContent += `[${new Date().toLocaleTimeString()}] ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}
function setStatus(text, cls = '') { $('status').textContent = text; $('status').className = cls; }

function b64u(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
async function pipe(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}
async function encodeToken(obj) {
  const s = `NS0:${b64u(await pipe(enc.encode(JSON.stringify(obj)), new CompressionStream('deflate-raw')))}`;
  return s.match(/.{1,76}/g).join('\n');
}
async function decodeToken(text) {
  const s = text.replace(/\s+/g, '');
  if (!s.startsWith('NS0:')) throw new Error('This is not a Phase 0 answer (it must start with NS0:).');
  return JSON.parse(dec.decode(await pipe(unb64u(s.slice(4)), new DecompressionStream('deflate-raw'))));
}
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const mb = (bytes) => (bytes / 1e6).toFixed(1);

function candidateSummary(sdp) {
  const counts = {};
  let mdns = 0;
  for (const line of sdp.split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const f = line.split(' ');
    counts[f[7]] = (counts[f[7]] || 0) + 1;
    if (f[4]?.endsWith('.local')) mdns += 1;
  }
  const parts = Object.entries(counts).map(([k, v]) => `${k}=${v}`);
  if (mdns) parts.push(`(mDNS hosts=${mdns})`);
  return parts.join(' ') || 'none';
}

function waitGathering(ms) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(resolve, ms);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
    });
  });
}

// ------------------------------------------------------------------ frames
function frame(type, flags, reqId, payload = new Uint8Array(0)) {
  const b = new Uint8Array(HEADER + payload.byteLength);
  b[0] = type;
  b[1] = flags;
  new DataView(b.buffer).setUint32(2, reqId);
  b.set(payload, HEADER);
  return b;
}

function failAll(err) {
  for (const p of pending.values()) p.reject(err);
  pending.clear();
}

function onMessage(ev) {
  if (!(ev.data instanceof ArrayBuffer)) return fatal('text message received');
  const b = new Uint8Array(ev.data);
  if (b.length < HEADER) return fatal('frame too short');
  const type = b[0];
  const flags = b[1];
  const reqId = new DataView(ev.data).getUint32(2);
  const payload = b.subarray(HEADER);
  switch (type) {
    case T.HELLO: helloWaiter?.(JSON.parse(dec.decode(payload))); break;
    case T.PING: dc.send(frame(T.PONG, 0, 0, payload)); break;
    case T.PONG: missedPongs = 0; break;
    case T.RES_HEAD: {
      const p = pending.get(reqId);
      if (!p) break;
      p.head = JSON.parse(dec.decode(payload));
      p.parts = [];
      p.got = 0;
      if (p.head.bodyLength === 0) finishResponse(reqId, p);
      break;
    }
    case T.RES_BODY: {
      const p = pending.get(reqId);
      if (!p?.head) break;
      p.parts.push(payload.slice());
      p.got += payload.byteLength;
      if (flags & END) finishResponse(reqId, p);
      break;
    }
    case T.ERROR: {
      const e = JSON.parse(dec.decode(payload));
      log(`Pi reported error ${e.reason}: ${e.message}${e.fatal ? ' (fatal)' : ''}`);
      if (e.fatal) failAll(new Error(`Pi error: ${e.reason}`));
      else pending.get(reqId)?.reject(new Error(`Pi refused the request: ${e.reason}`));
      break;
    }
    default: fatal(`unexpected frame type ${type}`);
  }
  return undefined;
}

function finishResponse(reqId, p) {
  pending.delete(reqId);
  const body = new Uint8Array(p.got);
  let o = 0;
  for (const part of p.parts) { body.set(part, o); o += part.byteLength; }
  let json = null;
  try { json = JSON.parse(dec.decode(body)); } catch { /* not JSON */ }
  p.resolve({ status: p.head.status, json });
}

function fatal(reason) {
  log(`Protocol error: ${reason}`);
  try { dc?.send(frame(T.ERROR, 0, 0, enc.encode(JSON.stringify({ reason: 'protocol', message: reason, fatal: true })))); } catch { /* closed */ }
  failAll(new Error(reason));
  pc?.close();
}

function waitLow() {
  return new Promise((resolve) => dc.addEventListener('bufferedamountlow', resolve, { once: true }));
}

async function sendBody(reqId, body, maxPayload) {
  for (let o = 0; o < body.byteLength; o += maxPayload) {
    if (dc.readyState !== 'open') throw new Error('channel closed');
    if (dc.bufferedAmount > HIGH_WATER) await waitLow();
    const end = Math.min(body.byteLength, o + maxPayload);
    dc.send(frame(T.REQ_BODY, end === body.byteLength ? END : 0, reqId, body.subarray(o, end)));
    sentBytes += end - o;
  }
}

async function request(method, path, body = null) {
  const id = nextReqId++;
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('request timed out (130 s)')); }, REQUEST_TIMEOUT_MS);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
  });
  const head = {
    method, path,
    headers: { authorization: 'Bearer phase0-test', 'x-ns-epk': 'phase0-test', ...(body && { 'content-type': 'application/octet-stream' }) },
    bodyLength: body ? body.byteLength : 0,
  };
  dc.send(frame(T.REQ_HEAD, 0, id, enc.encode(JSON.stringify(head))));
  if (body) await sendBody(id, body, Number($('frameSize').value) - HEADER);
  return result;
}

// ------------------------------------------------------------------ signaling
async function createOffer() {
  $('btnOffer').disabled = true;
  try {
    const useStun = $('stun').checked;
    const ice = useStun ? STUN : [];
    pc = new RTCPeerConnection({ iceServers: ice.length ? [{ urls: ice }] : [], iceTransportPolicy: 'all', bundlePolicy: 'max-bundle' });
    dc = pc.createDataChannel('ns-v1', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    dc.onopen = onOpen;
    dc.onclose = () => { log('Channel closed.'); clearInterval(pingTimer); failAll(new Error('channel closed')); $('btnRun').disabled = true; };
    dc.onmessage = onMessage;
    pc.onconnectionstatechange = () => {
      log(`Connection state: ${pc.connectionState}`);
      if (pc.connectionState === 'failed') setStatus('Connection failed (no direct path found)', 'bad');
    };
    await pc.setLocalDescription(await pc.createOffer());
    await waitGathering(3000);
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    aesKey = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
    const size = Math.round(Number($('sizeMB').value) * 1e6);
    offer = {
      v: 1, sdp: pc.localDescription.sdp, sessionId: crypto.randomUUID(),
      runId: b64u(crypto.getRandomValues(new Uint8Array(16))), key: b64u(rawKey), ice, size,
    };
    $('offer').value = await encodeToken(offer);
    $('btnCopy').disabled = false;
    $('btnConnect').disabled = false;
    log(`Offer ready (${candidateSummary(offer.sdp)}). Copy it to the Pi.`);
  } catch (err) {
    log(`Could not create the offer: ${err.message}`);
    $('btnOffer').disabled = false;
  }
}

async function connect() {
  try {
    const a = await decodeToken($('answer').value);
    if (a.v !== 1 || typeof a.sdp !== 'string') throw new Error('unsupported answer');
    $('btnConnect').disabled = true;
    answerAppliedAt = performance.now();
    await pc.setRemoteDescription({ type: 'answer', sdp: a.sdp });
    log(`Answer applied (Pi candidates: ${candidateSummary(a.sdp)}). Connecting…`);
    setStatus('Connecting…');
    setTimeout(() => { if (dc.readyState !== 'open') setStatus('Not connected after 12 s: this would fall back to Cloudflare', 'bad'); }, 12_000);
  } catch (err) {
    log(`Answer refused: ${err.message}`);
  }
}

async function selectedPair() {
  const stats = await pc.getStats();
  let pairId = null;
  stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pairId = r.selectedCandidatePairId; });
  let pair = null;
  stats.forEach((r) => {
    if (r.type === 'candidate-pair' && (r.id === pairId || (!pairId && (r.selected || (r.nominated && r.state === 'succeeded'))))) pair = r;
  });
  if (!pair) return null;
  const l = stats.get(pair.localCandidateId);
  const rm = stats.get(pair.remoteCandidateId);
  return { browser: l?.candidateType, pi: rm?.candidateType, protocol: l?.protocol };
}

async function onOpen() {
  connectMs = Math.round(performance.now() - answerAppliedAt);
  log(`Channel open after ${connectMs} ms (ICE + DTLS + SCTP).`);
  try {
    const hello = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no HELLO from the Pi within 5 s')), HELLO_TIMEOUT_MS);
      helloWaiter = (h) => { clearTimeout(timer); helloWaiter = null; resolve(h); };
    });
    dc.send(frame(T.HELLO, 0, 0, enc.encode(JSON.stringify({ proto: 1, sessionId: offer.sessionId, client: `phase0-page/${navigator.userAgent.slice(0, 80)}` }))));
    const h = await hello;
    if (h.sessionId !== offer.sessionId) throw new Error('HELLO is for another session');
    pairInfo = await selectedPair();
    const route = pairInfo ? `browser ${pairInfo.browser} ↔ Pi ${pairInfo.pi} over ${pairInfo.protocol}` : 'route unknown';
    log(`HELLO ok from ${h.service} ${h.version}. ${route}`);
    setStatus(`Connected in ${connectMs} ms: ${route}`, 'ok');
    missedPongs = 0;
    pingTimer = setInterval(() => {
      if (missedPongs >= 3) { clearInterval(pingTimer); fatal('3 PINGs unanswered: channel dead'); return; }
      missedPongs += 1;
      const p = new Uint8Array(8);
      new DataView(p.buffer).setBigUint64(0, BigInt(Date.now()));
      dc.send(frame(T.PING, 0, 0, p));
    }, 5000);
    $('btnRun').disabled = false;
  } catch (err) {
    setStatus(err.message, 'bad');
    fatal(err.message);
  }
}

// ------------------------------------------------------------------ transfer
async function prepareChunk(i, total) {
  const n = Math.min(CHUNK, total - i * CHUNK);
  const plain = new Uint8Array(n);
  for (let o = 0; o < n; o += 65536) crypto.getRandomValues(plain.subarray(o, Math.min(n, o + 65536)));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', plain));
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, i);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(`phase0|${offer.runId}|${i}`), tagLength: 128 }, aesKey, plain,
  ));
  return { ct, hash };
}

async function run() {
  $('btnRun').disabled = true;
  $('btnStop').disabled = false;
  stopRequested = false;
  const total = offer.size;
  const n = Math.ceil(total / CHUNK);
  const prefetch = $('prefetch').checked;
  const hashes = new Uint8Array(32 * n);
  sentBytes = 0;
  const t0 = performance.now();
  let lastT = t0;
  let lastBytes = 0;
  const ui = setInterval(() => {
    const now = performance.now();
    $('mSent').textContent = `${mb(sentBytes)} MB`;
    $('mNow').textContent = `${((sentBytes - lastBytes) / 1e6 / ((now - lastT) / 1000)).toFixed(2)} MB/s`;
    $('mAvg').textContent = `${(sentBytes / 1e6 / ((now - t0) / 1000)).toFixed(2)} MB/s`;
    $('mTime').textContent = `${((now - t0) / 1000).toFixed(0)} s`;
    lastT = now; lastBytes = sentBytes;
  }, 1000);
  let outcome = 'completed';
  let digestOk = null;
  let chunksDone = 0;
  try {
    log(`Sending ${mb(total)} MB as ${n} chunks of 4 MiB${prefetch ? ' (next chunk prepared in advance)' : ''}…`);
    let next = prepareChunk(0, total);
    for (let i = 0; i < n; i += 1) {
      if (stopRequested) { outcome = 'stopped by user'; break; }
      const c = await next;
      if (prefetch && i + 1 < n) next = prepareChunk(i + 1, total);
      const r = await request('PUT', `/v1/transfers/${offer.runId}/chunks/${i}`, c.ct);
      if (r.status !== 200 || r.json?.nextIndex !== i + 1) throw new Error(`chunk ${i}: HTTP ${r.status} ${JSON.stringify(r.json)}`);
      hashes.set(c.hash, 32 * i);
      chunksDone = i + 1;
      if (!prefetch && i + 1 < n) next = prepareChunk(i + 1, total);
    }
    const seconds = (performance.now() - t0) / 1000;
    const status = await request('GET', `/v1/transfers/${offer.runId}`);
    const expected = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', hashes.subarray(0, 32 * chunksDone))));
    digestOk = status.json?.digest === expected;
    log(digestOk ? 'Integrity check OK: the Pi received exactly what was sent.' : 'INTEGRITY CHECK FAILED.');
    showResult({ outcome, seconds, chunksDone, digest: expected, digestOk, prefetch });
  } catch (err) {
    outcome = `failed: ${err.message}`;
    log(`Transfer ${outcome}`);
    showResult({ outcome, seconds: (performance.now() - t0) / 1000, chunksDone, digest: null, digestOk, prefetch });
  } finally {
    clearInterval(ui);
    clearInterval(pingTimer);
    $('btnStop').disabled = true;
    pc.close(); // the Pi prints its summary when the channel closes
    log('Connection closed. Read the summary in the Pi terminal.');
  }
}

function showResult({ outcome, seconds, chunksDone, digest, digestOk, prefetch }) {
  const result = {
    outcome,
    date: new Date().toISOString(),
    sizeMB: Number(mb(offer.size)),
    chunks: chunksDone,
    sentMB: Number(mb(sentBytes)),
    seconds: Number(seconds.toFixed(1)),
    browserAvgMBps: Number((sentBytes / 1e6 / seconds).toFixed(2)),
    connectMs,
    route: pairInfo,
    stun: offer.ice.length > 0,
    frameBytes: Number($('frameSize').value),
    prefetch,
    integrityOk: digestOk,
    digest,
    browser: navigator.userAgent,
  };
  $('result').value = JSON.stringify(result, null, 2);
}

// ------------------------------------------------------------------ wiring
$('btnOffer').addEventListener('click', createOffer);
$('btnCopy').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('offer').value);
  log('Offer copied. Paste it into the Pi terminal, then press Enter on an empty line.');
});
$('btnConnect').addEventListener('click', connect);
$('btnRun').addEventListener('click', run);
$('btnStop').addEventListener('click', () => { stopRequested = true; log('Stopping after the current chunk…'); });
if (!window.RTCPeerConnection || !window.isSecureContext) {
  log('This browser cannot run the test here: open the page at http://127.0.0.1:8765 in Chrome or Edge.');
  $('btnOffer').disabled = true;
}
