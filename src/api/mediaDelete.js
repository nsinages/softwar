// =============================================
// N Signage — deleting media files from a cloud display, by the fastest way that works
//
//   1. same Wi-Fi: straight to the display (POST /lan-delete)              about a second
//   2. another network: over the WebRTC connection the Media page uses     a few seconds
//   3. otherwise the cloud queue: the display deletes at its next check    up to about a minute
//
// Deleting twice is harmless (a missing file counts as deleted), so files a way did not answer for
// simply take the next one. Pure logic; the ways are injected (src/api/piApi.js), tested in Node.
// =============================================
const LAN_BATCH = 200;
const P2P_BATCH = 50;     // the names must fit one 16 KiB control frame
const CLOUD_BATCH = 100;  // = MAX_DELETE_FILES in api/device.js

// How long to wait for an answer before taking the next way
const LIMITS = {
  lanUnknown: 4000,       // never reached directly yet: probably another network
  lan: 20000,
  p2p: 10000,             // includes connecting when no connection is open
};

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** fn(signal), or { ok: false } when it fails or takes longer than `ms` (then signal aborts). */
async function limited(fn, ms) {
  const ctrl = new AbortController();
  let timer;
  try {
    return await Promise.race([
      fn(ctrl.signal),
      new Promise((resolve) => { timer = setTimeout(() => { ctrl.abort(); resolve({ ok: false }); }, ms); }),
    ]);
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * deps: lanEligible(device), lanWorks(device), p2pAvailable(device),
 *   deleteLan / deleteP2P(device, names, { signal }) → { ok, deleted: [names], failed: [{ name, error }] },
 *   deleteCloud(device, names) → { ok, error? }
 * → remove(device, names) → { deleted: [names], queued: [names], failed: [{ name, error }] }
 */
export function createMediaDeleter(deps) {
  const limits = { ...LIMITS, ...deps.limits };

  return async function remove(device, names) {
    let left = [...new Set(names)];
    const deleted = [];
    const queued = [];
    const failed = [];

    const tryWay = async (way, batch, ms) => {
      for (const part of chunks(left, batch)) {
        const r = await limited((signal) => way(device, part, { signal }), ms);
        if (!r?.ok) return; // this way does not work now: the rest takes the next one
        const gone = part.filter((n) => r.deleted.includes(n));
        const bad = r.failed.filter((f) => part.includes(f.name) && !gone.includes(f.name));
        deleted.push(...gone);
        failed.push(...bad);
        const done = new Set([...gone, ...bad.map((f) => f.name)]);
        left = left.filter((n) => !done.has(n));
      }
    };

    if (deps.lanEligible(device)) await tryWay(deps.deleteLan, LAN_BATCH, deps.lanWorks(device) ? limits.lan : limits.lanUnknown);
    if (left.length && deps.p2pAvailable(device)) await tryWay(deps.deleteP2P, P2P_BATCH, limits.p2p);
    for (const part of chunks(left, CLOUD_BATCH)) {
      const r = await deps.deleteCloud(device, part);
      if (r.ok) queued.push(...part);
      else failed.push(...part.map((name) => ({ name, error: r.error })));
    }
    return { deleted, queued, failed };
  };
}

// ---------------------------------------------
// The website's file list is what the display last reported, so right after a direct delete it can
// still name the deleted files. They are remembered (this tab only) until a newer report arrives.
// ---------------------------------------------
const MEMORY_KEY = 'nsignage_deleted_media';
const REPORT_MARGIN_MS = 1000; // a report on its way during the delete may still name the file
const MAX_REMEMBERED = 1000;

export function createDeletedMemory({ storage, now = Date.now } = {}) {
  const read = () => {
    try {
      const v = JSON.parse(storage.getItem(MEMORY_KEY) || '[]');
      return Array.isArray(v) ? v : [];
    } catch { return []; }
  };
  const write = (rows) => { try { storage.setItem(MEMORY_KEY, JSON.stringify(rows.slice(-MAX_REMEMBERED))); } catch { /* private mode */ } };
  return {
    add(deviceId, names) {
      const at = now();
      write([...read().filter((r) => !(r.d === deviceId && names.includes(r.n))), ...names.map((n) => ({ d: deviceId, n, at }))]);
    },
    /** `list` without files deleted after the display's last report (reportAgeMs old; null = unknown). */
    filter(deviceId, list, reportAgeMs) {
      const reportedAt = Number.isFinite(reportAgeMs) ? now() - reportAgeMs : 0;
      const rows = read();
      const keep = rows.filter((r) => r.d !== deviceId || r.at + REPORT_MARGIN_MS > reportedAt);
      if (keep.length !== rows.length) write(keep);
      const hidden = new Set(keep.filter((r) => r.d === deviceId).map((r) => r.n));
      return hidden.size ? list.filter((m) => !hidden.has(m.filename || m.name)) : list;
    },
  };
}
