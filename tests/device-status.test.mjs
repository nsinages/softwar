// Remote device online status (REV5 WebRTC fix).
//
// Online = the Pi's authenticated cloud heartbeat (api/pi/sync.js), never "this browser could
// reach the Pi's private IP". Same-Wi-Fi reachability and WebRTC readiness are separate facts.
//
// Part 1: the browser-side rule every page uses (src/utils/deviceStatus.js) and the upload
//         route decision (src/api/p2pUploader.js), as pure functions.
// Part 2: the real API handlers against PostgreSQL with every migration applied: heartbeat
//         fields in the device list, ownership, the pilot allowlist and the Pi's rtc report.
// Simulated Pis and browsers: no Raspberry Pi hardware is involved.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  deviceState, isOnline, isOffline, statusCounts, cloudStatusEntry, heartbeatFrom, heartbeatFresh,
  heartbeatAt, lanState, p2pState, DEFAULT_ONLINE_WINDOW_MS,
} from '../src/utils/deviceStatus.js';
import { chooseUploadRoute, remoteMethod, UNSUPPORTED_TEXT, P2P_TEXT } from '../src/api/p2pUploader.js';
import { setupEnv, Client } from './helpers/harness.js';
import { FAKE_OFFER } from './helpers/rtcPiSimulator.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

/** A cloud display as cloudApi.toStoreDevice() stores it; heartbeat ageMs on the server clock. */
function cloudDevice(id, { ageMs = 10_000, receivedAgoMs = 0, p2p = null, registration = 'verified', windowMs = 180_000 } = {}) {
  return {
    id: `cloud-${id}`, cloud: true, piDeviceId: id, registration, ip: '192.168.1.50', port: 5000,
    heartbeat: ageMs === null ? null : heartbeatFrom({ heartbeatAgeMs: ageMs, onlineWindowMs: windowMs }, NOW - receivedAgoMs),
    p2p,
  };
}
const lanOk = { ok: true, data: { status: 'online', hostname: 'shop' }, latency: 12, checkedAt: new Date(NOW - 5_000) };
const lanFail = { ok: false, error: 'Cannot reach 192.168.1.50 from this browser.', latency: 5000, checkedAt: new Date(NOW - 5_000) };
const LEGACY_NO_RECEIVER = {
  ready: false, reason: 'no-receiver',
  message: 'Receiver service is not installed: this display\'s secure upload service has never contacted the website.',
};

// ---- Part 1: one status rule -------------------------------------------------------------

test('same-network Pi: answers this browser directly → online (even with a stale heartbeat)', () => {
  const d = cloudDevice('a1', { ageMs: 30 * MIN });
  const st = cloudStatusEntry(d, { lan: lanOk, now: NOW });
  assert.equal(st.ok, true);
  assert.equal(st.source, 'lan');
  assert.equal(deviceState(d, { [d.id]: st }, NOW), 'online');
  assert.equal(lanState(d, st), 'reachable');
});

test('different-network Pi with a fresh authenticated heartbeat → online', () => {
  const d = cloudDevice('a2', { ageMs: 20_000 });
  assert.equal(deviceState(d, {}, NOW), 'online', 'no LAN check needed at all');
  const st = cloudStatusEntry(d, { lan: null, now: NOW });
  assert.equal(st.ok, true);
  assert.equal(st.source, 'heartbeat');
});

test('fresh heartbeat + FAILED LAN probe stays online; LAN is reported separately as unreachable', () => {
  const d = cloudDevice('a3', { ageMs: 45_000 });
  const st = cloudStatusEntry(d, { lan: lanFail, now: NOW });
  assert.equal(st.ok, true);
  assert.equal(st.online, true);
  assert.equal(st.error, undefined, 'no "unreachable" error on an online display');
  assert.equal(st.lan.ok, false);
  assert.equal(lanState(d, st), 'unreachable');
  assert.equal(deviceState(d, { [d.id]: st }, NOW), 'online');
  // a cached failed probe from an earlier visit must not flip it either
  assert.equal(isOnline(d, { [d.id]: { ok: false, lan: lanFail } }, NOW), true);
});

