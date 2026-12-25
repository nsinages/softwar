// WebRTC remote upload, browser side: binary framing, HELLO authentication, chunk sequencing,
// backpressure, acknowledgements, cancel, timeouts, integrity, and the uploader glue
// (src/api/p2pUploader.js) against an RTCPeerConnection mock.
//
// Everything here runs against a LOCAL PROTOCOL SIMULATOR (tests/helpers/rtcPiSimulator.js), not
// a Raspberry Pi and not a real WebRTC stack. It verifies the website follows
// docs/WEBRTC-REV4-CONTRACT.md; real different-network transfers must be tested on hardware.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  encodeCtrl, encodeData, decodeFrame, FrameError, MAX_FRAME, BUFFER_HIGH, HEADER_BYTES, DATA_OVERHEAD, proofInput,
  negotiateFrame, dataBytesPerFrame, RTC_CHANNEL_LABEL, RTC_LANE_LABEL,
} from '../shared/rtcFrames.js';
import { RtcUploadChannel, RtcTransferError } from '../shared/rtcTransport.js';
import { createP2PUploader, P2P_TEXT, UNSUPPORTED_TEXT } from '../src/api/p2pUploader.js';
import { channelPair, PiSimulator, fakeWorld } from './helpers/rtcPiSimulator.js';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const sha256Hex = async (s) => sha(s);
const hex = (u8) => Buffer.from(u8).toString('hex');
const DEV = '0123456789abcdef';
const jpeg = (n) => new Blob([Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(n - 4)])], { type: 'image/jpeg' });

async function connected({ sim = {}, link = {}, timeouts } = {}) {
  const [browser, pi] = channelPair(link);
  const sessionId = crypto.randomUUID();
  const proofNonce = crypto.randomBytes(32).toString('base64url');
  const simulator = new PiSimulator(pi, { deviceId: DEV, sessionId, proofNonce, ...sim });
  const ch = new RtcUploadChannel(browser, { timeouts });
  return { browser, pi, simulator, ch, sessionId, proofNonce, proofHash: sha(proofInput(sessionId, proofNonce)) };
}

async function ready(opts) {
  const c = await connected(opts);
  await c.ch.handshake({ deviceId: DEV, sessionId: c.sessionId, proofHash: c.proofHash, sha256Hex });
  return c;
}

async function send(ch, blob, extra = {}) {
  const bytes = Buffer.from(await blob.arrayBuffer());
  return ch.sendFile(blob, { name: 'photo.jpg', mime: 'image/jpeg', sha256: sha(bytes), ...extra });
}

// ---- 9. DataChannel framing -----------------------------------------------------------

test('framing: golden vectors and round trips', () => {
  assert.equal(hex(encodeCtrl({ t: 'ping', n: 1 })), `010000000000${Buffer.from('{"t":"ping","n":1}').toString('hex')}`);
  assert.equal(hex(encodeData(258, 7, new Uint8Array([0x61, 0x62]), true)), '020100000102000000076162'); // DATA, END, xfer 258, seq 7, "ab"
  const f = decodeFrame(encodeData(5, 3, new Uint8Array([1, 2, 3])));
  assert.deepEqual({ ...f, bytes: [...f.bytes] }, { type: 'data', xfer: 5, seq: 3, end: false, bytes: [1, 2, 3] });
  const c = decodeFrame(encodeCtrl({ t: 'file-start', name: 'a.jpg' }, 9).buffer);
  assert.deepEqual(c, { type: 'ctrl', xfer: 9, msg: { t: 'file-start', name: 'a.jpg' } });
  assert.equal(HEADER_BYTES, 6);
  assert.equal(dataBytesPerFrame(MAX_FRAME), MAX_FRAME - DATA_OVERHEAD);
  assert.equal(negotiateFrame(65536, 16384), 16384);
  assert.equal(negotiateFrame(65536, 4), 65536, 'nonsense announcements fall back to the default');
});

