// =============================================
// N Signage — image thumbnails for cloud displays, straight from the Pi
//
//   browser ──names + one-time key──► website   (checks ownership, signs 2-min tickets)
//   browser ──ticket──► https://<display>/v1/thumb/<name>  (Cloudflare Tunnel → Pi receiver)
//   browser ◄──AES-256-GCM ciphertext── Pi       (decrypted here, shown from memory)
//
// The website never sees image bytes and nothing is stored outside this tab:
// decrypted thumbnails live only as in-memory blob: URLs, dropped on logout or reload.
// =============================================
import axios from 'axios';
import { LOGGED_OUT_EVENT } from './authApi';
import { createThumbSession, deriveThumbKey, decryptThumb } from '../../shared/thumbCrypto';

const BATCH_DELAY_MS = 30;
const MAX_BATCH = 60;           // = MAX_THUMBS_PER_REQUEST on the website
const MAX_PARALLEL = 3;         // fetches to Pis at once (Pi renders 2 at a time)
const FETCH_TIMEOUT_MS = 30000;
const FAILURE_TTL_MS = 60000;   // a failed thumbnail is retried after this (e.g. on Refresh)
const MAX_CACHED = 300;
const TICKET_MARGIN_MS = 15000;

const cache = new Map();        // key → { promise, url?, failedAt? }
const sessions = new Map();     // deviceId → Promise<session>
const batches = new Map();      // deviceId → { names: Map<name, [{resolve,reject}]>, timer }
let active = 0;
const waiting = [];

export class ThumbError extends Error {
  constructor(message, reason) { super(message); this.reason = reason; }
}

const cacheKey = (deviceId, media) => {
  const name = media.filename || media.name;
  return `${deviceId}\u0000${name}\u0000${media.size ?? ''}\u0000${media.modified ?? media.mtime ?? ''}`;
};

function remember(key, entry) {
  cache.set(key, entry);
  while (cache.size > MAX_CACHED) {
    const [oldKey, old] = cache.entries().next().value;
    cache.delete(oldKey);
    if (old.url) URL.revokeObjectURL(old.url);
  }
}

/** Forget every thumbnail (logout: another customer may use this browser next). */
export function clearThumbnails() {
  for (const entry of cache.values()) if (entry.url) URL.revokeObjectURL(entry.url);
  cache.clear();
  sessions.clear();
  for (const b of batches.values()) clearTimeout(b.timer);
  batches.clear();
}
try { window.addEventListener(LOGGED_OUT_EVENT, clearThumbnails); } catch { /* non-browser */ }

function getSession(deviceId) {
  if (!sessions.has(deviceId)) {
    const p = createThumbSession(deviceId).then((s) => ({ ...s, keys: new Map() }));
    p.catch(() => sessions.delete(deviceId));
    sessions.set(deviceId, p);
  }
  return sessions.get(deviceId);
}

async function keyFor(session, publicKey, fingerprint) {
  if (!session.keys.has(publicKey)) session.keys.set(publicKey, deriveThumbKey(session, publicKey, fingerprint));
  return session.keys.get(publicKey);
}

const REASON_TEXT = {
  'receiver-update-needed': 'Preview needs a newer upload service on this display.',
  'no-receiver': 'Preview needs the secure upload service on this display.',
  'receiver-offline': 'Display upload service is offline.',
  'display-offline': 'Display is offline.',
  'key-change-pending': 'Confirm the display\'s new security key to see previews.',
  'not-owner': 'This display is not registered to your account.',
  'upload-not-configured': 'Previews are not available right now.',
};

/** One website call for all thumbnails requested from a display within BATCH_DELAY_MS. */
async function flush(deviceId) {
  const batch = batches.get(deviceId);
  batches.delete(deviceId);
  if (!batch) return;
  const entries = [...batch.names.entries()];
  for (let i = 0; i < entries.length; i += MAX_BATCH) {
    const part = entries.slice(i, i + MAX_BATCH);
    const fail = (err) => part.forEach(([, ws]) => ws.forEach((w) => w.reject(err)));
    try {
      const session = await getSession(deviceId);
      const res = await axios.post('/api/transfer?action=thumbs', { deviceId, epk: session.epk, names: part.map(([n]) => n) }, { timeout: 15000 });
      const grant = { ...res.data, session };
      for (const [name, ws] of part) {
        if (res.data.tickets?.[name]) ws.forEach((w) => w.resolve({ ...grant, ticket: res.data.tickets[name] }));
        else ws.forEach((w) => w.reject(new ThumbError('This file is not on the display\'s reported media list.', 'refused')));
      }
    } catch (error) {
      const reason = error.response?.data?.reason || (error.response ? 'error' : 'network');
      fail(new ThumbError(REASON_TEXT[reason] || error.response?.data?.error || 'Preview unavailable.', reason));
    }
  }
}