test('heartbeat freshness tolerates the 60 s idle sync plus jitter, and a wrong browser clock', () => {
  assert.equal(DEFAULT_ONLINE_WINDOW_MS, 180_000);
  // last sync 61 s ago (one idle interval + 1 s jitter), 2 min ago (one missed sync): online
  assert.equal(heartbeatFresh(cloudDevice('j1', { ageMs: 61_000 }), NOW), true);
  assert.equal(heartbeatFresh(cloudDevice('j2', { ageMs: 120_000 }), NOW), true);
  // three missed syncs: offline
  assert.equal(heartbeatFresh(cloudDevice('j3', { ageMs: 181_000 }), NOW), false);
  // the age keeps growing after the answer arrived: 50 s old + 140 s since → offline
  assert.equal(heartbeatFresh(cloudDevice('j4', { ageMs: 50_000, receivedAgoMs: 140_000 }), NOW), false);
  // the browser's clock is ignored: only the server-measured age + local elapsed time count
  const skewed = cloudDevice('j5', { ageMs: 10_000 });
  assert.equal(heartbeatFresh(skewed, NOW + 5_000), true);
  assert.ok(Math.abs(heartbeatAt(skewed, NOW) - (NOW - 10_000)) < 1);
});

test('online Pi whose WebRTC service is unavailable remains online', () => {
  const d = cloudDevice('b1', { p2p: { ready: false, reason: 'p2p-unsupported' } });
  assert.equal(deviceState(d, {}, NOW), 'online');
  assert.equal(p2pState(d), 'unavailable');
  const st = cloudStatusEntry(d, { lan: lanFail, now: NOW });
  assert.equal(st.ok, true);
});

test('online Pi with WebRTC ready on another network: upload goes over WebRTC', () => {
  const d = cloudDevice('b2', { p2p: { ready: true } });
  assert.equal(p2pState(d), 'ready');
  const route = chooseUploadRoute({ lan: false, bridge: false, p2pEnabled: true, p2pReady: true });
  assert.deepEqual(route, { ready: true, method: 'p2p', p2p: true });
  assert.equal(remoteMethod({ p2pEnabled: true, p2pReady: true }), 'p2p');
});

test('expired heartbeat AND no LAN answer → offline, with a heartbeat-based message', () => {
  const d = cloudDevice('c1', { ageMs: 10 * MIN });
  const st = cloudStatusEntry(d, { lan: lanFail, now: NOW });
  assert.equal(st.ok, false);
  assert.match(st.error, /has not contacted the website for 10 min/);
  assert.equal(st.data.storage, null, 'no stale storage numbers on an offline display');
  assert.equal(deviceState(d, { [d.id]: st }, NOW), 'offline');
  // an old successful LAN answer (cached long ago) does not keep it online
  const oldLan = { ...lanOk, checkedAt: new Date(NOW - 20 * MIN) };
  assert.equal(deviceState(d, { [d.id]: { lan: oldLan } }, NOW), 'offline');
  // saved records and never-seen displays are not "offline"
  assert.equal(deviceState(cloudDevice('c2', { registration: 'saved' }), {}, NOW), 'saved');
  assert.equal(deviceState(cloudDevice('c3', { ageMs: null }), {}, NOW), 'unknown');
});

test('a newer heartbeat from Test/Media wins over the older device-list one', () => {
  const d = cloudDevice('c4', { ageMs: 10 * MIN, receivedAgoMs: 60_000 });
  const st = cloudStatusEntry(d, { lan: lanFail, cloud: { heartbeatAgeMs: 5_000, onlineWindowMs: 180_000, data: { current_media: 'a.jpg' } }, now: NOW });
  assert.equal(st.ok, true);
  assert.equal(st.data.current_media, 'a.jpg');
  assert.equal(deviceState(d, { [d.id]: st }, NOW), 'online');
});

test('same-Wi-Fi upload stays the first choice', () => {
  assert.equal(chooseUploadRoute({ lan: true, p2pEnabled: true, p2pReady: true }).method, 'lan');
  const viaBridge = chooseUploadRoute({ lan: false, bridge: true, p2pEnabled: true, p2pReady: true });
  assert.equal(viaBridge.method, 'bridge');
  assert.equal(viaBridge.p2p, true, 'WebRTC stays available as the fallback when the helper page does not answer');
  assert.equal(chooseUploadRoute({ lan: true, p2pEnabled: false }).method, 'lan');
});