test('framing: malformed frames are rejected with a reason', () => {
  const bad = (data, reason) => assert.throws(() => decodeFrame(data), (e) => e instanceof FrameError && e.reason === reason);
  bad(new Uint8Array(3), 'bad-frame');
  bad(new Uint8Array(MAX_FRAME + 1), 'bad-frame');
  bad(new Uint8Array([0x07, 0, 0, 0, 0, 0, 1]), 'unknown-type');
  bad(new Uint8Array([0x01, 1, 0, 0, 0, 0, 0x7b, 0x7d]), 'bad-frame');                 // flags on CTRL
  bad(new Uint8Array([0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]), 'bad-frame');              // DATA without transfer id
  bad(new Uint8Array([0x02, 2, 0, 0, 0, 1, 0, 0, 0, 0, 1]), 'bad-frame');              // unknown flag
  bad(new Uint8Array([0x01, 0, 0, 0, 0, 0, 0x7b, 0x7b]), 'protocol');                  // not JSON
  bad(encodeCtrl({ t: 'x' }).subarray(0, 6), 'bad-frame');
  bad('text', 'protocol');
  assert.throws(() => encodeData(1, 0, new Uint8Array(MAX_FRAME)), FrameError);
  assert.throws(() => encodeCtrl({ t: 'x', pad: 'a'.repeat(21000) }), FrameError);
});

// ---- 14. peer identity ------------------------------------------------------------------

test('handshake: the display proves the session (device id, session id, proof) before any byte is sent', async () => {
  const c = await ready();
  assert.equal(c.ch.hello.deviceId, DEV);
  for (const [behaviour, reason] of [[{ wrongDeviceId: 'fedcba9876543210' }, 'wrong-device'], [{ badProof: true }, 'wrong-device'],
    [{ wrongSession: crypto.randomUUID() }, 'session-mismatch']]) {
    const x = await connected({ sim: { behaviour } });
    await assert.rejects(x.ch.handshake({ deviceId: DEV, sessionId: x.sessionId, proofHash: x.proofHash, sha256Hex }), { reason });
    assert.equal(x.ch.closed, true, 'channel closed after a failed identity check');
    assert.equal(x.simulator.saved.length, 0);
  }
  const quiet = await connected({ sim: { behaviour: { noHello: true } }, timeouts: { hello: 100 } });
  await assert.rejects(quiet.ch.handshake({ deviceId: DEV, sessionId: quiet.sessionId, proofHash: quiet.proofHash, sha256Hex }), { reason: 'hello-timeout' });
  const noHello = await connected();
  await assert.rejects(send(noHello.ch, jpeg(100)), { reason: 'hello-required' });
});

// ---- upload, sequencing, acknowledgements ------------------------------------------------

test('upload: success only with the display\'s matching SHA-256 and size; files arrive intact and in order', async () => {
  const c = await ready({ sim: { existing: ['photo.jpg'] } });
  const blob = jpeg(300_000);
  const progress = [];
  const statuses = [];
  const r = await send(c.ch, blob, { onProgress: (a, t) => progress.push([a, t]), onStatus: (p) => statuses.push(p) });
  assert.equal(r.ok, true);
  assert.equal(r.savedAs, 'photo_1.jpg', 'never overwrites: the name the display chose is reported');
  assert.equal(c.simulator.saved[0].sha256, sha(Buffer.from(await blob.arrayBuffer())));
  assert.equal(progress.at(-1)[0], 300_000);
  assert.ok(progress.every(([a], i) => i === 0 || a >= progress[i - 1][0]), 'progress never goes backwards');
  assert.deepEqual(statuses, ['verifying', 'processing']);
  // several files over one connection, sequentially
  for (const n of [1, 65526, 65527, 2 * 1024 * 1024 + 3]) {
    const b = jpeg(Math.max(n, 12));
    assert.equal((await send(c.ch, b, { name: `f${n}.jpg` })).ok, true);
  }
  assert.equal(c.simulator.saved.length, 5);
  assert.equal(c.simulator.errors.length, 0);
});

test('chunk sequencing: an out-of-order DATA frame makes the display discard the file', async () => {
  const c = await ready();
  const results = [];
  c.browser.addEventListener('message', (e) => { const f = decodeFrame(e.data); if (f.type === 'ctrl') results.push(f.msg); });
  c.browser.send(encodeCtrl({ t: 'file-start', name: 'x.jpg', size: 10, mime: 'image/jpeg', sha256: 'a'.repeat(64) }, 1));
  await new Promise((r) => setTimeout(r, 10));
  c.browser.send(encodeData(1, 0, new Uint8Array(4)));
  c.browser.send(encodeData(1, 2, new Uint8Array(6), true));    // seq 1 skipped
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(results.some((m) => m.t === 'result' && m.reason === 'bad-sequence'));
  assert.equal(c.simulator.saved.length, 0);
  assert.equal(c.simulator.discarded, 1);
});

