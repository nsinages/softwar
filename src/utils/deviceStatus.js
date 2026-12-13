// =============================================
// N Signage — one rule for "is this display online?" used by every counter
// and table, so they never disagree.
//
//   1. the status check this browser made on the Pi's IP (usePiStatus statusMap,
//      seeded from localStorage) — the database heartbeat is NOT used;
//   2. a saved name + IP record (registration 'saved') is neither online nor offline;
//   3. never checked from this browser yet: 'unknown'.
// =============================================

/** 'online' | 'offline' | 'saved' | 'unknown' */
export function deviceState(device, statusMap = {}) {
  if (device.registration === 'saved') return 'saved';
  const st = statusMap[device.id];
  if (st) return st.ok ? 'online' : 'offline';
  return 'unknown';
}

export const isOnline = (device, statusMap) => deviceState(device, statusMap) === 'online';
export const isOffline = (device, statusMap) => deviceState(device, statusMap) === 'offline';
