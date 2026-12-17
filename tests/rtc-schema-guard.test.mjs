// NSIGNAGE_P2P_ENABLED=true on a backend whose database does NOT have the WebRTC signaling
// migration yet: the Pi's heartbeat (sync) and the customer's device list must keep working,
// the display must stay online, and remote uploads simply stay off.
// Own file (own process): the schema check is cached per process. In-process database only:
// the signaling tables are dropped here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setupEnv, Client } from './helpers/harness.js';

let database; let db; let auth; let devices; let sync; let find;

before(async () => {
  database = await setupEnv();
  db = await import('../api/_lib/db.js');
  ({ default: auth } = await import('../api/auth.js'));
  ({ default: devices } = await import('../api/devices.js'));
  ({ default: sync } = await import('../api/pi/sync.js'));
  ({ default: find } = await import('../api/find.js'));
});
after(async () => {
  delete process.env.NSIGNAGE_P2P_ENABLED;
  await db.closeDb();
  await database.close();
});

test('flag on + migration missing: heartbeat and device list keep working, display stays online', async (t) => {
  if (database.external) return t.skip('drops tables: in-process database only');
  await database.db.exec('drop table nsignage.rtc_sessions; drop table nsignage.device_rtc;');
  process.env.NSIGNAGE_P2P_ENABLED = 'true';
  const ip = '198.51.100.77';
  const owner = new Client('guard', ip);
  assert.equal((await owner.call(auth, { method: 'POST', query: { action: 'register' }, body: { username: 'guarduser', password: 'correct horse battery' } })).status, 200);
  const pi = new Client('pi', ip);
  const deviceId = crypto.randomBytes(8).toString('hex');
  const secret = crypto.randomBytes(32).toString('base64url');
  const piSync = () => pi.call(sync, { method: 'POST', origin: null, headers: { authorization: `Bearer ${secret}` }, body: {
    deviceId, username: 'nsignage', hostname: 'shop', localIp: '192.168.1.50', port: 5000, media: [], agentVersion: '2.1-ns2',
    rtc: { protocol: 1, version: '1.0.0', state: 'ready', deliverOffers: false } } });
  const first = await piSync();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const found = (await owner.call(find)).body.devices.find((d) => d.deviceId === deviceId);
  assert.equal((await owner.call(devices, { method: 'POST', body: { claimNonce: found.claimNonce, name: 'Shop' } })).status, 200);
  const s = await piSync();
  assert.equal(s.status, 200);
  assert.deepEqual(s.body.rtc, { enabled: false });
  const list = await owner.call(devices);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.p2p, { enabled: false });
  const d = list.body.devices.find((x) => x.deviceId === deviceId);
  assert.equal(d.online, true);
  assert.ok(d.heartbeatAgeMs < 10_000);
});
