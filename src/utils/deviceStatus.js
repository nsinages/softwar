// =============================================
// N Signage — one rule for "is this display online?" used by every counter,
// table and page (sidebar, Dashboard, Devices, Media, Upload), so they never disagree.
//
// Health is LOCAL ONLY: this browser asks the display itself (http://<ip>:5000/api/status,
// api/localHealth.js) and keeps the answer in localStorage. The website's database supplies the
// display's IP and account details, never its health.
//   online       the display answered this browser recently
//   unreachable  it did not answer. NOT the same as "switched off": this browser may be on another
//                network, or may not be allowed to reach local devices (e.g. every iPhone browser)
//   saved        a name + IP record no display has confirmed yet
// Whether files can be sent from another network (device.p2p) is separate and never depends on this.
//
// The local-network dashboard (non-cloud) uses the same direct check and says 'offline'.
//
// Pure functions without imports, so Node can test them as they are.
// =============================================

/** An answer counts while it is recent: longer than the longest check interval in Settings (300 s). */
export const LAN_FRESH_MS = 360_000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function answeredRecently(lan, now) {
  if (!lan?.ok) return false;
  const t = lan.checkedAt instanceof Date ? lan.checkedAt.getTime() : num(lan.checkedAt);
  return t === null || now - t < LAN_FRESH_MS;
}

/** 'online' | 'unreachable' (cloud) | 'offline' (local dashboard) | 'saved' | 'unknown' (not checked yet) */
export function deviceState(device, statusMap = {}, now = Date.now()) {
  if (!device) return 'unknown';
  if (device.registration === 'saved') return 'saved';
  const st = statusMap?.[device.id];
  if (device.cloud) {
    if (!st?.lan) return 'unknown';
    if (answeredRecently(st.lan, now)) return 'online';
    return st.lan.ok ? 'unknown' : 'unreachable'; // an old "ok" says nothing about now
  }
  if (st) return st.ok ? 'online' : 'offline';
  return 'unknown';
}

export const isOnline = (device, statusMap, now) => deviceState(device, statusMap, now) === 'online';
/** Did not answer this browser (local dashboard: offline). */
export const isOffline = (device, statusMap, now) => ['offline', 'unreachable'].includes(deviceState(device, statusMap, now));

/**
 * Status entry for a cloud display (same shape everywhere: usePiStatus statusMap, getPiStatus):
 *   { ok, online, lan, data, lastSeen, latency, checkedAt, error }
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
    data: {
      ...(online && lanEntry.data ? lanEntry.data : {}),
      status: online ? 'online' : 'offline',
    },
    lastSeen: lan?.lastSeen ?? null, // the last time the display answered this browser
    latency: lanEntry?.latency,
    checkedAt: lanEntry?.checkedAt || new Date(now),
    error: online ? undefined
      : state === 'saved' ? 'Saved in your account, but this display is not verified yet.'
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
