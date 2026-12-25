// Deleting media: which way the request takes (same Wi-Fi → WebRTC → cloud queue) and what is reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMediaDeleter, createDeletedMemory } from '../src/api/mediaDelete.js';

const DEVICE = { cloud: true, piDeviceId: '0123456789abcdef' };
const okAll = (names) => ({ ok: true, deleted: names, failed: [] });

function world(over = {}) {
  const calls = [];
  const rec = (way, fn) => async (device, names, opts) => { calls.push([way, names.length]); return fn(names, opts); };
  const deps = {
    lanEligible: () => true, lanWorks: () => true, p2pAvailable: () => true,
    deleteLan: rec('lan', okAll), deleteP2P: rec('p2p', okAll), deleteCloud: rec('cloud', () => ({ ok: true })),
    limits: { lanUnknown: 40, lan: 80, p2p: 60 }, ...over,
  };
  for (const k of ['deleteLan', 'deleteP2P', 'deleteCloud']) if (over[k]) deps[k] = rec(k.slice(6).toLowerCase(), over[k]);
  return { calls, remove: createMediaDeleter(deps) };
}

test('same Wi-Fi: many files go straight to the display in one request, nothing is queued', async () => {
  const w = world();
  const names = Array.from({ length: 40 }, (_, i) => `p${i}.jpg`);
  assert.deepEqual(await w.remove(DEVICE, [...names, 'p0.jpg']), { deleted: names, queued: [], failed: [] });
  assert.deepEqual(w.calls, [['lan', 40]]);
});

test('display not reachable on the Wi-Fi: WebRTC; neither: the cloud queue in one request', async () => {
  const a = world({ deleteLan: () => ({ ok: false }) });
  assert.deepEqual(await a.remove(DEVICE, ['a.jpg', 'b.jpg']), { deleted: ['a.jpg', 'b.jpg'], queued: [], failed: [] });
  assert.deepEqual(a.calls, [['lan', 2], ['p2p', 2]]);
  const b = world({ deleteLan: () => ({ ok: false }), deleteP2P: () => { throw new Error('no route'); } });
  assert.deepEqual(await b.remove(DEVICE, ['a.jpg', 'b.jpg']), { deleted: [], queued: ['a.jpg', 'b.jpg'], failed: [] });
  assert.deepEqual(b.calls, [['lan', 2], ['p2p', 2], ['cloud', 2]]);
});

test('a way that hangs is given up quickly and told to stop, then the next one is used', async () => {
  let aborted = false;
  const w = world({
    lanEligible: () => false,
    deleteP2P: (names, { signal }) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }),
  });
  const t = Date.now();
  assert.deepEqual((await w.remove(DEVICE, ['a.jpg'])).queued, ['a.jpg']);
  assert.ok(Date.now() - t < 1000);
  assert.equal(aborted, true, 'the late connection must not delete later');
});

test('a file the display itself could not delete is reported, not queued again', async () => {
  const w = world({ deleteLan: (n) => ({ ok: true, deleted: [n[0]], failed: [{ name: n[1], error: 'read-only' }] }) });
  assert.deepEqual(await w.remove(DEVICE, ['a.jpg', 'b.jpg']), { deleted: ['a.jpg'], queued: [], failed: [{ name: 'b.jpg', error: 'read-only' }] });
});

test('a file the display did not mention is not reported as deleted', async () => {
  const w = world({ deleteLan: (n) => ({ ok: true, deleted: [n[0], 'other.jpg'], failed: [] }) });
  const r = await w.remove(DEVICE, ['a.jpg', 'b.jpg']);
  assert.deepEqual(r.deleted.sort(), ['a.jpg', 'b.jpg']);
  assert.deepEqual(w.calls, [['lan', 2], ['p2p', 1]], 'the unanswered file took the next way');
});

test('large selections are split; the cloud queue refusing is an error for those files', async () => {
  const w = world({ lanEligible: () => false, deleteCloud: () => ({ ok: false, error: 'Delete failed: offline' }), p2pAvailable: () => false });
  const names = Array.from({ length: 130 }, (_, i) => `p${i}.jpg`);
  const r = await w.remove(DEVICE, names);
  assert.equal(r.failed.length, 130);
  assert.equal(r.failed[0].error, 'Delete failed: offline');
  assert.deepEqual(w.calls, [['cloud', 100], ['cloud', 30]]);
  const p = world({ lanEligible: () => false });
  assert.equal((await p.remove(DEVICE, names)).deleted.length, 130);
  assert.deepEqual(p.calls.map((c) => c[1]), [50, 50, 30], 'one WebRTC message stays small');
});

test('deleted files stay hidden until the display reports a newer list, then a re-upload shows', () => {
  const store = new Map();
  let now = 1_000_000;
  const mem = createDeletedMemory({ storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, now: () => now });
  const list = [{ name: 'a.jpg' }, { name: 'b.jpg' }];
  mem.add('dev1', ['a.jpg']);
  now += 2000;
  assert.deepEqual(mem.filter('dev1', list, 30_000), [{ name: 'b.jpg' }], 'report is older than the delete');
  assert.deepEqual(mem.filter('dev2', list, 30_000), list, 'other displays untouched');
  assert.deepEqual(mem.filter('dev1', list, null), [{ name: 'b.jpg' }], 'unknown age: keep hiding');
  now += 60_000;
  assert.deepEqual(mem.filter('dev1', list, 1000), list, 'reported again after the delete: it is a new file');
  assert.deepEqual(mem.filter('dev1', list, 90_000), list, 'forgotten');
});