test('remote upload is never blocked by the legacy receiver check', () => {
  // flag on + WebRTC ready: the old "Receiver service is not installed" result is irrelevant
  const ready = chooseUploadRoute({ p2pEnabled: true, p2pReady: true, legacy: LEGACY_NO_RECEIVER });
  assert.equal(ready.ready, true);
  assert.equal(ready.method, 'p2p');
  // flag on, display without WebRTC: a REV5 message, never the obsolete receiver text
  const notReady = chooseUploadRoute({ p2pEnabled: true, p2pReady: false, p2pReason: 'p2p-unsupported', legacy: LEGACY_NO_RECEIVER });
  assert.equal(notReady.ready, false);
  assert.equal(notReady.message, UNSUPPORTED_TEXT);
  assert.doesNotMatch(notReady.message, /Receiver service/);
  assert.equal(chooseUploadRoute({ p2pEnabled: true, p2pReason: 'display-offline' }).message, P2P_TEXT['display-offline']);
  assert.equal(remoteMethod({ p2pEnabled: true, p2pReady: false }), 'none');
  // compatibility: with remote uploads off, the old path and its result are unchanged
  assert.equal(chooseUploadRoute({ p2pEnabled: false, legacy: LEGACY_NO_RECEIVER }), LEGACY_NO_RECEIVER);
  assert.equal(remoteMethod({ p2pEnabled: false }), 'legacy');
  assert.equal(remoteMethod({ p2pEnabled: true, p2pReady: true, resume: true }), 'legacy', 'resuming an old transfer');
});

test('Dashboard, sidebar and Devices counts agree', () => {
  const devices = [
    cloudDevice('d1', { ageMs: 5_000 }),                          // remote, fresh heartbeat
    cloudDevice('d2', { ageMs: 30 * MIN }),                       // stale, LAN answers
    cloudDevice('d3', { ageMs: 30 * MIN }),                       // stale, LAN fails → offline
    cloudDevice('d4', { registration: 'saved' }),                 // saved record
    cloudDevice('d5', { ageMs: 40_000 }),                         // fresh, LAN fails
  ];
  const statusMap = {
    'cloud-d2': cloudStatusEntry(devices[1], { lan: lanOk, now: NOW }),
    'cloud-d3': cloudStatusEntry(devices[2], { lan: lanFail, now: NOW }),
    'cloud-d5': cloudStatusEntry(devices[4], { lan: lanFail, now: NOW }),
  };
  // Dashboard + sidebar (App.jsx): isOnline / isOffline over the shared statusMap
  const dashOnline = devices.filter((d) => isOnline(d, statusMap, NOW)).length;
  const dashOffline = devices.filter((d) => isOffline(d, statusMap, NOW)).length;
  // Devices page: statusCounts over the same map plus its own Test results
  const testResults = { 'cloud-d5': cloudStatusEntry(devices[4], { lan: lanFail, now: NOW }) };
  const counts = statusCounts(devices, { ...statusMap, ...testResults }, NOW);
  assert.deepEqual([dashOnline, dashOffline], [3, 1]);
  assert.equal(counts.online, dashOnline);
  assert.equal(counts.offline, dashOffline);
  assert.equal(counts.saved, 1);
});

test('local (non-cloud) mode is unchanged: the direct check is the only source', () => {
  const d = { id: 'local-1', ip: '192.168.1.9' };
  assert.equal(deviceState(d, {}, NOW), 'unknown');
  assert.equal(deviceState(d, { 'local-1': { ok: true } }, NOW), 'online');
  assert.equal(deviceState(d, { 'local-1': { ok: false } }, NOW), 'offline');
});

// ---- Part 2: the real API ------------------------------------------------------------------

let database; let db; let auth; let devicesApi; let deviceApi; let sync; let transfer; let find; let rtcLib;

before(async () => {
  database = await setupEnv();
  db = await import('../api/_lib/db.js');
  ({ default: auth } = await import('../api/auth.js'));
  ({ default: devicesApi } = await import('../api/devices.js'));
  ({ default: deviceApi } = await import('../api/device.js'));
  ({ default: sync } = await import('../api/pi/sync.js'));
  ({ default: transfer } = await import('../api/transfer.js'));
  ({ default: find } = await import('../api/find.js'));
  rtcLib = await import('../api/_lib/rtc.js');
});
after(async () => {
  delete process.env.NSIGNAGE_P2P_ENABLED;
  delete process.env.NSIGNAGE_P2P_DEVICES;
  await db.closeDb();
  await database.close();
});

