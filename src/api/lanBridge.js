// =============================================
// N Signage — same-Wi-Fi upload from the HTTPS website, no tunnel, no cloud storage
//
// Browsers do not let an https page (software.nsinages.in) send requests to a Pi's plain-http
// address on the local network (mixed content). So the website opens a small helper page that
// the Pi serves itself, http://<pi-ip>:5000/lan-upload (N-Signage/mpv-agent/lan_upload.py), and
// hands it the file with window.postMessage. The helper uploads it to its own /api/upload over
// the Wi-Fi and reports progress and the result back here. The bytes never leave the network.
//
//   website                                  helper window (Pi origin http://<ip>:<port>)
//     window.open (on the Upload click)  →
//                                        ←   { type:'ns-lan-ready', deviceId }
//     { type:'ns-lan-upload', id, file } →
//                                        ←   { type:'ns-lan-progress', id, loaded, total } …
//                                        ←   { type:'ns-lan-processing', id }
//                                        ←   { type:'ns-lan-result', id, ok, savedAs | error }
//
// Every message is checked: exact origin of the Pi, the window we opened, and the device id the
// Pi reports must equal the account's record for that display.
// =============================================

import { LOGGED_OUT_EVENT } from './authApi';

const PRIVATE_IPV4_RX = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/;
const READY_TIMEOUT = 15000;
const WINDOW_NAME = 'nsignage-lan-upload';

/** A registered display that reported a private IPv4, while this page is https. */
export function bridgeEligible(device) {
  try {
    if (window.location.protocol !== 'https:') return false;
  } catch {
    return false;
  }
  return previewBridgeEligible(device);
}

/**
 * The helper window also works from an http page (local dev server), where Chrome's Local Network
 * Access blocks loading the Pi's files directly. Used for previews; uploads on http pages try a
 * direct connection first (Upload.jsx), so they keep bridgeEligible.
 */
export function previewBridgeEligible(device) {
  const port = Number(device?.port) || 5000;
  return Boolean(device?.cloud && device.piDeviceId && device.registration === 'verified'
    && PRIVATE_IPV4_RX.test(String(device.ip || '')) && Number.isInteger(port) && port > 0 && port < 65536);
}

export const bridgeOrigin = (device) => `http://${device.ip}:${Number(device.port) || 5000}`;

/**
 * Open (or reuse) the helper window. MUST be called directly from the click handler, before any
 * await, or the browser blocks it. Returns null when pop-ups are blocked.
 */
export function openBridgeWindow() {
  const win = window.open('', WINDOW_NAME, 'popup,width=460,height=420');
  if (!win) return null;
  try {
    // Still our own blank page: show something while the Pi's page loads
    if (win.location.href === 'about:blank') {
      win.document.title = 'N-Signage upload';
      win.document.body.style.cssText = 'font-family:system-ui,sans-serif;padding:24px;color:#334';
      win.document.body.textContent = 'Connecting to the display on this Wi-Fi…';
    }
  } catch { /* already on the Pi's page (cross-origin): fine */ }
  return win;
}

export function closeBridgeWindow(win) {
  try { if (win && !win.closed) win.close(); } catch { /* ignore */ }
}

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');

/**
 * Send one file to one display through the helper window.
 * @returns {Promise<{ok:boolean, savedAs?:string, converted?:boolean, error?:string, cancelled?:boolean, unreachable?:boolean}>}
 *   unreachable: the display's page never answered (nothing was sent).
 */
