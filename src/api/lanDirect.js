// =============================================
// N Signage — fastest upload: this page → the display's own address on the same Wi-Fi
//
// No helper window, no WebRTC: the file goes in parts to http://<pi-ip>:5000/lan-part (the display's
// lan_upload.py). Chrome allows it once the person has let this site reach local-network devices
// (the same permission previews use). About 5 MB/s on a Pi 3, against 0.5 - 2 MB/s over WebRTC.
// Each part is read from disk just before it is sent, so any size works on a phone. After a dropped
// connection the display says where to continue.
//
// No app imports, so the Node tests run it unchanged (fetch is injected).
// =============================================

export const PART_BYTES = 8 * 1024 * 1024; // the most the display takes; measured faster than 4 MB on a Pi 3
const PROBE_TIMEOUT = 5000;
const PART_TIMEOUT = 120000;
const MAX_FAILS = 20;

const base = (device) => `http://${device.ip}:${Number(device.port) || 5000}`;
const isLink = (file) => /\.yt$/i.test(file.name);

async function ask(url, init, { fetchFn, timeout, signal }) {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  const timer = timeout ? setTimeout(stop, timeout) : null;
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    const res = await fetchFn(url, { targetAddressSpace: 'local', credentials: 'omit', cache: 'no-store', ...init, signal: ctrl.signal });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body: body || {} };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** Is this very display reachable from this page, with software that takes uploads in parts? */
export async function directUploadReady(device, { fetchFn = (...a) => fetch(...a), timeout = PROBE_TIMEOUT, signal } = {}) {
  try {
    const opts = { fetchFn, timeout, signal };
    const [who, part] = await Promise.all([
      ask(`${base(device)}/lan-freeze`, {}, opts),   // names the display (another Pi may have this IP now)
      ask(`${base(device)}/lan-part`, {}, opts),     // POST only: 405 = there, 404 = older software
    ]);
    return who.status === 200 && who.body.deviceId === device.piDeviceId && part.status === 405;
  } catch {
    return false;
  }
}

/**
 * Send one file.
 * @returns {Promise<{ok:boolean, savedAs?:string, converted?:boolean, error?:string, cancelled?:boolean, unreachable?:boolean}>}
 *   unreachable: nothing was sent, another way may be used.
 */
export async function uploadDirect(device, file, { onProgress, onProcessing, signal, fetchFn = (...a) => fetch(...a), retryMs = 1000 } = {}) {
  if (!(await directUploadReady(device, { fetchFn }))) {
    return signal?.aborted ? { ok: false, cancelled: true, error: 'Cancelled. Nothing was sent.' } : { ok: false, unreachable: true };
  }
  const url = base(device);
  const post = (path, body, timeout) => ask(url + path, { method: 'POST', body }, { fetchFn, timeout, signal });
  const outcome = ({ status, body }) => (status === 201 && typeof body.saved === 'string'
    ? { ok: true, savedAs: body.saved, converted: Boolean(body.converted) }
    : { ok: false, error: `The display could not save the file: ${body.error || `HTTP ${status}`}.` });
  const cancelled = { ok: false, cancelled: true, error: 'Cancelled. The display discards the incomplete file.' };

  if (isLink(file)) {
    const form = new FormData();
    form.append('file', file, file.name);
    try { return outcome(await post('/api/upload', form, PART_TIMEOUT)); } catch {
      return signal?.aborted ? cancelled : { ok: false, error: 'Connection to the display was lost.' };
    }
  }

  const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
  const query = `?id=${id}&size=${file.size}&name=${encodeURIComponent(file.name)}`;
  const discard = () => { ask(`${url}/lan-part-cancel${query}`, { method: 'POST' }, { fetchFn, timeout: PROBE_TIMEOUT }).catch(() => {}); };
  let off = 0;
  let fails = 0;
  onProgress?.(0, file.size);
  while (off < file.size) {
    if (signal?.aborted) { discard(); return cancelled; }
    let r = null;
    let part;
    try {
      // read first: a file the phone can no longer open is not a network problem
      part = await file.slice(off, off + PART_BYTES).arrayBuffer();
    } catch {
      discard();
      return { ok: false, error: `The browser could not read "${file.name}". Choose the file again and retry.` };
    }
    try { r = await post(`/lan-part${query}&offset=${off}`, part, PART_TIMEOUT); } catch { /* connection lost: try again */ }
    if (signal?.aborted) { discard(); return cancelled; }
    if (r && (r.status === 200 || r.status === 409) && Number.isSafeInteger(r.body.received)) {
      if (r.body.received > off) fails = 0; else fails += 1;
      off = r.body.received;
      onProgress?.(off, file.size);
    } else if (r && ((r.status >= 400 && r.status < 500) || r.status === 507)) {
      discard();
      return outcome(r);
    } else {
      fails += 1;
      await new Promise((ok) => { setTimeout(ok, Math.min(retryMs * fails, retryMs * 5)); });
    }
    if (fails > MAX_FAILS) {
      discard();
      return { ok: false, error: `Connection to the display was lost at ${Math.round((off / file.size) * 100)}%. Move closer to the Wi-Fi router and try again.` };
    }
  }
  onProcessing?.();
  try {
    return outcome(await post(`/lan-part-finish${query}`, undefined, 0)); // no time limit: videos may be converted
  } catch {
    return signal?.aborted ? cancelled
      : { ok: false, error: 'The connection dropped while the display was saving the file. Check its media list before sending again.' };
  }
}
