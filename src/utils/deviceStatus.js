// =============================================
// N Signage — one rule for "is this display online?" used by every counter,
// table and page (sidebar, Dashboard, Devices, Media, Upload), so they never disagree.
//
// 1. This browser asks the display itself (http://<ip>:5000/api/status, api/localHealth.js) and
//    keeps the answer in localStorage.
// 2. No answer (another network, or a browser that may not reach local devices, e.g. on iPhones):
//    the display's last check-in with the website decides. It comes with the device list the
//    website loads anyway for the IP address, so it costs no request of its own.
//   online       it answered this browser recently, or it checked in within the server's window
//   offline      neither
//   unreachable  no answer here, and the device list is too old to know (website not reachable)
//   saved        a name + IP record no display has confirmed yet
// Whether files can be sent from another network (device.p2p) is separate and never depends on this.
//
// The local-network dashboard (non-cloud) uses the same direct check and says 'offline'.
//
// Pure functions without imports, so Node can test them as they are.
// =============================================

/** An answer counts while it is recent: longer than the longest check interval in Settings (300 s). */
export const LAN_FRESH_MS = 360_000;
/** A device list older than this says nothing any more (it is reloaded every 120 s). */
export const CHECK_IN_KNOWN_MS = 300_000;
const DEFAULT_WINDOW_MS = 180_000; // api/_lib/cloud.js ONLINE_WINDOW_MS; the server sends its real value

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function answeredRecently(lan, now) {
  if (!lan?.ok) return false;
  const t = lan.checkedAt instanceof Date ? lan.checkedAt.getTime() : num(lan.checkedAt);
  return t === null || now - t < LAN_FRESH_MS;
}

/**
 * The display's last check-in as the device list reported it: { ageMs, windowMs, at }.
 * ageMs is measured on the server clock, `at` is when this browser received it.
 */
export function checkInFrom(src, at = Date.now()) {
  const ageMs = num(src?.heartbeatAgeMs);
  return ageMs === null || ageMs < 0 ? null : { ageMs, windowMs: num(src?.onlineWindowMs) || DEFAULT_WINDOW_MS, at };
}

// Judged at the moment the list arrived: the list is reloaded less often than displays check in,
// so letting the age grow meanwhile would show working displays as offline between two reloads.
const checkInOk = (c) => c.ageMs < c.windowMs;

/** The status entry checked last (a Test result must not hide newer background checks). */
export function newerStatus(a, b) {
  const t = (s) => (s?.checkedAt ? new Date(s.checkedAt).getTime() : 0);
  if (!a || !b) return a || b;
  return t(b) >= t(a) ? b : a;
}

/** 'online' | 'offline' | 'unreachable' (cloud) | 'saved' | 'unknown' (not checked yet) */
export function deviceState(device, statusMap = {}, now = Date.now()) {
  if (!device) return 'unknown';
  if (device.registration === 'saved') return 'saved';
  const st = statusMap?.[device.id];
  if (device.cloud) {
    if (answeredRecently(st?.lan, now)) return 'online';
    // the page may hold an older copy of the device than the status entry, or the other way round
    const c = [device.checkIn, st?.checkIn].filter(Boolean).sort((x, y) => y.at - x.at)[0];
    const known = c && now - c.at < CHECK_IN_KNOWN_MS;
    if (known && checkInOk(c)) return 'online';
    if (!st?.lan || st.lan.ok) return 'unknown'; // not checked yet, or an old "ok"
    return known ? 'offline' : 'unreachable';
  }
  if (st) return st.ok ? 'online' : 'offline';
  return 'unknown';
}

export const isOnline = (device, statusMap, now) => deviceState(device, statusMap, now) === 'online';
/** Counted as offline. */
export const isOffline = (device, statusMap, now) => ['offline', 'unreachable'].includes(deviceState(device, statusMap, now));

/**
 * Status entry for a cloud display (same shape everywhere: usePiStatus statusMap, getPiStatus):
 *   { ok, online, lan, checkIn, data, lastSeen, latency, checkedAt, error }
 *
 * @param device  store device
 * @param lan     result of this browser's direct check on the display's IP, or null
 */
export function cloudStatusEntry(device, { lan = null, now = Date.now() } = {}) {
  const lanEntry = lan ? {
    ok: Boolean(lan.ok), error: lan.error, latency: lan.latency,
    checkedAt: lan.checkedAt || new Date(now), data: lan.data,
  } : null;
  const state = deviceState(device, { [device.id]: { lan: lanEntry } }, now);
  const online = state === 'online';
  return {
    ok: online,
    online,
    lan: lanEntry,
    checkIn: device.checkIn || null,
    data: {
      ...(online && lanEntry?.ok && lanEntry.data ? lanEntry.data : {}),
      status: online ? 'online' : 'offline',
    },
    // the last time it answered this browser or checked in with the website, whichever is later
    lastSeen: Math.max(num(lan?.lastSeen) || 0, device.checkIn ? device.checkIn.at - device.checkIn.ageMs : 0) || null,
    latency: lanEntry?.latency,
    checkedAt: lanEntry?.checkedAt || new Date(now),
    error: online ? undefined
      : state === 'saved' ? 'Saved in your account, but this display is not verified yet.'
        : state === 'offline' ? 'The display is off or has no internet connection.'
          : lanEntry?.error || 'This display has not been checked from this browser yet.',
  };
}

/** Counts for the sidebar and the Dashboard tiles (one function, so they agree). */
export function statusCounts(devices, statusMap, now = Date.now()) {
  const c = { total: devices.length, online: 0, offline: 0, saved: 0, unknown: 0 };
  devices.forEach((d) => {
    const s = deviceState(d, statusMap, now);
    c[s === 'unreachable' ? 'offline' : s] += 1;
  });
  return c;
}