export function uploadViaBridge(win, device, file, { onProgress, onProcessing, signal, readyTimeout = READY_TIMEOUT } = {}) {
  const origin = bridgeOrigin(device);
  const id = randomId();
  const name = device.nickName || device.deviceId || device.ip;

  return new Promise((resolve) => {
    let ready = false;
    let done = false;
    let readyTimer = null;
    let closedPoll = null;

    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(readyTimer);
      clearInterval(closedPoll);
      window.removeEventListener('message', onMessage);
      signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };

    function onMessage(e) {
      if (e.origin !== origin || e.source !== win) return;
      const m = e.data && typeof e.data === 'object' ? e.data : {};
      if (m.type === 'ns-lan-ready') {
        if (ready) return;
        if (m.deviceId !== device.piDeviceId) {
          finish({ ok: false, error: `The display answering at ${device.ip} is not "${name}" (it reports device ${m.deviceId || 'unknown'}). Nothing was uploaded.` });
          return;
        }
        ready = true;
        clearTimeout(readyTimer);
        win.postMessage({ type: 'ns-lan-upload', id, file }, origin);
      } else if (m.id !== id) {
        // another transfer's message
      } else if (m.type === 'ns-lan-progress') {
        onProgress?.(Number(m.loaded) || 0, Number(m.total) || file.size);
      } else if (m.type === 'ns-lan-processing') {
        onProcessing?.();
      } else if (m.type === 'ns-lan-result') {
        finish(m.ok
          ? { ok: true, savedAs: m.savedAs, converted: Boolean(m.converted) }
          : { ok: false, savedAs: m.savedAs, error: m.error || 'The display could not save the file.' });
      }
    }

    function onAbort() {
      try { win.postMessage({ type: 'ns-lan-cancel', id }, origin); } catch { /* ignore */ }
      finish({ ok: false, cancelled: true, error: ready ? 'Cancelled. The display may have received part of the file.' : 'Cancelled. Nothing was sent.' });
    }

    if (!win || win.closed) {
      resolve({ ok: false, unreachable: true, error: 'The upload window was closed. Press Upload again and keep the small N-Signage window open.' });
      return;
    }
    if (signal?.aborted) { resolve({ ok: false, cancelled: true, error: 'Cancelled. Nothing was sent.' }); return; }

    window.addEventListener('message', onMessage);
    signal?.addEventListener('abort', onAbort);
    readyTimer = setTimeout(() => finish({
      ok: false, unreachable: true,
      error: `Could not reach "${name}" at ${origin} on this Wi-Fi. Connect this phone or computer to the same Wi-Fi as the display, check the display is switched on, then try again. Nothing was uploaded.`,
    }), readyTimeout);
    closedPoll = setInterval(() => {
      if (win.closed) {
        finish({ ok: false, cancelled: ready, unreachable: !ready,
          error: ready ? 'The upload window was closed during the upload. Check the display’s media list before sending again.'
            : 'The upload window was closed. Press Upload again and keep the small N-Signage window open.' });
      }
    }, 500);

    win.location.href = `${origin}/lan-upload?o=${encodeURIComponent(window.location.origin)}&n=${id}`;
  });
}

// ---------------------------------------------
// Previews over the same Wi-Fi: the helper window draws each file small (images, and the first
// frame of videos) and posts it back. Kept only in this tab's memory as blob: URLs, dropped on
// logout or reload; the website never receives them.
// ---------------------------------------------
const previewCache = new Map();   // key → blob: URL
const MAX_PREVIEWS = 300;
const PREVIEW_TIMEOUT = 25000;    // per file, after the helper is ready

const previewKey = (device, media) => {
  const name = media.filename || media.name;
  return `${device.piDeviceId}\u0000${name}\u0000${media.size ?? ''}\u0000${media.modified ?? media.mtime ?? ''}`;
};

/** Already-loaded same-Wi-Fi preview of `media` (blob: URL), or null. */
export function cachedLanPreview(device, media) {
  return (device && previewCache.get(previewKey(device, media))) || null;
}

export function clearLanPreviews() {
  for (const url of previewCache.values()) URL.revokeObjectURL(url);
  previewCache.clear();
}
try { window.addEventListener(LOGGED_OUT_EVENT, clearLanPreviews); } catch { /* non-browser */ }

function rememberPreview(key, blob) {
  const old = previewCache.get(key);
  if (old) URL.revokeObjectURL(old);
  previewCache.delete(key);
  previewCache.set(key, URL.createObjectURL(blob));
  while (previewCache.size > MAX_PREVIEWS) {
    const [oldKey, oldUrl] = previewCache.entries().next().value;
    previewCache.delete(oldKey);
    URL.revokeObjectURL(oldUrl);
  }
}

/**
 * Load previews of `mediaList` from the display through the helper window (opened with
 * openBridgeWindow() in the click handler). onPreview(name) fires as each one arrives.
 * @returns {Promise<{ok:boolean, loaded:number, failed:number, error?:string}>}
 */
