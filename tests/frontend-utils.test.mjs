// Browser utilities that can run in Node: streaming SHA-256 and media checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Sha256, sha256File } from '../src/utils/sha256.js';
import { checkMediaFile, safeMediaName, contentMatches, mediaTypeOf } from '../shared/mediaTypes.js';
import { deviceName, storageView, formatGB, deviceStorage, orientationOf, orientationStatus, initialDeviceId } from '../src/utils/deviceDisplay.js';

const ref = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('incremental SHA-256 matches Node for many sizes and split points', () => {
  for (const len of [0, 1, 55, 56, 63, 64, 65, 119, 120, 127, 128, 1000, 65537]) {
    const data = crypto.randomBytes(len);
    assert.equal(new Sha256().update(data).hex(), ref(data), `len ${len}`);
    const h = new Sha256();
    for (let i = 0; i < len; i += 7) h.update(data.subarray(i, i + 7));
    assert.equal(h.hex(), ref(data), `chunked len ${len}`);
  }
  assert.equal(new Sha256().update(Buffer.from('abc')).hex(), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('sha256File: streaming path (> 32 MB) and WebCrypto path agree with Node', async () => {
  const big = crypto.randomBytes(33 * 1024 * 1024 + 123);
  let last = 0;
  assert.equal(await sha256File(new Blob([big]), { onProgress: (p) => { last = p; } }), ref(big));
  assert.equal(last, 1);
  const small = crypto.randomBytes(5000);
  assert.equal(await sha256File(new Blob([small])), ref(small));
  const ac = new AbortController(); ac.abort();
  await assert.rejects(sha256File(new Blob([big]), { signal: ac.signal }), { name: 'AbortError' });
});

test('the only display is chosen by itself; with several, none is', () => {
  assert.equal(initialDeviceId([{ id: 'a' }]), 'a');
  assert.equal(initialDeviceId([{ id: 'a' }, { id: 'b' }]), '');
  assert.equal(initialDeviceId([{ id: 'a' }, { id: 'b' }], 'b'), 'b');
  assert.equal(initialDeviceId([]), '');
});

test('media checks: extensions, MIME, safe names, magic bytes', () => {
  for (const n of ['a.jpg', 'a.JPEG', 'a.png', 'a.gif', 'a.bmp', 'a.webp', 'a.mp4', 'a.mkv', 'a.mov', 'a.avi', 'a.webm', 'a.m4v']) {
    assert.equal(checkMediaFile(n, ''), '', n);
  }
  assert.notEqual(checkMediaFile('a.exe', ''), '');
  assert.notEqual(checkMediaFile('a.jpg', 'text/html'), '');
  assert.equal(checkMediaFile('a.mkv', 'application/octet-stream'), '');
  assert.equal(safeMediaName('../../.hidden/..evil name$%.MP4'), 'evil name__.mp4');
  assert.equal(safeMediaName('.jpg'), 'media.jpg');
  assert.equal(mediaTypeOf('x.webm').mime, 'video/webm');
  const pad = (b) => Buffer.concat([Buffer.from(b), Buffer.alloc(16)]);
  assert.ok(contentMatches('jpg', pad([0xff, 0xd8, 0xff, 0xe1])));
  assert.ok(contentMatches('png', pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])));
  assert.ok(contentMatches('webp', pad(Buffer.from('RIFF\0\0\0\0WEBP'))));
  assert.ok(contentMatches('avi', pad(Buffer.from('RIFF\0\0\0\0AVI '))));
  assert.ok(contentMatches('mp4', pad(Buffer.from('\0\0\0\x18ftypmp42'))));
  assert.ok(contentMatches('mkv', pad([0x1a, 0x45, 0xdf, 0xa3])));
  assert.ok(!contentMatches('jpg', pad(Buffer.from('<html>'))));
  assert.ok(!contentMatches('mp4', pad([0xff, 0xd8, 0xff])));
});

test('storage view: "used / total", percent, rounding; unavailable instead of fake zeros', () => {
  const GiB = 1024 ** 3;
  const v = storageView({ totalBytes: Math.round(14.7 * GiB), usedBytes: Math.round(5.2 * GiB), freeBytes: 8 * GiB }, true);
  assert.equal(v.available, true);
  assert.equal(v.label, '5.2 GB / 14.7 GB');
  assert.equal(v.percent, 35.4);
  assert.equal(v.percentLabel, '35.4% used');
  assert.equal(v.approximate, false);
  assert.equal(formatGB(0), '0.0 GB');
  assert.equal(storageView({ totalBytes: 10 * GiB, usedBytes: 10 * GiB, freeBytes: 0 }, true).percentLabel, '100.0% used');
  // Older agent (no usedBytes): total - free, flagged approximate
  const old = storageView({ totalBytes: 10 * GiB, freeBytes: 4 * GiB, usedBytes: null }, true);
  assert.deepEqual([old.label, old.percent, old.approximate], ['6.0 GB / 10.0 GB', 60, true]);
  // Unavailable: offline, missing, or invalid -- never 0 GB / 0 GB
  for (const [s, online] of [[{ totalBytes: 10 * GiB, usedBytes: GiB }, false], [null, true], [undefined, true],
    [{ totalBytes: 0, usedBytes: 0, freeBytes: 0 }, true], [{ totalBytes: 'x' }, true],
    [{ totalBytes: GiB, usedBytes: 2 * GiB, freeBytes: 2 * GiB }, true], [{ totalBytes: GiB, freeBytes: -1 }, true]]) {
    assert.equal(storageView(s, online).available, false, JSON.stringify(s));
  }
  // A live status check wins over the (older) device-list value
  assert.equal(deviceStorage({ storage: { totalBytes: 1 } }, { data: { storage: { totalBytes: 2 } } }).totalBytes, 2);
  assert.equal(deviceStorage({ storage: { totalBytes: 1 } }, undefined).totalBytes, 1);
});

test('storage view: media line moves with small uploads (the OS dominates the 0.1 GB disk figure)', () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  const base = { totalBytes: 14 * GiB, usedBytes: Math.round(5.19 * GiB), freeBytes: 8 * GiB };
  const a = storageView({ ...base, mediaBytes: 19 * MiB, mediaCount: 12 }, true);
  const b = storageView({ ...base, mediaBytes: 31 * MiB, mediaCount: 13 }, true);
  assert.equal(a.label, b.label); // the disk figure alone cannot show a 12 MB upload
  assert.equal(a.mediaLabel, 'Media: 19 MB · 12 files');
  assert.equal(b.mediaLabel, 'Media: 31 MB · 13 files');
  assert.equal(storageView({ ...base, mediaBytes: 0, mediaCount: 0 }, true).mediaLabel, 'Media: 0 MB · 0 files');
  assert.equal(storageView({ ...base, mediaBytes: Math.round(1.5 * GiB), mediaCount: 1 }, true).mediaLabel, 'Media: 1.50 GB · 1 file');
  assert.equal(storageView(base, true).mediaLabel, null); // no media report: no line
});

