// =============================================
// N Signage — one rule for "is this display online?" used by every counter,
// table and page (sidebar, Dashboard, Devices, Media, Upload), so they never disagree.
//
// Three INDEPENDENT facts about a cloud display:
//   online     the Pi's own authenticated heartbeat (api/pi/sync.js) is fresh: it synced with the
//              website within the server's online window (3 idle syncs, 180 s by default).
//              This is authoritative: a display on another network is online even though this
//              browser cannot reach its private IP. A Pi that answers this browser directly on
//              the same Wi-Fi is online too, even if its internet link is down.
//   lan        this browser reached http://<pi-ip>:5000 directly (same Wi-Fi). Only decides
//              whether a same-network upload is possible, never whether the Pi is offline.
//   p2p        the display's WebRTC service reported ready (remote upload from any network).
//
// A saved name + IP record (registration 'saved') is neither online nor offline.
// Local (non-cloud) mode has no heartbeat: there the direct check is the only source.
//
// Pure functions without imports, so the Node tests run them as they are.
// =============================================

/** Same default as api/_lib/cloud.js ONLINE_WINDOW_MS (the server sends its real value). */
export const DEFAULT_ONLINE_WINDOW_MS = 180_000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Heartbeat record kept on a device: { ageMs, windowMs, at }
 *   ageMs     age of the last Pi sync on the SERVER clock when the website answered
 *   at        this browser's time when the answer arrived
 * Freshness is ageMs + (now - at), so a browser with a wrong clock judges it correctly.
 */
export function heartbeatFrom(src, at = Date.now()) {
  const ageMs = num(src?.heartbeatAgeMs);
  if (ageMs === null || ageMs < 0) return null;
  return { ageMs, windowMs: num(src?.onlineWindowMs) || DEFAULT_ONLINE_WINDOW_MS, at };
}

/** Milliseconds since the Pi's last authenticated sync, or null when never seen. */
export function heartbeatAge(device, now = Date.now()) {
  const hb = device?.heartbeat;
  if (!hb || num(hb.ageMs) === null || num(hb.at) === null) return null;
  return hb.ageMs + Math.max(0, now - hb.at);
}

export function heartbeatFresh(device, now = Date.now()) {
  const age = heartbeatAge(device, now);
  return age !== null && age < (num(device?.heartbeat?.windowMs) || DEFAULT_ONLINE_WINDOW_MS);
}

/** The Pi's last sync as a time on THIS browser's clock (for "Last connection"). */
export function heartbeatAt(device, now = Date.now()) {
  const age = heartbeatAge(device, now);
  return age === null ? null : now - age;
}

/** A direct answer from the Pi on this Wi-Fi counts only while it is recent. */
function lanOkRecently(lan, device, now) {
  if (!lan?.ok) return false;
  const t = lan.checkedAt instanceof Date ? lan.checkedAt.getTime() : num(lan.checkedAt);
  if (t === null) return true;
  return now - t < (num(device?.heartbeat?.windowMs) || DEFAULT_ONLINE_WINDOW_MS);
}

/** 'online' | 'offline' | 'saved' | 'unknown' */
export function deviceState(device, statusMap = {}, now = Date.now()) {
  if (!device) return 'unknown';
  if (device.registration === 'saved') return 'saved';
  const st = statusMap?.[device.id];
  if (device.cloud) {
    // a status entry may carry a newer heartbeat than the device list (Devices → Test, Media)
    const dev = st?.heartbeat && num(st.heartbeat.at) !== null && (!device.heartbeat || st.heartbeat.at > device.heartbeat.at)
      ? { ...device, heartbeat: st.heartbeat } : device;
    if (heartbeatFresh(dev, now)) return 'online';
    if (lanOkRecently(st?.lan, dev, now)) return 'online';
    if (dev.heartbeat || st?.lan) return 'offline';
    return 'unknown';
  }
  if (st) return st.ok ? 'online' : 'offline';
  return 'unknown';
}

export const isOnline = (device, statusMap, now) => deviceState(device, statusMap, now) === 'online';
export const isOffline = (device, statusMap, now) => deviceState(device, statusMap, now) === 'offline';

/** Same-Wi-Fi reachability from this browser: 'reachable' | 'unreachable' | 'unknown'. */
export function lanState(device, statusEntry) {
  const lan = device?.cloud ? statusEntry?.lan : statusEntry;
  if (!lan || lan.ok === undefined) return 'unknown';
  return lan.ok ? 'reachable' : 'unreachable';
}

/** Remote (WebRTC) upload readiness as the website reported it: 'ready' | 'unavailable'. */
export function p2pState(device) {
  return device?.p2p?.ready === true ? 'ready' : 'unavailable';
}

const minutes = (ms) => Math.max(1, Math.round(ms / 60_000));

/**
 * Status entry for a cloud display (same shape everywhere: usePiStatus statusMap, getPiStatus):
 *   { ok, online, source, lan, data, lastSeen, latency, checkedAt, error }
 * `ok` means ONLINE (heartbeat or direct answer). `lan` keeps the direct check separately.
 *
 * @param device  store device (its `heartbeat` is used unless `cloud` brings a newer one)
 * @param lan     result of this browser's direct check on the Pi's IP, or null
 * @param cloud   optional fresh /api/device?action=status answer ({ data, heartbeatAgeMs, ... })
 */
export function cloudStatusEntry(device, { lan = null, cloud = null, now = Date.now() } = {}) {
  const hb = heartbeatFrom(cloud, now);
  const dev = hb ? { ...device, heartbeat: hb } : device;
  const lanEntry = lan ? {
    ok: Boolean(lan.ok), error: lan.error, latency: lan.latency,
    checkedAt: lan.checkedAt || new Date(now), data: lan.data,
  } : null;
  const state = deviceState(dev, { [dev.id]: { lan: lanEntry } }, now);
  const online = state === 'online';
  const fresh = heartbeatFresh(dev, now);
  const age = heartbeatAge(dev, now);
  const cloudData = cloud?.data && typeof cloud.data === 'object' ? cloud.data : null;
  let error;
  if (!online) {
    error = state === 'saved'
      ? 'Saved in your account, but this display is not verified yet.'
      : age !== null
        ? `The display has not contacted the website for ${minutes(age)} min. Check that it is powered on and has internet access.`
        : lanEntry?.error || 'The display has not contacted the website yet.';
  }
  return {
    ok: online,
    online,
    source: fresh ? 'heartbeat' : online ? 'lan' : null,
    lan: lanEntry,
    data: {
      ...(cloudData || {}),
      ...(lanEntry?.ok && lanEntry.data ? lanEntry.data : {}),
      status: online ? 'online' : 'offline',
      storage: online ? (cloudData?.storage || dev.storage || null) : null,
    },
    lastSeen: heartbeatAt(dev, now) ?? lan?.lastSeen ?? null,
    heartbeat: dev.heartbeat || null,
    latency: lanEntry?.latency,
    checkedAt: lanEntry?.checkedAt || new Date(now),
    error,
  };
}

/** Counts for the sidebar and the Dashboard tiles (one function, so they agree). */
export function statusCounts(devices, statusMap, now = Date.now()) {
  const c = { total: devices.length, online: 0, offline: 0, saved: 0, unknown: 0 };
  devices.forEach((d) => { c[deviceState(d, statusMap, now)] += 1; });
  return c;
}