export function loadPreviewsViaBridge(win, device, mediaList, { onPreview } = {}) {
  const origin = bridgeOrigin(device);
  const id = randomId();
  const label = device.nickName || device.deviceId || device.ip;
  const byName = new Map(mediaList.map((m) => [m.filename || m.name, m]).filter(([n]) => n));
  const names = [...byName.keys()];

  return new Promise((resolve) => {
    let ready = false;
    let done = false;
    let loaded = 0;
    let failed = 0;
    let timer = null;
    let closedPoll = null;

    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(closedPoll);
      window.removeEventListener('message', onMessage);
      resolve({ loaded, failed, ...r });
    };
    // Waiting for the next file: give up if the helper goes quiet.
    const arm = (ms, error) => { clearTimeout(timer); timer = setTimeout(() => finish({ ok: loaded > 0, error }), ms); };

    function onMessage(e) {
      if (e.origin !== origin || e.source !== win) return;
      const m = e.data && typeof e.data === 'object' ? e.data : {};
      if (m.type === 'ns-lan-ready') {
        if (ready) return;
        if (m.deviceId !== device.piDeviceId) {
          finish({ ok: false, error: `The display answering at ${device.ip} is not "${label}" (it reports device ${m.deviceId || 'unknown'}).` });
          return;
        }
        ready = true;
        arm(PREVIEW_TIMEOUT, 'The display stopped answering while making previews.');
        win.postMessage({ type: 'ns-lan-thumbs', id, names }, origin);
      } else if (m.id !== id) {
        // another request's message
      } else if (m.type === 'ns-lan-thumb') {
        const media = byName.get(m.name);
        if (media && m.ok && m.blob instanceof Blob && m.blob.type === 'image/jpeg') {
          rememberPreview(previewKey(device, media), m.blob);
          loaded += 1;
          onPreview?.(m.name);
        } else {
          failed += 1;
        }
        arm(PREVIEW_TIMEOUT, 'The display stopped answering while making previews.');
      } else if (m.type === 'ns-lan-thumbs-done') {
        finish({ ok: true });
      }
    }

    if (!win || win.closed) {
      resolve({ ok: false, loaded, failed, error: 'The preview window was blocked or closed. Allow pop-ups for this site and press Load previews again.' });
      return;
    }
    if (!names.length) { resolve({ ok: true, loaded, failed }); return; }

    window.addEventListener('message', onMessage);
    arm(READY_TIMEOUT, `Could not reach "${label}" at ${origin} on this Wi-Fi. Connect this phone or computer to the same Wi-Fi as the display and try again.`);
    closedPoll = setInterval(() => {
      if (win.closed) finish({ ok: loaded > 0, error: ready ? 'The preview window was closed before all previews loaded.' : 'The preview window was closed.' });
    }, 500);

    win.location.href = `${origin}/lan-upload?o=${encodeURIComponent(window.location.origin)}&n=${id}`;
  });
}

/**
 * The whole file `name` from the display, through the helper window (opened with
 * openBridgeWindow() in the click handler). For the Media page's preview window; the caller
 * keeps it only in memory.
 * @returns {Promise<{ok:boolean, blob?:Blob, error?:string}>}
 */
export function loadFileViaBridge(win, device, name, { timeout = 120000 } = {}) {
  const origin = bridgeOrigin(device);
  const id = randomId();
  const label = device.nickName || device.deviceId || device.ip;

  return new Promise((resolve) => {
    let ready = false;
    let done = false;
    let timer = null;
    let closedPoll = null;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(closedPoll);
      window.removeEventListener('message', onMessage);
      resolve(r);
    };
    function onMessage(e) {
      if (e.origin !== origin || e.source !== win) return;
      const m = e.data && typeof e.data === 'object' ? e.data : {};
      if (m.type === 'ns-lan-ready') {
        if (ready) return;
        if (m.deviceId !== device.piDeviceId) {
          finish({ ok: false, error: `The display answering at ${device.ip} is not "${label}" (it reports device ${m.deviceId || 'unknown'}).` });
          return;
        }
        ready = true;
        clearTimeout(timer);
        timer = setTimeout(() => finish({ ok: false, error: 'The display took too long to send the file.' }), timeout);
        win.postMessage({ type: 'ns-lan-file', id, name }, origin);
      } else if (m.id === id && m.type === 'ns-lan-file') {
        finish(m.ok && m.blob instanceof Blob ? { ok: true, blob: m.blob } : { ok: false, error: m.error || 'The display could not send the file.' });
      }
    }
    if (!win || win.closed) {
      resolve({ ok: false, error: 'The preview window was blocked. Allow pop-ups for this site and try again.' });
      return;
    }
    window.addEventListener('message', onMessage);
    timer = setTimeout(() => finish({ ok: false, error: `Could not reach "${label}" at ${origin} on this Wi-Fi. Connect this phone or computer to the same Wi-Fi as the display and try again.` }), READY_TIMEOUT);
    closedPoll = setInterval(() => { if (win.closed) finish({ ok: false, error: 'The preview window was closed.' }); }, 500);
    win.location.href = `${origin}/lan-upload?o=${encodeURIComponent(window.location.origin)}&n=${id}`;
  });
}