test('integrity: checksum or size mismatch is a failure, never a success', async () => {
  const c = await ready();
  await assert.rejects(send(c.ch, jpeg(5000), { sha256: 'b'.repeat(64) }), { reason: 'checksum-mismatch' });
  for (const [behaviour, reason] of [[{ corruptSha: true }, 'checksum-mismatch'], [{ wrongSize: true }, 'size-mismatch'], [{ processingFail: true }, 'processing-failed']]) {
    const x = await ready({ sim: { behaviour } });
    await assert.rejects(send(x.ch, jpeg(5000)), (e) => e.reason === reason && e.started === true);
  }
});

test('display refusals arrive before any file byte is sent', async () => {
  const c = await ready({ sim: { freeBytes: 1000 } });
  await assert.rejects(send(c.ch, jpeg(5000)), (e) => e.reason === 'insufficient-storage' && e.started === false);
  const x = await ready({ sim: { behaviour: { rejectReason: 'unsupported-type' } } });
  await assert.rejects(send(x.ch, jpeg(5000)), { reason: 'unsupported-type' });
  assert.equal(c.browser.sentFrames, 2, 'only HELLO and file-start were sent');
});

// ---- 11. backpressure -----------------------------------------------------------------

test('backpressure: DataChannel buffer and unacknowledged window stay bounded', async () => {
  const big = await ready({ sim: { window: 16 * 1024 * 1024 }, link: { drainDelayMs: 1 } });
  assert.equal((await send(big.ch, jpeg(6 * 1024 * 1024))).ok, true);
  assert.ok(big.browser.maxBuffered <= BUFFER_HIGH + MAX_FRAME, `bufferedAmount peaked at ${big.browser.maxBuffered}`);
  assert.ok(big.simulator.maxFrameSeen <= MAX_FRAME);

  const small = await ready({ sim: { window: 64 * 1024 } });
  assert.equal((await send(small.ch, jpeg(1024 * 1024))).ok, true);
  assert.ok(small.simulator.maxUnacked <= 64 * 1024, `unacknowledged bytes peaked at ${small.simulator.maxUnacked}`);

  const narrow = await ready({ sim: { maxFrame: 16384 } });
  assert.equal((await send(narrow.ch, jpeg(200_000))).ok, true);
  assert.ok(narrow.simulator.maxFrameSeen <= 16384, 'the display\'s smaller frame limit is honoured');
});

// ---- 12. cancellation, 13. timeouts --------------------------------------------------------

