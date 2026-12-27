// =============================================
// N Signage — Cloud relay client
//
// Used when the website is hosted on the internet (e.g. software.nsinages.in).
// A hosted site cannot reach a Raspberry Pi on the customer's Wi-Fi, so it
// talks to the cloud relay (/api/*) instead, and each Pi connects out to the
// same relay (N-Signage/app/cloud_agent.py).
// =============================================
import axios from 'axios';
import { replaceDevices } from '../data/store';
import { LOGGED_OUT_EVENT } from './authApi';
import { checkInFrom } from '../utils/deviceStatus';

// Mode detection lives in ./mode.js (also used by the device store); re-exported here.
export { connectionMode, isCloudMode } from './mode';

/** A Pi added in this browser through the cloud relay. */
export const isCloudDevice = (device) => Boolean(device?.cloud && device?.piDeviceId);

/** Tell the app the login session is gone (expired, revoked, password changed elsewhere). */
export function notifyIfLoggedOut(error) {
  const data = error?.response?.data;
  if (error?.response?.status === 401 && data?.reason === 'not-logged-in') {
    try { window.dispatchEvent(new Event(LOGGED_OUT_EVENT)); } catch { /* non-browser */ }
    return true;
  }
  return false;
}

export function cloudError(error, context) {
  const data = error.response?.data;
  notifyIfLoggedOut(error);
  if (data?.error) return `${context} failed: ${data.error}`;
  if (error.code === 'ECONNABORTED') return `${context} timed out. Check your internet connection.`;
  if (error.response?.status === 404) return `${context} failed: the cloud service is not available on this website yet.`;
  return `${context} failed: ${error.message || 'Unknown error'}`;
}

const deviceUrl = (device, action, extra = '') =>
  `/api/device?deviceId=${encodeURIComponent(device.piDeviceId)}&action=${action}${extra}`;

// ---- Find, add, rename, remove ---------------------------------------------

/**
 * Pis that synced with the cloud from this browser's network in the last
 * 2 minutes. `identifier` (Pi Linux username) is an optional filter.
 */
export async function cloudFindPi(identifier = '', { ip = '' } = {}) {
  const params = new URLSearchParams();
  if (identifier) params.set('identifier', identifier);
  if (ip) params.set('ip', ip);
  const q = params.toString() ? `?${params}` : '';
  try {
    const res = await axios.get(`/api/find${q}`, { timeout: 15000 });
    return { log: [], devices: [], ...res.data };
  } catch (error) {
    notifyIfLoggedOut(error);
    const data = error.response?.data;
    const status = error.response?.status;
    // 503 = relay up but its storage is not configured/reachable; no response = network/timeout
    const reason = data?.reason || (status === 503 ? 'cloud-not-configured' : status ? 'cloud-error' : 'cloud-unreachable');
    console.error(`[PI DISCOVERY] /api/find failed (${status || error.code || 'network'}): ${data?.error || error.message}`);
    return {
      found: false,
      identifier,
      reason,
      status,
      error: data?.error || cloudError(error, 'Cloud search'),
      devices: [],
      log: [...(data?.log || []), cloudError(error, 'Cloud search')],
    };
  }
}

