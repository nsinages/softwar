// Same-Wi-Fi upload straight from the page to the display, in parts (src/api/lanDirect.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { uploadDirect, directUploadReady, PART_BYTES } from '../src/api/lanDirect.js';

const DEV = { ip: '192.168.1.11', port: 5000, piDeviceId: '0123456789abcdef' };
const reply = (status, body = {}) => ({ status, json: async () => body });

/** The display's side of /lan-part (lan_upload.py). `hook(path, n)` may throw or answer first. */
function display({ deviceId = DEV.piDeviceId, parts = true, hook } = {}) {
  const d = { got: Buffer.alloc(0), saved: null, calls: [], n: 0 };
  d.fetchFn = async (url, init) => {
    const u = new URL(url);
    assert.equal(init.targetAddressSpace, 'local');
    d.calls.push(u.pathname);
    if (u.pathname === '/lan-freeze') return reply(200, { deviceId, file: null });
    if (u.pathname === '/lan-part' && init.method !== 'POST') return reply(parts ? 405 : 404);
    const h = await hook?.(u.pathname, d.n += 1, d, init);
    if (h) return h;
    if (u.pathname === '/lan-part') {
      if (Number(u.searchParams.get('offset')) !== d.got.length) return reply(409, { received: d.got.length });
      d.got = Buffer.concat([d.got, Buffer.from(init.body)]);
      return reply(200, { received: d.got.length });
    }
    if (u.pathname === '/lan-part-finish') { d.saved = d.got; return reply(201, { saved: u.searchParams.get('name'), converted: false }); }
    if (u.pathname === '/lan-part-cancel') { d.cancelled = true; return reply(204); }
    if (u.pathname === '/api/upload') return reply(201, { saved: init.body.get('file').name });
    return reply(404);
  };
  return d;
}
const bytes = crypto.randomBytes(PART_BYTES * 2 + 1234);
const file = new File([bytes], 'my clip.mp4');

test('the file arrives in parts, byte for byte, with progress', async () => {
  const d = display(); const seen = [];
  const r = await uploadDirect(DEV, file, { fetchFn: d.fetchFn, onProgress: (n) => seen.push(n) });
  assert.deepEqual(r, { ok: true, savedAs: 'my clip.mp4', converted: false });
  assert.ok(d.saved.equals(bytes));
  assert.deepEqual(seen, [0, PART_BYTES, PART_BYTES * 2, bytes.length]);
});

test('dropped connection and lost answer: continues where the display stopped', async () => {
  const d = display({ hook: (p, n, self, init) => {
    if (n === 2) throw new TypeError('network');
    if (n === 3) { self.got = Buffer.concat([self.got, Buffer.from(init.body)]); throw new TypeError('answer lost'); }
  } });
  const r = await uploadDirect(DEV, file, { fetchFn: d.fetchFn, retryMs: 1 });
  assert.equal(r.ok, true);
  assert.ok(d.saved.equals(bytes));
});

test('another display at this IP, older software or no permission: nothing is sent', async () => {
  for (const d of [display({ deviceId: 'f'.repeat(16) }), display({ parts: false }), { calls: [], fetchFn: async () => { throw new TypeError('blocked'); } }]) {
    assert.equal(await directUploadReady(DEV, { fetchFn: d.fetchFn }), false);
    assert.deepEqual(await uploadDirect(DEV, file, { fetchFn: d.fetchFn }), { ok: false, unreachable: true });
    assert.equal(d.n || 0, 0);
  }
});

test('storage full, cancel, connection gone for good', async () => {
  const full = display({ hook: (p) => (p === '/lan-part' ? reply(507, { error: 'not enough free storage' }) : null) });
  assert.match((await uploadDirect(DEV, file, { fetchFn: full.fetchFn })).error, /not enough free storage/);
  const ac = new AbortController();
  const d = display({ hook: (p, n) => { if (n === 2) ac.abort(); } });
  const r = await uploadDirect(DEV, file, { fetchFn: d.fetchFn, signal: ac.signal });
  assert.equal(r.cancelled, true); assert.equal(d.saved, null); assert.equal(d.cancelled, true);
  const gone = display({ hook: (p, n) => { if (n > 1) throw new TypeError('gone'); } });
  assert.match((await uploadDirect(DEV, file, { fetchFn: gone.fetchFn, retryMs: 0 })).error, /lost at 48%|lost at 50%/);
});

test('a YouTube link goes through /api/upload, which checks it', async () => {
  const d = display();
  assert.equal((await uploadDirect(DEV, new File(['{"type":"youtube"}'], 'song.yt'), { fetchFn: d.fetchFn })).savedAs, 'song.yt');
  assert.ok(d.calls.includes('/api/upload') && !d.calls.includes('/lan-part-finish'));
});