test('cancel during the transfer: the display discards it and the connection stays usable', async () => {
  const c = await ready({ sim: { window: 128 * 1024 }, link: { drainDelayMs: 1 } });
  const ac = new AbortController();
  const p = send(c.ch, jpeg(4 * 1024 * 1024), { signal: ac.signal, onProgress: (a) => { if (a > 200_000) ac.abort(); } });
  await assert.rejects(p, (e) => e.reason === 'cancelled' && e.started === true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(c.simulator.saved.length, 0);
  assert.equal(c.simulator.discarded, 1);
  assert.equal((await send(c.ch, jpeg(1000), { name: 'next.jpg' })).ok, true);
});

test('timeouts: a display that stops acknowledging, or never accepts, ends the transfer', async () => {
  const c = await ready({ sim: { window: 64 * 1024, behaviour: { noAcks: true } }, timeouts: { ackStall: 150 } });
  await assert.rejects(send(c.ch, jpeg(1024 * 1024)), (e) => e.reason === 'transfer-stalled' && e.started === true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(c.simulator.discarded, 1, 'the browser told the display to discard the partial file');
});

test('slow link: replies queued behind the file never count as a lost display (real phone upload failed at ~20 s)', async () => {
  // 200 KB/s serial link: pings and pongs wait behind ~600 KB of file data (~3 s), far longer than
  // 3 missed pongs (ping every 150 ms; one 64 KB frame takes ~330 ms). The data keeps leaving the browser, so the display is alive.
  const c = await ready({ sim: { window: 4 * 1024 * 1024, ackEvery: 1024 * 1024 }, link: { bytesPerMs: 200 }, timeouts: { ping: 150, ackStall: 1000 } });
  const r = await send(c.ch, jpeg(600_000));
  assert.equal(r.ok, true);
  assert.equal(c.simulator.saved.length, 1);
});

test('dead link: when nothing leaves the browser any more, missed pongs still end the transfer', async () => {
  const c = await ready({ sim: { window: 4 * 1024 * 1024 }, link: { freezeAfterBytes: 200_000 }, timeouts: { ping: 50, ackStall: 5000 } });
  await assert.rejects(send(c.ch, jpeg(600_000)), (e) => e.reason === 'connection-lost' && e.started === true);
});

// ---- lanes: several connections for one file (display service 1.0.3) ------------------------

async function withLanes(c, count, link = {}) {
  const lanes = [];
  for (let i = 0; i < count; i += 1) {
    const [browserEnd, piEnd] = channelPair(link);
    c.simulator.addLane(piEnd);
    assert.equal(c.ch.addLane(browserEnd), true);
    lanes.push(browserEnd);
  }
  return lanes;
}

test('lanes: a striped file over 4 independent slow links arrives intact and much faster than over one', async () => {
  const link = { bytesPerMs: 200 };
  const one = await ready({ sim: { window: 4 * 1024 * 1024 }, link });
  let t = Date.now();
  assert.equal((await send(one.ch, jpeg(600_000))).ok, true);
  const single = Date.now() - t;

  const c = await ready({ sim: { window: 4 * 1024 * 1024, lanes: 6 }, link });
  assert.equal(c.ch.laneCapacity(), 6);
  await withLanes(c, 3, link);
  const blob = jpeg(600_000);
  t = Date.now();
  const r = await send(c.ch, blob);
  const striped = Date.now() - t;
  assert.equal(r.ok, true);
  assert.equal(c.simulator.saved[0].sha256, sha(Buffer.from(await blob.arrayBuffer())));
  assert.ok(c.simulator.laneFrames.every((n) => n > 0), `every lane carried frames: ${c.simulator.laneFrames}`);
  assert.ok(striped < single * 0.6, `striped ${striped} ms vs one connection ${single} ms`);
  // several files in a row over the same lanes, including tiny ones
  for (const n of [12, 65526, 65527, 300_001]) assert.equal((await send(c.ch, jpeg(n), { name: `f${n}.jpg` })).ok, true);
  assert.equal(c.simulator.saved.length, 5);
});

test('lanes: a lane closing mid-file costs nothing: its frames are sent again on the others', async () => {
  const c = await ready({ sim: { window: 4 * 1024 * 1024, lanes: 6 }, link: { bytesPerMs: 400 } });
  const lanes = await withLanes(c, 2, { bytesPerMs: 400 });
  const blob = jpeg(900_000);
  const r = await send(c.ch, blob, { onProgress: (a) => { if (a > 0 && lanes[0].readyState === 'open') lanes[0].close(); } });
  assert.equal(r.ok, true);
  assert.equal(c.simulator.saved[0].sha256, sha(Buffer.from(await blob.arrayBuffer())));
  assert.equal(c.ch.openLanes(), 1);
});

test('lanes: offers are answered over the main channel; refusals and older displays mean one connection', async () => {
  const c = await ready({ sim: { lanes: 6 } });
  assert.match(await c.ch.requestLane(1, 'v=0 offer'), /simulated answer for lane 1/);
  const refused = await ready({ sim: { lanes: 6, behaviour: { refuseLanes: true } } });
  await assert.rejects(refused.ch.requestLane(1, 'v=0 offer'), { reason: 'lane-refused' });
  const old = await ready();
  assert.equal(old.ch.laneCapacity(), 1, 'a display without "lanes" in its hello gets plain sequential files');
  const starts = [];
  old.browser.addEventListener('message', () => {});
  old.pi.addEventListener('message', (e) => { const f = decodeFrame(e.data); if (f.type === 'ctrl' && f.msg.t === 'file-start') starts.push(f.msg); });
  assert.equal((await send(old.ch, jpeg(1000))).ok, true);
  assert.equal(starts[0].striped, undefined);
});

test('previews: the display sends its JPEG in chunks; missing files and older displays fail cleanly', async () => {
  const big = new Uint8Array(crypto.randomBytes(70 * 1024 + 5));
  const small = new Uint8Array(crypto.randomBytes(900));
  const c = await ready({ sim: { thumbs: { 'clip.mp4': big, 'a b.jpg': small } } });
  assert.equal(c.ch.supportsThumbs(), true);
  const [b1, b2] = await Promise.all([c.ch.getThumb('clip.mp4'), c.ch.getThumb('a b.jpg')]);
  assert.equal(b1.type, 'image/jpeg');
  assert.deepEqual(new Uint8Array(await b1.arrayBuffer()), big);
  assert.deepEqual(new Uint8Array(await b2.arrayBuffer()), small);
  await assert.rejects(c.ch.getThumb('gone.jpg'), { reason: 'not-found' });
  assert.equal((await send(c.ch, jpeg(5000))).ok, true, 'uploads still work on the same connection');
  const old = await ready();
  assert.equal(old.ch.supportsThumbs(), false);
  await assert.rejects(old.ch.getThumb('a.jpg'), { reason: 'thumbs-unsupported' });
});

test('previews: a damaged or missing chunk is refused, and a lost connection ends pending previews', async () => {
  const c = await ready({ sim: { thumbs: { 'x.jpg': new Uint8Array(10) } } });
  c.simulator.connCtrl = (m) => {
    if (m.t === 'thumb-get') c.simulator.send({ t: 'thumb', id: m.id, i: 1, n: 2, size: 10, mime: 'image/jpeg', data: 'AAAA' });
  };
  await assert.rejects(c.ch.getThumb('x.jpg'), { reason: 'protocol' });
  c.simulator.connCtrl = () => {}; // display goes quiet
  const pending = c.ch.getThumb('x.jpg');
  c.ch.close();
  await assert.rejects(pending, (e) => e instanceof RtcTransferError);
});

test('full files: a video arrives intact with progress; cancel stops the display; older displays refuse cleanly', async () => {
  const video = new Uint8Array(crypto.randomBytes(1024 * 1024 + 99));
  const c = await ready({ sim: { thumbs: {}, media: { 'v.mp4': { bytes: video, mime: 'video/mp4' } } } });
  assert.equal(c.ch.supportsMedia(), true);
  const seen = [];
  const blob = await c.ch.getMedia('v.mp4', { onProgress: (got, total) => seen.push([got, total]) });
  assert.equal(blob.type, 'video/mp4');
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), video);
  assert.deepEqual(seen.at(-1), [video.length, video.length]);
  assert.ok(seen.length > 50, 'progress per piece');
  await assert.rejects(c.ch.getMedia('gone.mp4'), { reason: 'not-found' });
  const ctrl = new AbortController();
  const before = c.simulator.mediaChunksSent;
  const p = c.ch.getMedia('v.mp4', { signal: ctrl.signal, onProgress: (got) => { if (got > 100_000) ctrl.abort(); } });
  await assert.rejects(p, { reason: 'cancelled' });
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(c.simulator.mediaChunksSent - before < 86, `display stopped after the cancel (${c.simulator.mediaChunksSent - before} of 86 pieces)`);
  assert.equal((await send(c.ch, jpeg(3000))).ok, true, 'connection still usable');
  const old = await ready({ sim: { thumbs: {} } });
  await assert.rejects(old.ch.getMedia('v.mp4'), { reason: 'media-unsupported' });
  await assert.rejects(old.ch.freeze(), { reason: 'media-unsupported' });
});