// ---------------------------------------------
// Direct from the display (no window): Chrome lets a page fetch a local-network device when the
// request says targetAddressSpace: 'local' and the person has allowed "access other devices on
// your local network" for this site (asked once). Then previews load by themselves. Browsers
// without that permission fail here and the page offers Load previews (the helper window).
// ---------------------------------------------
const directOk = new Map();       // piDeviceId → true once a direct request worked

export const directWorks = (device) => directOk.get(device?.piDeviceId) === true;

export async function fetchFromDisplay(device, path, { timeout = 30000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(`${bridgeOrigin(device)}${path}`, {
      targetAddressSpace: 'local', credentials: 'omit', signal: ctrl.signal,
    });
    directOk.set(device.piDeviceId, true);
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, blob: await res.blob() };
  } catch {
    return { ok: false, blocked: true };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Previews of `mediaList` straight from the display's /lan-thumb (made and cached on the Pi).
 * @returns {Promise<{loaded:number, failed:number, blocked:boolean}>}
 *   blocked: the browser could not reach the display directly (permission not given, other Wi-Fi).
 */
export async function loadPreviewsDirect(device, mediaList, { onPreview, isCancelled } = {}) {
  const todo = mediaList.filter((m) => (m.filename || m.name) && !cachedLanPreview(device, m));
  let loaded = 0;
  let failed = 0;
  let blocked = false;
  const one = async (media) => {
    const name = media.filename || media.name;
    const r = await fetchFromDisplay(device, `/lan-thumb/${encodeURIComponent(name)}`);
    if (r.blocked) { blocked = true; return; }
    if (r.ok && r.blob.type === 'image/jpeg' && !isCancelled?.()) {
      rememberPreview(previewKey(device, media), r.blob);
      loaded += 1;
      onPreview?.(name);
    } else {
      failed += 1;
    }
  };
  // First one alone: if the browser blocks it, do not fire the rest.
  if (todo.length) await one(todo[0]);
  let next = 1;
  const worker = async () => {
    while (!blocked && !isCancelled?.() && next < todo.length) await one(todo[next++]);
  };
  if (!blocked) await Promise.all([worker(), worker()]);
  return { loaded, failed, blocked };
}

/**
 * Previews of `mediaList` from a display on ANOTHER network, over the remote (WebRTC) connection
 * that uploads use: same /lan-thumb pictures, same in-memory cache, so the cards show them like
 * same-Wi-Fi previews. `getThumb(name)` → Promise<Blob> and `supported()` → Promise<boolean> are
 * injected (src/api/p2pUpload.js) to keep this module free of the WebRTC code.
 * @returns {Promise<{loaded:number, failed:number, unsupported?:boolean, error?:Error}>}
 */
export async function loadPreviewsRemote(device, mediaList, { getThumb, supported, onPreview, isCancelled } = {}) {
  const todo = () => mediaList.filter((m) => (m.filename || m.name) && !cachedLanPreview(device, m));
  let loaded = 0;
  let failed = 0;
  if (!todo().length) return { loaded, failed };
  try {
    if (!(await supported())) return { loaded, failed, unsupported: true };
  } catch (error) {
    return { loaded, failed, error };
  }
  const list = todo();
  let next = 0;
  let fatal = null;
  const worker = async () => {
    while (!fatal && !isCancelled?.() && next < list.length) {
      const media = list[next++];
      if (cachedLanPreview(device, media)) continue; // the same-Wi-Fi loader got it meanwhile
      const name = media.filename || media.name;
      try {
        const blob = await getThumb(name);
        if (isCancelled?.()) return;
        rememberPreview(previewKey(device, media), blob);
        loaded += 1;
        onPreview?.(name);
      } catch (err) {
        failed += 1;
        // the connection itself is gone: stop instead of failing every remaining file
        if (!['not-found', 'unavailable', 'too-large', 'thumb-timeout', 'busy'].includes(err?.reason)) fatal = err;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { loaded, failed, ...(fatal && { error: fatal }) };
}

// ---------------------------------------------
// Freeze: show ONE image on the display until Unfreeze. The choice is kept only on the Pi
// (data/freeze.json, served by lan_upload.py /lan-freeze), never in the cloud database, so it
// needs this browser on the same Wi-Fi as the display, like previews.
// Every answer must name the display chosen on the website (another Pi may sit at the same IP).
// ---------------------------------------------
const FREEZE_TIMEOUT = 15000;

function freezeAnswer(device, data) {
  if (!data || data.deviceId !== device.piDeviceId) {
    const label = device.nickName || device.deviceId || device.ip;
    return { ok: false, error: `The display answering at ${device.ip} is not "${label}".` };
  }
  return { ok: true, file: typeof data.file === 'string' && data.file ? data.file : null };
}

/**
 * What the display is frozen on, or (with `set`) freeze it on `file` (null = unfreeze), straight
 * from the display. Needs the browser's local network permission (see fetchFromDisplay).
 * @returns {Promise<{ok:boolean, file?:string|null, error?:string, blocked?:boolean}>}
 */
export async function freezeDirect(device, { set = false, file = null } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FREEZE_TIMEOUT);
  try {
    const res = await fetch(`${bridgeOrigin(device)}/lan-freeze`, {
      method: set ? 'POST' : 'GET',
      // text/plain: a "simple" request, so no CORS preflight to the Pi
      ...(set && { headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ deviceId: device.piDeviceId, file: file || null }) }),
      targetAddressSpace: 'local', credentials: 'omit', cache: 'no-store', signal: ctrl.signal,
    });
    directOk.set(device.piDeviceId, true);
    const data = await res.json().catch(() => ({}));
    if (res.status === 404 && !data.error) return { ok: false, error: 'Freeze needs the newer software on this display (Freeze update).' };
    if (!res.ok) return { ok: false, error: data.error || `The display answered HTTP ${res.status}.` };
    return freezeAnswer(device, data);
  } catch {
    return { ok: false, blocked: true, error: 'Could not reach the display on this Wi-Fi. Connect this phone or computer to the same Wi-Fi as the display and try again.' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Delete files straight from the display on the same Wi-Fi (lan_upload.py /lan-delete), all in one
 * request. ok:false = not possible this way (other network, no permission, older display software).
 * @returns {Promise<{ok:boolean, deleted?:string[], failed?:Array<{name:string, error:string}>}>}
 */
export async function deleteDirect(device, names, { signal } = {}) {
  try {
    const res = await fetch(`${bridgeOrigin(device)}/lan-delete`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, // a "simple" request: no CORS preflight
      body: JSON.stringify({ deviceId: device.piDeviceId, files: names }),
      targetAddressSpace: 'local', credentials: 'omit', cache: 'no-store', signal,
    });
    directOk.set(device.piDeviceId, true);
    const data = await res.json().catch(() => null);
    // another Pi may sit at this IP now: it refuses (409), and its answer never counts
    if (!res.ok || data?.deviceId !== device.piDeviceId || !Array.isArray(data.deleted)) return { ok: false };
    return { ok: true, deleted: data.deleted, failed: Array.isArray(data.failed) ? data.failed : [] };
  } catch {
    return { ok: false };
  }
}

/** Same as freezeDirect, through the helper window (opened with openBridgeWindow() in the click handler). */
export function freezeViaBridge(win, device, { set = false, file = null } = {}) {
  const origin = bridgeOrigin(device);
  const id = randomId();
  const label = device.nickName || device.deviceId || device.ip;

  return new Promise((resolve) => {
    let ready = false;
    let done = false;
    let timer = null;
    let closedPoll = null;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(closedPoll);
      window.removeEventListener('message', onMessage);
      resolve(r);
    };
    function onMessage(e) {
      if (e.origin !== origin || e.source !== win) return;
      const m = e.data && typeof e.data === 'object' ? e.data : {};
      if (m.type === 'ns-lan-ready') {
        if (ready) return;
        if (m.deviceId !== device.piDeviceId) {
          finish({ ok: false, error: `The display answering at ${device.ip} is not "${label}" (it reports device ${m.deviceId || 'unknown'}).` });
          return;
        }
        ready = true;
        clearTimeout(timer);
        timer = setTimeout(() => finish({ ok: false, error: 'The display did not answer. It may need the newer software (Freeze update).' }), FREEZE_TIMEOUT);
        win.postMessage({ type: 'ns-lan-freeze', id, op: set ? 'set' : 'get', file: file || null }, origin);
      } else if (m.id === id && m.type === 'ns-lan-freeze') {
        finish(m.ok ? freezeAnswer(device, m) : { ok: false, error: m.error || 'The display could not change the freeze.' });
      }
    }
    if (!win || win.closed) {
      resolve({ ok: false, error: 'The N-Signage window was blocked. Allow pop-ups for this site and try again.' });
      return;
    }
    window.addEventListener('message', onMessage);
    timer = setTimeout(() => finish({ ok: false, error: `Could not reach "${label}" at ${origin} on this Wi-Fi. Connect this phone or computer to the same Wi-Fi as the display and try again.` }), READY_TIMEOUT);
    closedPoll = setInterval(() => { if (win.closed) finish({ ok: false, error: 'The N-Signage window was closed.' }); }, 500);
    win.location.href = `${origin}/lan-upload?o=${encodeURIComponent(window.location.origin)}&n=${id}`;
  });
}
