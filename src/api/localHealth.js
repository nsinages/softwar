// =============================================
// N Signage — display health checked by THIS browser, stored in localStorage
//
// Display health, first source: the browser asks the Pi itself,
// http://<pi-ip>:<port>/api/status (the Pi answers with Access-Control-Allow-Origin: *),
// and keeps the result in localStorage under the logged-in account. No website request.
// A failed check only means "not reachable from here"; then the display's last check-in with the
// website decides (utils/deviceStatus.js).
//
// The check only reaches displays on the same Wi-Fi/network as this computer.
// From the https website, Chrome/Edge allow it through Local Network Access
// (the browser asks once for permission to reach devices on the local network);
// browsers without that support report the display as not reachable.
// =============================================

const CACHE_PREFIX = 'nsignage_device_health_v1:';
const TIMEOUT_MS = 5000;
const PRIVATE_IPV4_RX = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/;
const IPV4_RX = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

let account = '';

/** Which account's cache to use (AuthContext sets it on login, clears it on logout). */
export function setHealthAccount(userId) {
  account = userId ? String(userId) : '';
}

function storage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

const cacheKey = () => (account ? `${CACHE_PREFIX}${account}` : null);

/** All cached results of the current account: { [piDeviceId]: entry }. */
export function readHealthCache() {
  const key = cacheKey();
  const ls = storage();
  if (!key || !ls) return {};
  try {
    const v = JSON.parse(ls.getItem(key) || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function writeHealth(piDeviceId, entry) {
  const key = cacheKey();
  const ls = storage();
  if (!key || !ls || !piDeviceId) return;
  try {
    const all = readHealthCache();
    all[piDeviceId] = entry;
    ls.setItem(key, JSON.stringify(all));
  } catch { /* storage full or blocked: the live result is still shown */ }
}

/** Forget the current account's results (logout: display names must not stay on a shared computer). */
export function clearHealthCache() {
  const key = cacheKey();
  try { if (key) storage()?.removeItem(key); } catch { /* storage blocked */ }
}

/** Status-map entry (same shape usePiStatus/getPiStatus return) from a cached record. */
export function entryFromCache(cached) {
  if (!cached) return null;
  return {
    ok: Boolean(cached.ok),
    data: cached.data || undefined,
    error: cached.error || undefined,
    latency: cached.latency,
    lastSeen: cached.lastOkAt || null,
    checkedAt: cached.checkedAt ? new Date(cached.checkedAt) : null,
    cached: true,
  };
}

/**
 * Is the Pi that answered the one in the account? Compared on whatever both sides
 * know: device id, else Pi user name and host name.
 */
export function matchesDevice(device, data) {
  if (!data || typeof data !== 'object') return false;
  if (data.device_id && device.piDeviceId) return data.device_id === device.piDeviceId;
  const user = String(device.deviceId || '').toLowerCase();
  const host = String(device.hostname || '').toLowerCase();
  if (data.pi_username && user && user !== 'saved device' && String(data.pi_username).toLowerCase() !== user) return false;
  if (data.hostname && host && String(data.hostname).toLowerCase() !== host) return false;
  return true;
}

export const healthUrl = (device) => `http://${device.ip}:${Number(device.port) || 5000}/api/status`;

/** Ask the Pi directly. Never touches the website's API or database. */
export async function checkLocalHealth(device) {
  if (device.registration === 'saved') {
    return { ok: false, saved: true, error: 'Saved in your account, but this display is not verified yet.' };
  }
  const prev = readHealthCache()[device.piDeviceId];
  const start = Date.now();
  let result;
  if (!IPV4_RX.test(String(device.ip || ''))) {
    result = { ok: false, error: 'This display has no IP address yet.' };
  } else {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const init = { method: 'GET', mode: 'cors', cache: 'no-store', credentials: 'omit', signal: ctrl.signal };
      // Chrome/Edge Local Network Access: lets the https site reach a private-IP device
      if (PRIVATE_IPV4_RX.test(device.ip)) init.targetAddressSpace = 'local';
      const res = await fetch(healthUrl(device), init);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      result = matchesDevice(device, data)
        ? { ok: data.status ? data.status === 'online' : true, data }
        : { ok: false, error: `A different device answered at ${device.ip}. The display may have a new IP address.` };
    } catch (err) {
      result = {
        ok: false,
        error: err?.name === 'AbortError'
          ? `No answer from ${device.ip}. Check that the display is on and that this computer is on the same Wi-Fi.`
          : `Cannot reach ${device.ip} from this browser. This computer must be on the same Wi-Fi as the display.`,
      };
    } finally {
      clearTimeout(timer);
    }
  }
  const now = Date.now();
  const entry = {
    ok: result.ok,
    data: result.data ? {
      status: result.data.status, hostname: result.data.hostname, pi_username: result.data.pi_username,
      device_id: result.data.device_id, media_count: result.data.media_count, current_media: result.data.current_media,
      player: result.data.player,
    } : undefined,
    error: result.error,
    latency: now - start,
    checkedAt: now,
    lastOkAt: result.ok ? now : prev?.lastOkAt || null,
  };
  writeHealth(device.piDeviceId, entry);
  return { ...entryFromCache(entry), data: result.data, cached: false };
}