test('freeze over the connection: read, set, refuse a missing file, unfreeze', async () => {
  const c = await ready({ sim: { media: { 'a.jpg': { bytes: new Uint8Array(5), mime: 'image/jpeg' } } } });
  assert.deepEqual(await c.ch.freeze(), { ok: true, file: null });
  assert.deepEqual(await c.ch.freeze({ set: true, file: 'a.jpg' }), { ok: true, file: 'a.jpg' });
  assert.equal(c.simulator.frozen, 'a.jpg');
  assert.deepEqual(await c.ch.freeze(), { ok: true, file: 'a.jpg' });
  const missing = await c.ch.freeze({ set: true, file: 'b.jpg' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /no longer on the display/);
  assert.deepEqual(await c.ch.freeze({ set: true, file: null }), { ok: true, file: null });
});

test('delete over the connection: many files, a missing answer, older displays refuse at once', async () => {
  const file = () => ({ bytes: new Uint8Array(5), mime: 'image/jpeg' });
  const c = await ready({ sim: { media: { 'a.jpg': file(), 'b.jpg': file(), 'c.jpg': file() }, canDelete: true } });
  assert.deepEqual(await c.ch.deleteFiles(['a.jpg', 'c.jpg']), { ok: true, deleted: ['a.jpg', 'c.jpg'], failed: [] });
  assert.deepEqual(Object.keys(c.simulator.media), ['b.jpg']);
  assert.deepEqual(await c.ch.freeze({ set: true, file: 'b.jpg' }), { ok: true, file: 'b.jpg' }, 'connection still usable');
  const old = await ready({ sim: { media: { 'a.jpg': file() } } });
  await assert.rejects(old.ch.deleteFiles(['a.jpg']), { reason: 'delete-unsupported' });
});

test('uploader: a delete given up while connecting never reaches the display', async () => {
  const media = { 'a.jpg': { bytes: new Uint8Array(5), mime: 'image/jpeg' } };
  const w = fakeWorld({ [DEV]: { simOpts: { media, canDelete: true } } });
  const up = createP2PUploader(w.deps);
  const ctrl = new AbortController();
  const p = up.deleteP2P(piDevice(DEV), ['a.jpg'], { signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(p, { reason: 'cancelled' });
  assert.ok(media['a.jpg']);
  assert.deepEqual(await up.deleteP2P(piDevice(DEV), ['a.jpg']), { ok: true, deleted: ['a.jpg'], failed: [] });
  up.closeAll();
});

test('a lost connection mid-transfer fails the file (no silent retry) and later sends fail fast', async () => {
  const c = await ready({ sim: { behaviour: { closeAfterBytes: 100_000 } } });
  await assert.rejects(send(c.ch, jpeg(500_000)), (e) => e.reason === 'connection-lost' && e.started === true);
  await assert.rejects(send(c.ch, jpeg(1000)), { reason: 'connection-lost' });
  assert.equal(c.simulator.saved.length, 0);
});

test('one transfer at a time per connection; bad acks are a protocol error', async () => {
  const c = await ready({ link: { drainDelayMs: 1 } });
  const first = send(c.ch, jpeg(500_000));
  await assert.rejects(send(c.ch, jpeg(1000)), { reason: 'busy' });
  assert.equal((await first).ok, true);
  const x = await ready();
  const p = send(x.ch, jpeg(500_000));
  await new Promise((r) => setTimeout(r, 5));
  x.pi.send(encodeCtrl({ t: 'ack', received: 10 ** 12 }, 1));
  await assert.rejects(p, (e) => e instanceof RtcTransferError && ['protocol'].includes(e.reason));
});

// ---- uploader glue (RTCPeerConnection mock + fake signaling) -------------------------------

const piDevice = (piDeviceId, extra = {}) => ({
  id: `cloud-${piDeviceId}`, cloud: true, piDeviceId, registration: 'verified', ip: '192.168.1.50', port: 5000, p2p: { ready: true }, ...extra,
});

test('remote upload end to end: STUN-only peer, ordered channel, authenticated ack, telemetry without addresses', async () => {
  const w = fakeWorld({ [DEV]: {} });
  const up = createP2PUploader(w.deps);
  const phases = [];
  const r = await up.sendFileP2P(piDevice(DEV), new File([await jpeg(70_000).arrayBuffer()], 'My photo!.jpg', { type: 'image/jpeg' }),
    { onUpdate: (u) => phases.push(u.phase) });
  assert.equal(r.ok, true);
  assert.deepEqual(r.transfer, { verified: true, savedAs: 'My photo_.jpg', state: 'completed', method: 'p2p' });
  assert.ok(['checking', 'hashing', 'uploading', 'completed'].every((p) => phases.includes(p)));
  assert.deepEqual(w.peers[0].cfg.iceServers, [{ urls: 'stun:stun.l.google.com:19302' }]);
  assert.ok(!JSON.stringify(w.peers[0].cfg).includes('turn'), 'no TURN server is ever configured');
  assert.equal(w.peers[0].label, RTC_CHANNEL_LABEL);
  assert.deepEqual(w.peers[0].dcOpts, { ordered: true });
  const connectedReport = w.reports.find((x) => x.state === 'connected');
  assert.deepEqual(connectedReport, { id: connectedReport.id, state: 'connected', localCandidateType: 'srflx', remoteCandidateType: 'srflx' });
  // second file reuses the connection; closeAll reports completion
  assert.equal((await up.sendFileP2P(piDevice(DEV), new File([await jpeg(1000).arrayBuffer()], 'b.jpg'))).ok, true);
  assert.equal(w.peers.length, 1, 'one peer connection per display per deployment');
  up.closeAll();
  await new Promise((res) => setTimeout(res, 10));
  assert.ok(w.reports.some((x) => x.state === 'completed' && x.filesSaved === 2));
  assert.equal(w.peers[0].connectionState, 'closed');
});

test('uploader opens lanes to a display that offers them, uses them, and closes them with the session', async () => {
  const w = fakeWorld({ [DEV]: { simOpts: { lanes: 6, window: 4 * 1024 * 1024 } } });
  const up = createP2PUploader(w.deps);
  assert.equal((await up.sendFileP2P(piDevice(DEV), new File([await jpeg(1000).arrayBuffer()], 'first.jpg'))).ok, true);
  await new Promise((res) => setTimeout(res, 100)); // lanes open in the background
  assert.equal(w.peers.length, 6, 'main connection + 5 lanes');
  assert.ok(w.peers.slice(1).every((pc) => pc.label === RTC_LANE_LABEL && pc.connectionState === 'connected'));
  const blob = jpeg(2 * 1024 * 1024);
  assert.equal((await up.sendFileP2P(piDevice(DEV), new File([await blob.arrayBuffer()], 'big.jpg'))).ok, true);
  assert.ok(w.sims[0].laneFrames.filter((n) => n > 0).length >= 3, `lanes used: ${w.sims[0].laneFrames}`);
  assert.equal(w.sims[0].saved[1].sha256, sha(Buffer.from(await blob.arrayBuffer())));
  up.closeAll();
  await new Promise((res) => setTimeout(res, 10));
  assert.ok(w.peers.every((pc) => pc.connectionState === 'closed'));
});

test('uploader previews reuse one connection, open no lanes, and the next upload shares it', async () => {
  const jpg = new Uint8Array(crypto.randomBytes(30_000));
  const w = fakeWorld({ [DEV]: { simOpts: { lanes: 6, thumbs: { 'a.jpg': jpg, 'v.mp4': jpg } } } });
  const up = createP2PUploader(w.deps);
  assert.equal(await up.thumbsSupported(piDevice(DEV)), true);
  const blobs = await Promise.all(['a.jpg', 'v.mp4'].map((n) => up.getThumbP2P(piDevice(DEV), n)));
  assert.deepEqual(new Uint8Array(await blobs[1].arrayBuffer()), jpg);
  await assert.rejects(up.getThumbP2P(piDevice(DEV), 'nope.jpg'), { reason: 'not-found' });
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(w.peers.length, 1, 'previews use the main connection only (no lanes)');
  assert.equal((await up.sendFileP2P(piDevice(DEV), new File([await jpeg(1000).arrayBuffer()], 'up.jpg'))).ok, true);
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(w.peers.filter((pc) => pc.label === RTC_CHANNEL_LABEL).length, 1, 'the upload reused the preview connection');
  assert.ok(w.peers.length > 1, 'lanes start with the first file');
  up.closeAll();
});

test('uploader previews: older display says unsupported; feature off never connects', async () => {
  const w = fakeWorld({ [DEV]: {} });
  const up = createP2PUploader(w.deps);
  assert.equal(await up.thumbsSupported(piDevice(DEV)), false);
  await assert.rejects(up.getThumbP2P(piDevice(DEV), 'a.jpg'), { reason: 'thumbs-unsupported' });
  up.closeAll();
  const off = createP2PUploader({ ...w.deps, getP2PConfig: () => ({ enabled: false, iceServers: [] }) });
  const before = w.peers.length;
  await assert.rejects(off.getThumbP2P(piDevice(DEV), 'a.jpg'), { reason: 'p2p-disabled' });
  assert.equal(w.peers.length, before);
});

test('uploader: full file and Freeze share the preview connection', async () => {
  const pic = new Uint8Array(crypto.randomBytes(40_000));
  const w = fakeWorld({ [DEV]: { simOpts: { thumbs: { 'a.jpg': pic }, media: { 'a.jpg': { bytes: pic, mime: 'image/jpeg' } } } } });
  const up = createP2PUploader(w.deps);
  assert.deepEqual(await up.remoteFeatures(piDevice(DEV)), { thumbs: true, media: true });
  await up.getThumbP2P(piDevice(DEV), 'a.jpg');
  const full = await up.getMediaP2P(piDevice(DEV), 'a.jpg');
  assert.deepEqual(new Uint8Array(await full.arrayBuffer()), pic);
  assert.deepEqual(await up.freezeP2P(piDevice(DEV), { set: true, file: 'a.jpg' }), { ok: true, file: 'a.jpg' });
  assert.equal(w.peers.length, 1, 'one connection for previews, full file and Freeze');
  up.closeAll();
});

test('17/18. legacy display or feature off: clear message, no connection attempted', async () => {
  const w = fakeWorld();
  const up = createP2PUploader(w.deps);
  const legacy = await up.sendFileP2P(piDevice(DEV, { p2p: { ready: false, reason: 'p2p-unsupported' } }), new File([await jpeg(100).arrayBuffer()], 'a.jpg'));
  assert.equal(legacy.ok, false);
  assert.equal(legacy.error, UNSUPPORTED_TEXT);
  assert.equal(UNSUPPORTED_TEXT, 'This display does not support remote uploads yet. Please update the display software or connect to the same Wi-Fi network.');
  const off = createP2PUploader({ ...w.deps, getP2PConfig: () => ({ enabled: false, iceServers: [] }) });
  const r = await off.sendFileP2P(piDevice(DEV), new File([await jpeg(100).arrayBuffer()], 'a.jpg'));
  assert.equal(r.reason, 'p2p-disabled');
  assert.equal(w.peers.length, 0, 'no RTCPeerConnection was created');
  assert.equal(w.sessions.size, 0, 'no signaling happened');
});

test('NAT traversal failure: the required message, failure reported, nothing relayed', async () => {
  const w = fakeWorld({ [DEV]: { iceFails: true } });
  const r = await createP2PUploader(w.deps).sendFileP2P(piDevice(DEV), new File([await jpeg(100).arrayBuffer()], 'a.jpg'));
  assert.equal(r.ok, false);
  assert.equal(r.error, 'Unable to establish a direct connection to this display. The network may restrict peer-to-peer communication. Try another network or upload using the same Wi-Fi as the display.');
  assert.ok(w.reports.some((x) => x.state === 'failed' && x.reason === 'nat-traversal-failed'));
  assert.equal(w.peers[0].connectionState, 'closed');
});

test('signaling timeout, wrong peer identity and cancel are reported clearly', async () => {
  const w = fakeWorld({ [DEV]: { noAnswer: true } });
  const orig = w.deps.createRtcSession;
  w.deps.createRtcSession = async (...a) => { const s = await orig(...a); w.sessions.get(s.session.id).expiresAt = Date.now() + 30; return { session: { ...s.session, expiresAt: Date.now() + 30 } }; };
  const r = await createP2PUploader(w.deps).sendFileP2P(piDevice(DEV), new File([await jpeg(100).arrayBuffer()], 'a.jpg'));
  assert.equal(r.reason, 'answer-timeout');

  const w2 = fakeWorld({ [DEV]: { behaviour: { wrongDeviceId: 'fedcba9876543210' } } });
  const r2 = await createP2PUploader(w2.deps).sendFileP2P(piDevice(DEV), new File([await jpeg(100).arrayBuffer()], 'a.jpg'));
  assert.equal(r2.error, P2P_TEXT['wrong-device']);
  assert.equal(w2.sims[0].saved.length, 0);

  const w3 = fakeWorld({ [DEV]: { simOpts: { window: 64 * 1024 } } });
  const ac = new AbortController();
  const r3 = await createP2PUploader(w3.deps).sendFileP2P(piDevice(DEV), new File([await jpeg(3 * 1024 * 1024).arrayBuffer()], 'v.jpg'), {
    signal: ac.signal, onUpdate: (u) => { if (u.phase === 'uploading' && u.loaded > 100_000) ac.abort(); },
  });
  assert.equal(r3.phase, 'cancelled');
  assert.match(r3.error, /discards the incomplete file/);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(w3.sims[0].saved.length, 0);
});

test('15/16. several displays, even with the SAME private IP, each get their own authenticated session', async () => {
  const A = 'aaaaaaaaaaaaaaaa';
  const B = 'bbbbbbbbbbbbbbbb';
  const w = fakeWorld({ [A]: {}, [B]: {} });
  const up = createP2PUploader(w.deps);
  const fa = new File([await jpeg(5000).arrayBuffer()], 'for-a.jpg');
  const fb = new File([await jpeg(6000).arrayBuffer()], 'for-b.jpg');
  assert.equal((await up.sendFileP2P(piDevice(A, { ip: '192.168.1.50' }), fa)).ok, true);
  assert.equal((await up.sendFileP2P(piDevice(B, { ip: '192.168.1.50' }), fb)).ok, true);
  const simA = w.sims.find((s) => s.deviceId === A);
  const simB = w.sims.find((s) => s.deviceId === B);
  assert.deepEqual(simA.saved.map((s) => s.name), ['for-a.jpg']);
  assert.deepEqual(simB.saved.map((s) => s.name), ['for-b.jpg']);
  assert.equal(new Set([...w.sessions.values()].map((s) => s.id)).size, 2);
  up.closeAll();
});

test('file size: only an older display has a limit; the type is checked before connecting', async () => {
  const w = fakeWorld({ [DEV]: { simOpts: { maxFileBytes: 499 * 1024 * 1024 } } });
  w.deps.fileChecksum = async () => 'a'.repeat(64);
  const up = createP2PUploader(w.deps);
  const huge = { name: 'big.mp4', size: 500 * 1024 * 1024, type: 'video/mp4' };
  assert.equal((await up.sendFileP2P(piDevice(DEV), new File([new Uint8Array(20)], 'notes.txt'))).reason, 'unsupported-type');
  assert.equal(w.peers.length, 0);
  const r = await up.sendFileP2P(piDevice(DEV), huge);
  assert.equal(r.reason, 'too-large');
  assert.match(r.error, /older software/);
  assert.equal(w.sims[0].saved.length, 0);
  up.closeAll();
});