/** Store-shaped record for a Pi added in this browser (see data/store.js). */
function toStoreDevice(d) {
  return {
    id: `cloud-${d.deviceId}`,
    cloud: true,
    piDeviceId: d.deviceId,
    uid: d.uid || null,
    // 'verified' = a real Pi confirmed it; 'saved' = name + IP saved by the customer, not connected yet
    registration: d.registration || 'verified',
    expectedDeviceUid: d.expectedDeviceUid || null,
    deviceId: d.username || d.name || 'Saved device',
    nickName: d.name || '',
    location: d.location || '',
    hostname: d.hostname || undefined,
    ip: d.ip || '',
    port: d.port || 5000,
    // The display and this browser use the same internet connection (same Wi-Fi, most likely)
    sameNetwork: d.sameNetwork === true,
    // Last check-in with the website: only decides when this browser cannot reach the display itself
    checkIn: d.registration === 'saved' ? null : checkInFrom(d),
    agentVersion: d.agentVersion || null,
    capabilities: d.capabilities || [],
    storage: d.storage || null,
    orientation: d.orientation === 'portrait' ? 'portrait' : 'landscape',
    reportedOrientation: d.reportedOrientation || null,
    imageDurations: d.imageDurations && typeof d.imageDurations === 'object' ? d.imageDurations : {},
    mediaOrder: Array.isArray(d.mediaOrder) ? d.mediaOrder : [],
    addedVia: d.via || null,
    createdAt: d.addedAt ? new Date(d.addedAt).toISOString() : undefined,
    // Remote (different-network) upload over WebRTC: present only when the website enables it
    p2p: d.p2p && typeof d.p2p === 'object' ? { ready: d.p2p.ready === true, reason: d.p2p.reason || null } : null,
  };
}

let networkClaimAllowed = true;
/** False when the server only accepts pairing codes (NSIGNAGE_NETWORK_CLAIM=off). */
export const isNetworkClaimAllowed = () => networkClaimAllowed;

let p2pConfig = { enabled: false, iceServers: [] };
/** Remote upload (WebRTC) settings from the last device list: { enabled, iceServers } (STUN only). */
export const getP2PConfig = () => p2pConfig;

// The list brings each display's IP, account details, remote-upload readiness and last check-in.
// Reloaded rarely to keep website and database requests low; same-Wi-Fi health needs no request.
export const DEVICE_LIST_MS = 120_000;
let listRequestedAt = 0;
let listLoading = null;
/** Is it time to load the device list again? (counted from the last attempt, also a failed one) */
export const deviceListDue = (now = Date.now()) => now - listRequestedAt >= DEVICE_LIST_MS;
/** Reload the device list if it is due; joins a reload already on its way. */
export function refreshDeviceListIfDue() {
  if (!listLoading && deviceListDue()) listLoading = syncCloudDevices().finally(() => { listLoading = null; });
  return listLoading;
}

/** Load this account's Pis from the cloud into the local device cache. */
export async function syncCloudDevices() {
  listRequestedAt = Date.now();
  try {
    const res = await axios.get('/api/devices', { timeout: 15000 });
    const list = (res.data.devices || []).map(toStoreDevice);
    networkClaimAllowed = res.data.networkClaim !== false;
    const p = res.data.p2p;
    p2pConfig = p?.enabled === true && Array.isArray(p.iceServers)
      ? { enabled: true, iceServers: p.iceServers.filter((s) => typeof s?.urls === 'string' && /^stuns?:/i.test(s.urls)) }
      : { enabled: false, iceServers: [] };
    replaceDevices(list);
    return { ok: true, devices: list };
  } catch (error) {
    return { ok: false, error: cloudError(error, 'Loading your devices') };
  }
}

/** Add Device: register a Pi found by cloudFindPi (same Wi-Fi) to this account. */
export async function cloudClaim(claimNonce, { name, location } = {}) {
  try {
    const res = await axios.post('/api/devices', { claimNonce, name, location }, { timeout: 15000 });
    await syncCloudDevices();
    return { ok: true, device: toStoreDevice(res.data.device) };
  } catch (error) {
    return { ok: false, reason: error.response?.data?.reason, error: cloudError(error, 'Adding the device') };
  }
}

/**
 * Add Device by name + IP (optional hostname, device UID, pairing code).
 * Without a pairing code the record is saved but NOT verified (status unknown).
 */
export async function cloudSaveDevice(fields) {
  try {
    const res = await axios.post('/api/devices?action=save', fields, { timeout: 20000 });
    await syncCloudDevices();
    return { ok: true, verified: res.data.verified, device: toStoreDevice(res.data.device) };
  } catch (error) {
    return { ok: false, reason: error.response?.data?.reason, error: error.response?.data?.error || cloudError(error, 'Saving the device') };
  }
}