function requestTicket(deviceId, name) {
  return new Promise((resolve, reject) => {
    let batch = batches.get(deviceId);
    if (!batch) {
      batch = { names: new Map(), timer: setTimeout(() => flush(deviceId), BATCH_DELAY_MS) };
      batches.set(deviceId, batch);
    }
    if (!batch.names.has(name)) batch.names.set(name, []);
    batch.names.get(name).push({ resolve, reject });
  });
}

async function limited(fn) {
  if (active >= MAX_PARALLEL) await new Promise((r) => waiting.push(r));
  active += 1;
  try {
    return await fn();
  } finally {
    active -= 1;
    waiting.shift()?.();
  }
}

async function fetchThumb(deviceId, name, fetchImpl) {
  let grant = await requestTicket(deviceId, name);
  return limited(async () => {
    // waited too long behind other thumbnails: get a fresh ticket
    if (grant.expiresAt && grant.expiresAt - Date.now() < TICKET_MARGIN_MS) grant = await requestTicket(deviceId, name);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    let res; let body; let mime;
    try {
      try {
        res = await fetchImpl(`${grant.url}/v1/thumb/${encodeURIComponent(name)}`, {
          method: 'GET', signal: ctrl.signal, cache: 'no-store', credentials: 'omit',
          headers: { Authorization: `Bearer ${grant.ticket}`, 'X-NS-EPK': grant.session.epk },
        });
      } catch {
        throw new ThumbError('Display could not be reached for a preview.', 'network');
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new ThumbError(res.status === 404 && !data.reason ? 'Preview needs a newer upload service on this display.' : (data.error || 'Preview unavailable.'), data.reason || `http-${res.status}`);
      }
      mime = res.headers.get('X-NS-Type') || '';
      // the timeout also covers the body: a reply that stalls half way must not hold a slot forever
      body = new Uint8Array(await res.arrayBuffer().catch(() => {
        throw new ThumbError('Display could not be reached for a preview.', 'network');
      }));
    } finally {
      clearTimeout(timer);
    }
    const key = await keyFor(grant.session, grant.publicKey, grant.fingerprint);
    try {
      const plain = await decryptThumb(key, { deviceId, name, mime, body });
      return new Blob([plain], { type: mime });
    } catch {
      throw new ThumbError('Preview failed its security check.', 'decrypt-failed');
    }
  });
}

/**
 * blob: URL of the thumbnail of `media` on a cloud display (cached in memory).
 * Rejects with ThumbError; failures are retried after FAILURE_TTL_MS.
 */
export function getThumbnail(device, media, { fetchImpl = globalThis.fetch.bind(globalThis) } = {}) {
  const deviceId = device.piDeviceId;
  const name = media.filename || media.name;
  const key = cacheKey(deviceId, media);
  const hit = cache.get(key);
  if (hit && !(hit.failedAt && Date.now() - hit.failedAt > FAILURE_TTL_MS)) return hit.promise;
  const entry = {};
  entry.promise = fetchThumb(deviceId, name, fetchImpl).then(
    (blob) => {
      // evicted or logged out while loading: a URL made now could never be revoked (memory leak)
      if (cache.get(key) !== entry) throw new ThumbError('Preview no longer needed.', 'evicted');
      entry.url = URL.createObjectURL(blob);
      return entry.url;
    },
    (err) => { entry.failedAt = Date.now(); throw err; },
  );
  entry.promise.catch(() => {});
  remember(key, entry);
  return entry.promise;
}

/** Already-loaded thumbnail URL, or null (no request). */
export function cachedThumbnail(device, media) {
  return cache.get(cacheKey(device.piDeviceId, media))?.url || null;
}