test('device name: account displays show their own name, not the Pi username shared by every Pi', () => {
  assert.equal(deviceName({ cloud: true, deviceId: 'ns', nickName: 'ns01', hostname: 'ns01' }), 'ns01');
  assert.equal(deviceName({ cloud: true, deviceId: 'ns', nickName: '', hostname: 'lobby' }), 'lobby');
  assert.equal(deviceName({ cloud: true, deviceId: 'ns', nickName: 'ns', hostname: 'ns' }), 'ns');
  assert.equal(deviceName({ deviceId: 'pi4', nickName: 'Lobby' }), 'pi4 (Lobby)');
  assert.equal(deviceName({ deviceId: 'pi4', nickName: '' }), 'pi4');
  assert.equal(deviceName(null), '');
});

test('orientation helpers', () => {
  assert.equal(orientationOf({}), 'landscape');
  assert.equal(orientationOf({ orientation: 'portrait' }), 'portrait');
  assert.equal(orientationOf({ orientation: 'weird' }), 'landscape');
  const caps = ['orientation'];
  assert.equal(orientationStatus({ orientation: 'portrait', reportedOrientation: 'portrait', capabilities: caps }), 'applied');
  assert.equal(orientationStatus({ orientation: 'portrait', reportedOrientation: 'landscape', capabilities: caps }), 'pending');
  assert.equal(orientationStatus({ orientation: 'portrait', capabilities: [] }), 'unsupported');
  assert.equal(orientationStatus({ registration: 'saved' }), 'saved');
});

test('YouTube links: id parsing, link file, names without the video id', async () => {
  const { youTubeId, youTubeLinkJson, parseYouTubeLink, youTubeFileName, makeYouTubeFile } = await import('../shared/youtube.js');
  const ID = 'aqz-KE-bpKQ';
  for (const u of [`https://www.youtube.com/watch?v=${ID}`, `https://youtu.be/${ID}?si=abc`, `youtu.be/${ID}`,
    `https://m.youtube.com/watch?feature=share&v=${ID}`, `https://www.youtube.com/shorts/${ID}`, `https://www.youtube.com/live/${ID}`,
    `  https://www.youtube.com/embed/${ID}  `, ID]) {
    assert.equal(youTubeId(u), ID, u);
  }
  for (const u of ['', 'hello', `https://example.com/watch?v=${ID}`, 'https://www.youtube.com/playlist?list=PL1',
    `https://youtube.com.evil.example/watch?v=${ID}`, `javascript:alert(1)//youtu.be/${ID}`, `https://www.youtube.com/watch?v=${ID}x`]) {
    assert.equal(youTubeId(u), '', u);
  }
  const json = youTubeLinkJson(ID);
  assert.equal(parseYouTubeLink(json), ID);
  assert.equal(parseYouTubeLink('{"type":"x"}'), '');
  // Same check the upload page runs on every file (magic bytes) and the type table
  assert.equal(checkMediaFile('Promo.yt', 'application/json'), '');
  assert.equal(mediaTypeOf('Promo.yt').kind, 'youtube');
  assert.ok(contentMatches('yt', new TextEncoder().encode(json)));
  assert.ok(!contentMatches('yt', new TextEncoder().encode('{"type":"image","url":"x"}')));
  // Names: label kept (safe characters), default never carries the id (the cloud logs file names)
  assert.equal(youTubeFileName('Diwali offer / 50%..', new Date(2026, 11, 18, 9, 5, 7)), 'Diwali offer _ 50_.yt');
  assert.equal(youTubeFileName('', new Date(2026, 11, 18, 9, 5, 7)), 'YouTube 2026-12-18 09-05-07.yt');
  assert.equal(safeMediaName('YouTube 2026-12-18 09-05-07.yt'), 'YouTube 2026-12-18 09-05-07.yt');
  const f = makeYouTubeFile(ID, 'Promo');
  assert.equal(f.name, 'Promo.yt');
  assert.ok(!f.name.includes(ID));
  assert.equal(parseYouTubeLink(await f.text()), ID);
});
