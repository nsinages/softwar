// WebRTC signaling through the real API handlers (api/transfer.js rtc-*, api/pi/sync.js rtc-*,
// api/devices.js, api/cron/cleanup.js) against real PostgreSQL with every migration applied.
// Simulated browsers and Pis; connection METADATA only — these tests also check that nothing
// resembling media can be pushed through signaling.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupEnv, Client } from './helpers/harness.js';
import { proofInput } from '../shared/rtcFrames.js';
import { FAKE_OFFER } from './helpers/rtcPiSimulator.js';

let database; let db; let auth; let devices; let sync; let transfer; let cron; let rtcLib;

before(async () => {
  database = await setupEnv();
  db = await import('../api/_lib/db.js');
  ({ default: auth } = await import('../api/auth.js'));
  ({ default: devices } = await import('../api/devices.js'));
  ({ default: sync } = await import('../api/pi/sync.js'));
  ({ default: transfer } = await import('../api/transfer.js'));
  ({ default: cron } = await import('../api/cron/cleanup.js'));
  rtcLib = await import('../api/_lib/rtc.js');
});
after(async () => {
  delete process.env.NSIGNAGE_P2P_ENABLED;
  await db.closeDb();
  await database.close();
});

const sql = (fn) => db.asSystem(fn);
/** Backdate a session as the database owner: its bindings are immutable for the API role (trigger). */
async function backdate(id, setClause) {
  await database.db.exec(`alter table nsignage.rtc_sessions disable trigger rtc_sessions_guard;
    update nsignage.rtc_sessions set ${setClause} where id = '${id}';
    alter table nsignage.rtc_sessions enable trigger rtc_sessions_guard;`);
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const enable = () => { process.env.NSIGNAGE_P2P_ENABLED = 'true'; };
const disable = () => { delete process.env.NSIGNAGE_P2P_ENABLED; };

const ANSWER = FAKE_OFFER.replace('a=setup:actpass', 'a=setup:active')
  .replace(/a=candidate:2[^\r]*\r\n/, '').replace('a1b2c3d4.local', '192.168.1.50');
const RTC_READY = { protocol: 1, version: '1.0.0', state: 'ready' };

class Pi extends Client {
  constructor(ip, { localIp = '192.168.1.50' } = {}) {
    super('pi', ip);
    this.deviceId = crypto.randomBytes(8).toString('hex');
    this.secret = crypto.randomBytes(32).toString('base64url');
    this.localIp = localIp;
  }
  auth(secret = this.secret) { return { authorization: `Bearer ${secret}` }; }
  sync(extra = {}) {
    return this.call(sync, { method: 'POST', origin: null, headers: this.auth(), body: {
      deviceId: this.deviceId, username: 'nsignage', hostname: 'shop', localIp: this.localIp, port: 5000, media: [], agentVersion: '2.1-ns2', ...extra } });
  }
  rtc(action, body = {}, secret) {
    return this.call(sync, { method: 'POST', origin: null, query: { action }, headers: this.auth(secret), body: { deviceId: this.deviceId, ...body } });
  }
}

async function ownerWithPi(name, piOpts) {
  const ip = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
  const owner = new Client(name, ip);
  assert.equal((await owner.call(auth, { method: 'POST', query: { action: 'register' }, body: { username: name, password: 'correct horse battery' } })).status, 200);
  const pi = new Pi(ip, piOpts);
  assert.equal((await pi.sync()).status, 200);
  const f = await owner.call((await import('../api/find.js')).default);
  const found = f.body.devices.find((d) => d.deviceId === pi.deviceId);
  assert.equal((await owner.call(devices, { method: 'POST', body: { claimNonce: found.claimNonce, name: 'Shop' } })).status, 200);
  return { owner, pi };
}

const offer = (owner, deviceId, sdp = FAKE_OFFER) => owner.call(transfer, { method: 'POST', query: { action: 'rtc-offer' }, body: { deviceId, sdp } });
const session = (owner, id) => owner.call(transfer, { query: { action: 'rtc-session', id } });
const name = () => `rtc${crypto.randomBytes(4).toString('hex')}`;

// ---- 18. feature flag disabled ---------------------------------------------------------

test('feature flag off: no WebRTC anywhere, no new tables touched, existing responses unchanged', async () => {
  disable();
  const { owner, pi } = await ownerWithPi(name());
  const list = await owner.call(devices);
  assert.deepEqual(list.body.p2p, { enabled: false });
  assert.equal(list.body.devices[0].p2p, undefined);
  const s = await pi.sync({ rtc: RTC_READY });
  assert.deepEqual(s.body.rtc, { enabled: false });
  assert.equal((await pi.sync()).body.rtc, undefined, 'a REV4 sync gets exactly the old response');
  const [{ n }] = await sql((t) => t`select count(*)::int as n from nsignage.device_rtc where device_id = ${pi.deviceId}`);
  assert.equal(n, 0);
  const o = await offer(owner, pi.deviceId);
  assert.equal(o.status, 409);
  assert.equal(o.body.reason, 'p2p-disabled');
  assert.equal((await owner.call(transfer, { method: 'POST', query: { action: 'rtc-arm' }, body: { deviceIds: [pi.deviceId] } })).body.reason, 'p2p-disabled');
});

// ---- 17. legacy Pi ------------------------------------------------------------------------

test('a REV4 Pi (no WebRTC service) is never marked ready just because it is online', async () => {
  enable();
  const { owner, pi } = await ownerWithPi(name());
  assert.equal((await pi.sync()).body.rtc, undefined);
  const list = await owner.call(devices);
  assert.equal(list.body.devices[0].status, 'online');
  assert.deepEqual(list.body.devices[0].p2p, { ready: false, reason: 'p2p-unsupported' });
  const o = await offer(owner, pi.deviceId);
  assert.equal(o.status, 409);
  assert.equal(o.body.reason, 'p2p-unsupported');
  assert.equal(o.body.error, 'This display does not support remote uploads yet. Please update the display software or connect to the same Wi-Fi network.');
  // an unsupported protocol or an "unavailable" service is not ready either
  await pi.sync({ rtc: { protocol: 7, state: 'ready' } });
  assert.equal((await owner.call(devices)).body.devices[0].p2p.ready, false);
  assert.equal((await pi.rtc('rtc-poll')).body.rtc.enabled, true, 'reported service may poll');
});

// ---- 4. signaling, full lifecycle ------------------------------------------------------------

test('signaling lifecycle: offer → Pi (via sync) → answer → browser → connected → completed; SDP wiped at the end', async () => {
  enable();
  const { owner, pi } = await ownerWithPi(name());
  const first = await pi.sync({ rtc: RTC_READY });
  assert.deepEqual({ ...first.body.rtc, iceServers: undefined }, { enabled: true, protocol: 1, armed: false, armedUntil: null, offers: [], pending: 0, iceServers: undefined });
  const list = await owner.call(devices);
  assert.deepEqual(list.body.devices[0].p2p, { ready: true, protocol: 1 });
  assert.ok(list.body.p2p.iceServers.every((s) => /^stuns?:/.test(s.urls)), 'STUN only');

  const o = await offer(owner, pi.deviceId);
  assert.equal(o.status, 200, JSON.stringify(o.body));
  const s = o.body.session;
  assert.equal(s.state, 'offered');
  assert.equal(s.answerSdp, null);
  assert.ok(s.expiresAt > Date.now() && s.validUntil >= s.expiresAt);
  assert.equal(s.limits.maxFileBytes, Number.MAX_SAFE_INTEGER, "no size limit");
  assert.equal(JSON.stringify(o.body).includes('proofNonce'), false, 'the browser never sees the Pi-side nonce');

  const delivered = (await pi.sync({ rtc: RTC_READY })).body.rtc.offers;
  assert.equal(delivered.length, 1);
  const d = delivered[0];
  assert.equal(d.sessionId, s.id);
  assert.equal(d.offerSdp, FAKE_OFFER);
  assert.equal(sha(proofInput(d.sessionId, d.proofNonce)), s.proofHash, 'browser-side proof hash matches the Pi-side nonce');
  assert.equal(d.operation, 'upload');
  assert.equal((await pi.sync({ rtc: RTC_READY })).body.rtc.offers.length, 0, 'an offer is handed out once');
  assert.equal((await session(owner, s.id)).body.session.state, 'delivered');

  const a = await pi.rtc('rtc-answer', { sessionId: s.id, sdp: ANSWER });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal((await pi.rtc('rtc-answer', { sessionId: s.id, sdp: ANSWER })).status, 409, 'replayed answer refused');
  const got = (await session(owner, s.id)).body.session;
  assert.equal(got.state, 'answered');
  assert.equal(got.answerSdp, ANSWER);

  const c = await owner.call(transfer, { method: 'POST', query: { action: 'rtc-report' }, body: { sessionId: s.id, state: 'connected', localCandidateType: 'srflx', remoteCandidateType: 'host' } });
  assert.equal(c.body.session.state, 'connected');
  assert.equal(c.body.session.answerSdp, null, 'answer cleared once used');
  const done = await owner.call(transfer, { method: 'POST', query: { action: 'rtc-report' }, body: { sessionId: s.id, state: 'completed', filesSaved: 2, bytesSaved: 1234 } });
  assert.equal(done.body.session.state, 'completed');
  const [row] = await sql((t) => t`select * from nsignage.rtc_sessions where id = ${s.id}`);
  assert.deepEqual([row.offer_sdp, row.answer_sdp, row.proof_nonce], [null, null, null]);
  assert.deepEqual([row.local_candidate_type, row.remote_candidate_type, row.files_saved, Number(row.bytes_saved)], ['srflx', 'host', 2, 1234]);
});

// ---- 5/6. ownership isolation and unauthorized access ----------------------------------------

test('only the owner can create, read, report or cancel sessions; Pis only see their own', async () => {
  enable();
  const { owner, pi } = await ownerWithPi(name());
  const { owner: mallory, pi: piB } = await ownerWithPi(name());
  await pi.sync({ rtc: RTC_READY });
  await piB.sync({ rtc: RTC_READY });
  const s = (await offer(owner, pi.deviceId)).body.session;

  assert.equal((await offer(mallory, pi.deviceId)).status, 404, "another customer cannot offer to someone else's Pi");
  assert.equal((await session(mallory, s.id)).status, 404);
  assert.equal((await mallory.call(transfer, { method: 'POST', query: { action: 'rtc-cancel' }, body: { sessionId: s.id } })).status, 404);
  assert.equal((await mallory.call(transfer, { method: 'POST', query: { action: 'rtc-report' }, body: { sessionId: s.id, state: 'failed' } })).status, 404);
  assert.deepEqual((await mallory.call(transfer, { method: 'POST', query: { action: 'rtc-arm' }, body: { deviceIds: [pi.deviceId] } })).body.armed, []);

  const anon = new Client('anon');
  assert.equal((await offer(anon, pi.deviceId)).status, 401);
  assert.equal((await session(anon, s.id)).status, 401);
  assert.equal((await owner.call(transfer, { method: 'POST', query: { action: 'rtc-offer' }, origin: 'https://evil.example', body: { deviceId: pi.deviceId, sdp: FAKE_OFFER } })).status, 403);

  // Pi B never receives Pi A's offer and cannot answer it; wrong secrets are refused
  assert.equal((await piB.sync({ rtc: RTC_READY })).body.rtc.offers.length, 0);
  await pi.sync({ rtc: RTC_READY });
  assert.equal((await piB.rtc('rtc-answer', { sessionId: s.id, sdp: ANSWER })).status, 404);
  assert.equal((await pi.rtc('rtc-poll', {}, 'x'.repeat(43))).status, 401);
  assert.equal((await pi.rtc('rtc-answer', { sessionId: s.id, sdp: ANSWER }, piB.secret)).status, 401);
  assert.equal((await pi.rtc('rtc-nonsense')).status, 404);
  // a device id that never synced cannot use the rtc actions (no registration through them)
  const ghost = new Pi('203.0.113.9');
  assert.equal((await ghost.rtc('rtc-poll')).status, 401);
  const [{ n }] = await sql((t) => t`select count(*)::int as n from nsignage.devices where id = ${ghost.deviceId}`);
  assert.equal(n, 0);
});

// ---- 7. expiry, replay ------------------------------------------------------------------------

test('session expiry (in-process database only): an unanswered offer expires, is never delivered and cannot be answered', async (t) => {
  if (database.external) { t.skip('needs the database owner to backdate rows'); return; }
  enable();
  const { owner, pi } = await ownerWithPi(name());
  await pi.sync({ rtc: RTC_READY });
  const s = (await offer(owner, pi.deviceId)).body.session;
  await assert.rejects(sql((t) => t`update nsignage.rtc_sessions set expires_at = now() + interval '1 day' where id = ${s.id}`),
    { reason: 'forbidden' }, 'nobody can extend a session through the API role');
  await backdate(s.id, "created_at = now() - interval '10 minutes', expires_at = now() - interval '1 second'");
  assert.equal((await session(owner, s.id)).body.session.state, 'expired');
  assert.equal((await pi.sync({ rtc: RTC_READY })).body.rtc.offers.length, 0);
  // delivered then expired → answer refused
  const s2 = (await offer(owner, pi.deviceId)).body.session;
  assert.equal((await pi.sync({ rtc: RTC_READY })).body.rtc.offers.length, 1);
  await backdate(s2.id, "created_at = now() - interval '10 minutes', expires_at = now() - interval '1 second'");
  const late = await pi.rtc('rtc-answer', { sessionId: s2.id, sdp: ANSWER });
  assert.equal(late.status, 409);
  assert.equal(late.body.reason, 'session-expired');
  // an offer the Pi never received cannot be answered either
  const s3 = (await offer(owner, pi.deviceId)).body.session;
  assert.equal((await pi.rtc('rtc-answer', { sessionId: s3.id, sdp: ANSWER })).status, 409);
  // cron: expires, wipes SDP, purges old rows
  const r = await owner.call(cron, { headers: { authorization: 'Bearer cron-secret-for-tests' } });
  assert.equal(r.status, 200);
  assert.ok(r.body.rtc.expired >= 1);
  const [row] = await sql((t) => t`select state, offer_sdp from nsignage.rtc_sessions where id = ${s.id}`);
  assert.deepEqual(row, { state: 'expired', offer_sdp: null });
  await backdate(s.id, "created_at = now() - interval '8 days', expires_at = now() - interval '8 days' + interval '90 seconds', valid_until = now() - interval '7 days'");
  await owner.call(cron, { headers: { authorization: 'Bearer cron-secret-for-tests' } });
  assert.equal((await sql((t) => t`select 1 from nsignage.rtc_sessions where id = ${s.id}`)).length, 0);
});

test('session limits per display and re-delivery of a lost offer only to the same Pi', async () => {
  enable();
  const { owner, pi } = await ownerWithPi(name());
  await pi.sync({ rtc: RTC_READY });
  assert.equal((await offer(owner, pi.deviceId)).status, 200);
  const s2 = (await offer(owner, pi.deviceId)).body.session;
  const third = await offer(owner, pi.deviceId);
  assert.equal(third.status, 429);
  assert.equal(third.body.reason, 'too-many-sessions');
  assert.equal((await owner.call(transfer, { method: 'POST', query: { action: 'rtc-cancel' }, body: { sessionId: s2.id } })).body.session.state, 'cancelled');
  assert.equal((await offer(owner, pi.deviceId)).status, 200, 'cancelling frees the slot');
  const firstDelivery = (await pi.sync({ rtc: RTC_READY })).body.rtc.offers;
  assert.equal(firstDelivery.length, 2);
  await sql((t) => t`update nsignage.rtc_sessions set delivered_at = now() - interval '30 seconds' where device_id = ${pi.deviceId} and state = 'delivered'`);
  assert.equal((await pi.sync({ rtc: RTC_READY })).body.rtc.offers.length, 2, 'unanswered offers are re-sent to the same Pi');
});

// ---- 8. SDP / ICE validation, 19. no media through signaling ----------------------------------

test('SDP validation: one data channel, DTLS fingerprint, no relay candidates, size and charset limits', () => {
  const { validateSdp } = rtcLib;
  assert.equal(validateSdp(FAKE_OFFER, 'offer'), FAKE_OFFER);
  assert.equal(validateSdp(ANSWER, 'answer'), ANSWER);
  const bad = (sdp, kind = 'offer') => assert.throws(() => validateSdp(sdp, kind), (e) => e.status === 400 && e.reason === 'bad-sdp');
  bad(FAKE_OFFER.replace('m=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'm=audio 9 UDP/TLS/RTP/SAVPF 111'));
  bad(`${FAKE_OFFER}m=video 9 UDP/TLS/RTP/SAVPF 96\r\n`);
  bad(FAKE_OFFER.replace('typ srflx', 'typ relay'));
  bad(FAKE_OFFER.replace(/a=fingerprint[^\r]*\r\n/, ''));
  bad(FAKE_OFFER, 'answer');                                     // actpass is not a valid answer role
  bad(ANSWER.replace('a=setup:active', 'a=setup:actpass'), 'answer');
  bad(FAKE_OFFER.replace(/a=candidate[^\r]*\r\n/g, ''));         // no candidates: STUN/ICE gathering failed
  bad(FAKE_OFFER.replace(/ udp /g, ' tcp '));                    // TCP-only is not enough
  bad(FAKE_OFFER.replace('s=-', 's=café'));
  bad(FAKE_OFFER.replace('v=0', 'v=1'));
  bad(`${FAKE_OFFER}a=x-media:${'A'.repeat(17000)}\r\n`);
  bad(12345);
});

test('no media can travel through signaling: oversized or base64 payloads are refused and nothing extra is stored', async () => {
  enable();
  const { owner, pi } = await ownerWithPi(name());
  await pi.sync({ rtc: RTC_READY });
  const mediaB64 = crypto.randomBytes(300_000).toString('base64');
  const r1 = await offer(owner, pi.deviceId, `${FAKE_OFFER}a=x-data:${mediaB64}\r\n`);
  assert.equal(r1.status, 400);
  assert.equal(r1.body.reason, 'bad-sdp');
  const r2 = await owner.call(transfer, { method: 'POST', query: { action: 'rtc-offer' }, body: { deviceId: pi.deviceId, sdp: FAKE_OFFER, file: mediaB64, chunk: mediaB64 } });
  assert.equal(r2.status, 200);
  const [row] = await sql((t) => t`select * from nsignage.rtc_sessions where id = ${r2.body.session.id}`);
  assert.ok(JSON.stringify(row).length < 4000, 'only the SDP and small metadata are stored');
  // schema: no binary columns, SDP capped at 16 KiB
  const cols = await sql((t) => t`select column_name, data_type from information_schema.columns
                                   where table_schema = 'nsignage' and table_name in ('rtc_sessions', 'device_rtc')`);
  assert.ok(!cols.some((c) => ['bytea', 'jsonb', 'json'].includes(c.data_type)), JSON.stringify(cols));
  await pi.sync({ rtc: RTC_READY });
  const big = await pi.rtc('rtc-answer', { sessionId: r2.body.session.id, sdp: `${ANSWER}a=x-data:${mediaB64}\r\n` });
  assert.equal(big.status, 400);
});

// ---- arming, long-poll, Pi lifecycle reports ------------------------------------------------

test('arming: the Upload page arms only ready, owned displays; armed Pis get offers through rtc-poll', async () => {
  enable();
  const { owner, pi } = await ownerWithPi(name());
  await pi.sync({ rtc: RTC_READY });
  const legacy = (await ownerWithPi(name())).pi;
  const arm = await owner.call(transfer, { method: 'POST', query: { action: 'rtc-arm' }, body: { deviceIds: [pi.deviceId, legacy.deviceId, 'nonsense'] } });
  assert.deepEqual(arm.body.armed, [pi.deviceId]);
  const p0 = await pi.rtc('rtc-poll', { waitSeconds: 0 });
  assert.equal(p0.body.rtc.armed, true);
  assert.equal(p0.body.rtc.offers.length, 0);
  const s = (await offer(owner, pi.deviceId)).body.session;
  // the cloud agent's sync can leave offers for the WebRTC service (deliverOffers: false)
  const viaSync = (await pi.sync({ rtc: { ...RTC_READY, deliverOffers: false } })).body.rtc;
  assert.deepEqual([viaSync.offers.length, viaSync.pending, viaSync.armed], [0, 1, true]);
  const p1 = await pi.rtc('rtc-poll', { waitSeconds: 0 });
  assert.deepEqual(p1.body.rtc.offers.map((o) => o.sessionId), [s.id]);
  await pi.rtc('rtc-answer', { sessionId: s.id, sdp: ANSWER });
  assert.equal((await pi.rtc('rtc-report', { sessionId: s.id, state: 'connected' })).body.state, 'connected');
  assert.equal((await pi.rtc('rtc-report', { sessionId: s.id, state: 'closed', filesSaved: 1, bytesSaved: 10 })).body.state, 'completed');
  assert.equal((await session(owner, s.id)).body.session.state, 'completed');
});

// ---- 16. identical private IPs, ownership changes ---------------------------------------------

test('two Pis with the SAME private IP: routing is by device id, never by IP', async () => {
  enable();
  const { owner, pi: a } = await ownerWithPi(name(), { localIp: '192.168.0.10' });
  const { owner: other, pi: b } = await ownerWithPi(name(), { localIp: '192.168.0.10' });
  await a.sync({ rtc: RTC_READY });
  await b.sync({ rtc: RTC_READY });
  const sa = (await offer(owner, a.deviceId)).body.session;
  const sb = (await offer(other, b.deviceId)).body.session;
  assert.deepEqual((await a.sync({ rtc: RTC_READY })).body.rtc.offers.map((o) => o.sessionId), [sa.id]);
  assert.deepEqual((await b.sync({ rtc: RTC_READY })).body.rtc.offers.map((o) => o.sessionId), [sb.id]);
});

test('a removed display never receives offers created by its former owner', async () => {
  enable();
  const { owner, pi } = await ownerWithPi(name());
  await pi.sync({ rtc: RTC_READY });
  const s = (await offer(owner, pi.deviceId)).body.session;
  assert.equal((await owner.call(devices, { method: 'DELETE', query: { deviceId: pi.deviceId } })).status, 200);
  const r = await pi.sync({ rtc: RTC_READY });
  assert.deepEqual(r.body.rtc, { enabled: false }, 'an unclaimed Pi gets no offers');
  assert.equal((await session(owner, s.id)).body.session.state, 'offered');
});

// ---- 1/2. existing flows still work with the flag on ------------------------------------------

test('with the flag on, Find IP and Add Device behave exactly as before', async () => {
  enable();
  const { owner, pi } = await ownerWithPi(name());
  const list = await owner.call(devices);
  assert.equal(list.body.devices.length, 1);
  assert.equal(list.body.devices[0].deviceId, pi.deviceId);
  assert.equal(list.body.devices[0].ip, '192.168.1.50');
  assert.equal((await pi.sync()).body.registered, true);
});