/** Add Device with the one-time pairing code shown on the display. */
export async function cloudPair(code, { name, location } = {}) {
  try {
    const res = await axios.post('/api/devices?action=pair', { code, name, location }, { timeout: 15000 });
    await syncCloudDevices();
    return { ok: true, device: toStoreDevice(res.data.device) };
  } catch (error) {
    return { ok: false, reason: error.response?.data?.reason, error: cloudError(error, 'Adding the device') };
  }
}

/** Pis added in this browser before customer accounts existed (one-time link). */
export async function cloudLegacyDevices() {
  try {
    const res = await axios.get('/api/devices?action=legacy', { timeout: 15000 });
    return { ok: true, available: res.data.available, devices: res.data.devices || [] };
  } catch (error) {
    return { ok: false, error: cloudError(error, 'Checking older devices') };
  }
}

export async function cloudLinkLegacy(deviceId, code = '') {
  try {
    await axios.post('/api/devices?action=link-legacy', { deviceId, ...(code && { code }) }, { timeout: 15000 });
    await syncCloudDevices();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error.response?.data?.reason, error: cloudError(error, 'Linking the device') };
  }
}

export async function cloudRename(device, { name, location, ip, orientation }) {
  try {
    // IP can only be changed for a saved record (a verified Pi reports its own IP)
    const body = {
      name, location,
      ...(device.registration === 'saved' && ip !== undefined && { ip }),
      ...(orientation !== undefined && { orientation }),
    };
    await axios.patch(`/api/devices?deviceId=${encodeURIComponent(device.piDeviceId)}`, body, { timeout: 15000 });
    await syncCloudDevices();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: cloudError(error, 'Saving the device') };
  }
}

/** How long one image is shown on this display (seconds), or null to go back to the default. */
export async function cloudSetImageDuration(device, name, seconds) {
  try {
    const res = await axios.patch(
      `/api/devices?deviceId=${encodeURIComponent(device.piDeviceId)}`,
      { imageDuration: { name, seconds } },
      { timeout: 15000 },
    );
    syncCloudDevices(); // refresh the local device cache in the background
    return { ok: true, imageDurations: res.data?.device?.imageDurations || {} };
  } catch (error) {
    return { ok: false, error: cloudError(error, 'Saving the display time') };
  }
}

/** The order files play in on this display (file names, first to last); [] = by name. */
export async function cloudSetMediaOrder(device, names) {
  try {
    const res = await axios.patch(
      `/api/devices?deviceId=${encodeURIComponent(device.piDeviceId)}`,
      { mediaOrder: names },
      { timeout: 15000 },
    );
    syncCloudDevices(); // refresh the local device cache in the background
    return { ok: true, mediaOrder: res.data?.device?.mediaOrder || [] };
  } catch (error) {
    return { ok: false, error: cloudError(error, 'Saving the play order') };
  }
}

export async function cloudRemove(device) {
  try {
    await axios.delete(`/api/devices?deviceId=${encodeURIComponent(device.piDeviceId)}`, { timeout: 20000 });
    await syncCloudDevices();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: cloudError(error, 'Removing the device') };
  }
}

// ---- Device actions (same result shapes as piApi.js) ------------------------

export async function cloudMedia(device) {
  try {
    const res = await axios.get(deviceUrl(device, 'media'), { timeout: 15000 });
    return { ok: true, data: res.data.media || [], pending: res.data.pending || [], online: res.data.online, reportAgeMs: res.data.heartbeatAgeMs ?? null };
  } catch (error) {
    return { ok: false, error: cloudError(error, 'Fetch media') };
  }
}

// Uploads to cloud devices go through ./transferApi.js (direct, encrypted transfers with
// checksums, cancel/retry, and success only after the Pi confirms).

/**
 * Queue files for deletion: the display deletes them at its next check with the website (cloudMedia
 * lists them as `pending` until it answered). The fallback of src/api/mediaDelete.js.
 */
export async function cloudQueueDelete(device, filenames) {
  try {
    await axios.post(deviceUrl(device, 'command'), { type: 'delete', filenames }, { timeout: 15000 });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: cloudError(error, 'Delete') };
  }
}