const RTC_READY = { protocol: 1, version: '1.0.0', state: 'ready', deliverOffers: false };

class Pi extends Client {
  constructor(ip, localIp = '192.168.1.50') {
    super('pi', ip);
    this.deviceId = crypto.randomBytes(8).toString('hex');
    this.secret = crypto.randomBytes(32).toString('base64url');
    this.localIp = localIp;
  }
  sync(extra = {}) {
    return this.call(sync, { method: 'POST', origin: null, headers: { authorization: `Bearer ${this.secret}` }, body: {
      deviceId: this.deviceId, username: 'nsignage', hostname: 'shop', localIp: this.localIp, port: 5000, media: [],
      agentVersion: '2.1-ns2', ...extra } });
  }
}

/** Customer + Pi added on the same network, then the customer moves to ANOTHER network. */
async function ownerWithPi() {
  const name = `st${crypto.randomBytes(4).toString('hex')}`;
  const homeIp = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
  const owner = new Client(name, homeIp);
  assert.equal((await owner.call(auth, { method: 'POST', query: { action: 'register' }, body: { username: name, password: 'correct horse battery' } })).status, 200);
  const pi = new Pi(homeIp);
  assert.equal((await pi.sync()).status, 200);
  const f = await owner.call(find);
  const found = f.body.devices.find((d) => d.deviceId === pi.deviceId);
  assert.equal((await owner.call(devicesApi, { method: 'POST', body: { claimNonce: found.claimNonce, name: 'Shop' } })).status, 200);
  owner.ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`; // browser now on a different network
  return { owner, pi };
}

const ageMinutes = (pi, min) => db.asSystem((t) => t`update nsignage.devices set last_seen_at = now() - make_interval(mins => ${min}) where id = ${pi.deviceId}`);

test('API: a Pi syncing from another network is online for its owner, with a heartbeat age for the browser', async () => {
  delete process.env.NSIGNAGE_P2P_ENABLED;
  const { owner, pi } = await ownerWithPi();
  assert.equal((await pi.sync({ storage: { freeBytes: 5e9, totalBytes: 16e9, usedBytes: 1e9 } })).status, 200);
  const list = await owner.call(devicesApi);
  const d = list.body.devices.find((x) => x.deviceId === pi.deviceId);
  assert.equal(d.online, true);
  assert.equal(d.status, 'online');
  assert.ok(d.heartbeatAgeMs >= 0 && d.heartbeatAgeMs < 10_000);
  assert.equal(d.onlineWindowMs, 180_000);
  assert.ok(d.storage, 'storage refreshed by the sync');
  assert.equal(d.ip, '192.168.1.50');
  // the browser's rule agrees with the server
  const hb = heartbeatFrom(d, Date.now());
  assert.equal(heartbeatFresh({ heartbeat: hb }), true);
  const s = await owner.call(deviceApi, { query: { deviceId: pi.deviceId, action: 'status' } });
  assert.equal(s.status, 200);
  assert.equal(s.body.online, true);
  assert.ok(s.body.heartbeatAgeMs < 10_000);
  // a later sync refreshes IP and heartbeat
  pi.localIp = '192.168.1.77';
  await ageMinutes(pi, 2);
  assert.equal((await pi.sync()).status, 200);
  const again = (await owner.call(devicesApi)).body.devices.find((x) => x.deviceId === pi.deviceId);
  assert.equal(again.ip, '192.168.1.77');
  assert.ok(again.heartbeatAgeMs < 10_000);
});

test('API: an expired heartbeat reports offline', async () => {
  const { owner, pi } = await ownerWithPi();
  await ageMinutes(pi, 4);
  const d = (await owner.call(devicesApi)).body.devices.find((x) => x.deviceId === pi.deviceId);
  assert.equal(d.online, false);
  assert.equal(d.status, 'offline');
  assert.ok(d.heartbeatAgeMs >= 4 * MIN - 1000);
  assert.equal(d.storage, null);
  assert.equal(heartbeatFresh({ heartbeat: heartbeatFrom(d) }), false);
});

test('API: an online Pi with WebRTC ready is offered remote upload; an unready one stays online', async () => {
  process.env.NSIGNAGE_P2P_ENABLED = 'true';
  delete process.env.NSIGNAGE_P2P_DEVICES;
  try {
    const { owner, pi } = await ownerWithPi();
    const before = (await owner.call(devicesApi)).body.devices.find((x) => x.deviceId === pi.deviceId);
    assert.equal(before.online, true);
    assert.deepEqual(before.p2p, { ready: false, reason: 'p2p-unsupported' });
    const s = await pi.sync({ rtc: RTC_READY });
    assert.equal(s.body.rtc.enabled, true);
    const after = (await owner.call(devicesApi)).body.devices.find((x) => x.deviceId === pi.deviceId);
    assert.equal(after.online, true);
    assert.equal(after.p2p.ready, true);
    const o = await owner.call(transfer, { method: 'POST', query: { action: 'rtc-offer' }, body: { deviceId: pi.deviceId, sdp: FAKE_OFFER } });
    assert.equal(o.status, 200, JSON.stringify(o.body));
  } finally {
    delete process.env.NSIGNAGE_P2P_ENABLED;
  }
});

test('API: the Pi\'s rtc report is accepted as protocol 1 or "ns-upload/1"; anything else is not', () => {
  assert.equal(rtcLib.cleanRtcReport({ protocol: 'ns-upload/1', version: 'v4.2.30', state: 'ready', deliverOffers: false }).protocol, 1);
  assert.equal(rtcLib.cleanRtcReport({ protocol: 1, state: 'ready' }).protocol, 1);
  assert.equal(rtcLib.cleanRtcReport({ protocol: 'ns-upload/x', state: 'ready' }), null);
  assert.equal(rtcLib.cleanRtcReport({ protocol: 'upload/1', state: 'ready' }), null);
  assert.equal(rtcLib.cleanRtcReport({ protocol: '1', state: 'ready' }), null);
});

test('API: the pilot device allowlist is enforced', async () => {
  process.env.NSIGNAGE_P2P_ENABLED = 'true';
  try {
    const { owner, pi } = await ownerWithPi();
    process.env.NSIGNAGE_P2P_DEVICES = 'ffffffffffffffff';
    await pi.sync({ rtc: RTC_READY });
    const out = (await owner.call(devicesApi)).body.devices.find((x) => x.deviceId === pi.deviceId);
    assert.equal(out.online, true, 'outside the pilot: still online');
    assert.deepEqual(out.p2p, { ready: false, reason: 'p2p-unsupported' });
    const o = await owner.call(transfer, { method: 'POST', query: { action: 'rtc-offer' }, body: { deviceId: pi.deviceId, sdp: FAKE_OFFER } });
    assert.equal(o.status, 409);
    process.env.NSIGNAGE_P2P_DEVICES = `ffffffffffffffff, ${pi.deviceId.toUpperCase()}`;
    const inList = (await owner.call(devicesApi)).body.devices.find((x) => x.deviceId === pi.deviceId);
    assert.equal(inList.p2p.ready, true);
  } finally {
    delete process.env.NSIGNAGE_P2P_ENABLED;
    delete process.env.NSIGNAGE_P2P_DEVICES;
  }
});

test('API: another user can never see or use someone else\'s Pi', async () => {
  process.env.NSIGNAGE_P2P_ENABLED = 'true';
  try {
    const { pi } = await ownerWithPi();
    await pi.sync({ rtc: RTC_READY });
    const { owner: mallory } = await ownerWithPi();
    const list = (await mallory.call(devicesApi)).body.devices;
    assert.equal(list.some((x) => x.deviceId === pi.deviceId), false);
    assert.equal((await mallory.call(deviceApi, { query: { deviceId: pi.deviceId, action: 'status' } })).status, 404);
    const o = await mallory.call(transfer, { method: 'POST', query: { action: 'rtc-offer' }, body: { deviceId: pi.deviceId, sdp: FAKE_OFFER } });
    assert.equal(o.status, 404);
    const arm = await mallory.call(transfer, { method: 'POST', query: { action: 'rtc-arm' }, body: { deviceIds: [pi.deviceId] } });
    assert.deepEqual(arm.body.armed || [], []);
  } finally {
    delete process.env.NSIGNAGE_P2P_ENABLED;
  }
});
