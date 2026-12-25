// =============================================
// N Signage V2 — Raspberry Pi API Service
// Communicates with Pi Flask APIs over LAN
// =============================================

import axios from 'axios';
import { getSettings } from '../data/store';
import {
  isCloudDevice, cloudMedia, cloudQueueDelete, cloudStatus,
} from './cloudApi';
import { checkLocalHealth } from './localHealth';
import { cloudStatusEntry } from '../utils/deviceStatus';
import { sendFileDirect } from './transferApi';
import { previewBridgeEligible, directWorks, deleteDirect } from './lanBridge';
import { p2pAvailable, deleteP2P } from './p2pUpload';
import { createMediaDeleter, createDeletedMemory } from './mediaDelete';
import { MEDIA_TYPES, IMAGE_EXTS, VIDEO_EXTS, checkMediaFile } from '../../shared/mediaTypes';

const STATUS_TIMEOUT = 5000;    // 5s for status checks
const UPLOAD_TIMEOUT = 600000;  // 10min for uploads (large videos over Wi-Fi)
const DEFAULT_TIMEOUT = 10000;  // 10s for other calls

// Requests go through the same-origin proxy (/pi-proxy, served by Vite in
// development and by server/index.js in production). Set VITE_PI_DIRECT=true
// only when the site is hosted elsewhere and every Pi has CORS enabled.
const PI_DIRECT = import.meta.env.VITE_PI_DIRECT === 'true';

// Same list as the Pi (N-Signage/app/config.py) — see shared/mediaTypes.js
export const ALLOWED_EXT = new RegExp(`\\.(${Object.keys(MEDIA_TYPES).join('|')})$`, 'i');
export const ALLOWED_TYPES = [...new Set(Object.values(MEDIA_TYPES).map((t) => t.mime))];
export const ALLOWED_LABEL = [...IMAGE_EXTS, ...VIDEO_EXTS].map((e) => e.toUpperCase()).join(', ');

/** Port of a device, falling back to the port configured in Settings. */
export function devicePort(device) {
  const port = Number(device?.port);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : getSettings().apiPort;
}

function piUrl(ip, port) {
  return PI_DIRECT ? `http://${ip}:${port}` : `/pi-proxy/${ip}/${port}`;
}

/**
 * Where a LAN upload is sent. Media bytes go straight from the browser to the
 * Pi (never through any server) whenever the request can be a CORS "simple
 * request": a page served over http (no mixed-content block) and no API key
 * (an X-API-Key header forces a preflight that Pi servers do not all answer).
 * Pi servers send Access-Control-Allow-Origin: * on /api/upload. Otherwise the
 * upload falls back to the same-origin /pi-proxy, as before.
 */
function piUploadUrl(ip, port) {
  const httpPage = typeof window !== 'undefined' && window.location?.protocol === 'http:';
  const direct = PI_DIRECT || (httpPage && !getSettings().apiKey);
  return direct ? `http://${ip}:${port}/api/upload` : `${piUrl(ip, port)}/api/upload`;
}

function authHeaders() {
  const { apiKey } = getSettings();
  return apiKey ? { 'X-API-Key': apiKey } : {};
}

/**
 * URL of a media file on a Pi, usable in <img>/<video> src.
 * Cloud devices: always null. The website keeps no copy of any media, and browsers block pages
 * from loading files from local-network devices (mixed content on https; Chrome's Local Network
 * Access on http). The Media page gets previews through the Pi's helper window instead
 * (lanBridge.js).
 */
export function piMediaUrl(device, filename) {
  if (isCloudDevice(device)) return null;
  return `${piUrl(device.ip, devicePort(device))}/media/${encodeURIComponent(filename)}`;
}

/**
 * Normalize errors into a user-friendly message
 */
function normalizeError(error, context = 'Operation') {
  if (axios.isCancel(error)) {
    return `${context} cancelled.`;
  }
  if (error.code === 'ECONNABORTED' || error.message?.includes('timeout')) {
    return `${context} timed out. The display may be offline or unreachable.`;
  }
  if (error.code === 'ERR_NETWORK' || error.message?.includes('Network Error')) {
    return `${context} failed: Network error. Check that the display is online and reachable at this IP.`;
  }
  if (error.response) {
    const status = error.response.status;
    const data = error.response.data;
    const msg = typeof data === 'string' ? data.slice(0, 200) : data?.error || data?.message;
    if (status === 401) return `${context} failed: The display rejected the API key. Set the correct key in Settings.`;
    if (status === 403) return `${context} failed: ${msg || 'Access denied'}.`;
    if (status === 404) return `${context} failed: Not found on the display (HTTP 404). Ensure the display is running the latest N-Signage server.`;
    if (status === 413) return `${context} failed: File too large for the display to accept.`;
    if (status === 502) return `${context} failed: The display is unreachable.`;
    if (status >= 500) return `${context} failed: display server error — ${msg || 'unknown error'}.`;
    return `${context} failed (HTTP ${status}): ${msg || 'Unknown server error'}.`;
  }
  return `${context} failed: ${error.message || 'Unknown error'}`;
}

// =============================================
// GET /api/status
// =============================================
/**
 * Get the current status of a Raspberry Pi.
 * @param {{ip: string, port?: number}} device
 * @returns {Promise<{ok: boolean, data?: object, error?: string, latency?: number}>}
 */
export async function getPiStatus(device, { fresh = true } = {}) {
  // Cloud accounts: ONLINE comes from the Pi's authenticated cloud heartbeat; this browser's
  // direct check on the Pi's IP (same Wi-Fi) is kept separately as `lan` and never makes a
  // display that is syncing with the website "offline". `fresh` asks the website for this
  // display's latest heartbeat; without it the one from the last device list is used.
  if (isCloudDevice(device)) {
    const [lan, cloud] = await Promise.all([
      checkLocalHealth(device).catch(() => null),
      fresh && device.registration !== 'saved' ? cloudStatus(device).catch(() => null) : null,
    ]);
    return cloudStatusEntry(device, { lan, cloud: cloud && cloud.heartbeatAgeMs !== undefined ? cloud : null });
  }
  const start = Date.now();
  try {
    const res = await axios.get(`${piUrl(device.ip, devicePort(device))}/api/status`, {
      timeout: STATUS_TIMEOUT,
    });
    return {
      ok: true,
      data: res.data,
      latency: Date.now() - start,
    };
  } catch (error) {
    return {
      ok: false,
      error: normalizeError(error, 'Status check'),
      latency: Date.now() - start,
    };
  }
}

// =============================================
// GET /api/media
// =============================================
/**
 * Get the list of media files on a Raspberry Pi.
 * @param {{ip: string, port?: number}} device
 * @returns {Promise<{ok: boolean, data?: Array, error?: string}>}
 */
export async function getPiMedia(device) {
  if (isCloudDevice(device)) {
    const r = await cloudMedia(device);
    // just deleted straight from the display: its last report may still name those files
    return r.ok ? { ...r, data: deletedMemory.filter(device.piDeviceId, r.data, r.reportAgeMs) } : r;
  }
  try {
    const res = await axios.get(`${piUrl(device.ip, devicePort(device))}/api/media`, {
      timeout: DEFAULT_TIMEOUT,
    });
    // Accept array or { media: [...] } shaped responses
    const rawList = Array.isArray(res.data)
      ? res.data
      : res.data?.media || res.data?.files || [];
    // Older Pi servers return plain filename strings — normalize to objects
    const mediaList = rawList
      .map((m) => (typeof m === 'string' ? { name: m } : m))
      .filter((m) => m && typeof (m.filename || m.name) === 'string');
    return { ok: true, data: mediaList };
  } catch (error) {
    return { ok: false, error: normalizeError(error, 'Fetch media') };
  }
}

// =============================================
// POST /api/upload
// =============================================
/**
 * Upload a media file to a Raspberry Pi.
 * @param {{ip: string, port?: number}} device
 * @param {File} file - File object from input
 * @param {function} [onProgress] - Progress callback (0–100)
 * @returns {Promise<{ok: boolean, data?: object, error?: string}>}
 */
export async function uploadMedia(device, file, onProgress = null) {
  const typeError = checkMediaFile(file.name, file.type);
  if (typeError) return { ok: false, error: typeError };

  // Cloud devices: direct, end-to-end encrypted transfer; ok only once the Pi confirmed it saved the file
  if (isCloudDevice(device)) {
    const r = await sendFileDirect(device, file, {
      onUpdate: (u) => { if (u.phase === 'uploading' && u.total) onProgress?.(Math.round((u.loaded / u.total) * 100)); },
    });
    return r.ok ? { ok: true, data: { filename: r.transfer?.savedAs } } : { ok: false, error: r.error || 'Transfer not completed yet', transfer: r };
  }

  const formData = new FormData();
  formData.append('file', file);

  try {
    const res = await axios.post(piUploadUrl(device.ip, devicePort(device)), formData, {
      timeout: UPLOAD_TIMEOUT,
      headers: authHeaders(),
      onUploadProgress: (progressEvent) => {
        if (onProgress && progressEvent.total) {
          const pct = Math.round((progressEvent.loaded * 100) / progressEvent.total);
          onProgress(pct);
        }
      },
    });
    return { ok: true, data: res.data };
  } catch (error) {
    return { ok: false, error: normalizeError(error, 'Upload') };
  }
}

// =============================================
// DELETE /api/media/<filename>
// =============================================
const deletedMemory = createDeletedMemory({
  storage: { getItem: (k) => sessionStorage.getItem(k), setItem: (k, v) => sessionStorage.setItem(k, v) },
});
const removeFromCloudDevice = createMediaDeleter({
  lanEligible: previewBridgeEligible, lanWorks: directWorks, deleteLan: deleteDirect,
  p2pAvailable, deleteP2P, deleteCloud: cloudQueueDelete,
});

/**
 * Delete media files from a Raspberry Pi.
 * @param {{ip: string, port?: number}} device
 * @param {string[]} filenames
 * @returns {Promise<{deleted: string[], queued: string[], failed: Array<{name: string, error: string}>}>}
 *   queued: the display deletes them at its next check with the website (up to about a minute)
 */
export async function deleteMediaFiles(device, filenames) {
  if (isCloudDevice(device)) {
    const r = await removeFromCloudDevice(device, filenames);
    if (r.deleted.length) deletedMemory.add(device.piDeviceId, r.deleted);
    return r;
  }
  const deleted = [];
  const failed = [];
  const todo = [...filenames];
  const worker = async () => {
    while (todo.length) {
      const name = todo.shift();
      try {
        await axios.delete(
          `${piUrl(device.ip, devicePort(device))}/api/media/${encodeURIComponent(name)}`,
          { timeout: DEFAULT_TIMEOUT, headers: authHeaders() }
        );
        deleted.push(name);
      } catch (error) {
        failed.push({ name, error: normalizeError(error, 'Delete') });
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { deleted, queued: [], failed };
}

// =============================================
// Batch status check
// =============================================
/**
 * Check the status of multiple Pis in parallel.
 * @param {Array<{id, ip, port?}>} devices
 * @returns {Promise<Object>} map of id -> status result
 */
export async function checkAllDevices(devices, opts) {
  const results = await Promise.all(
    devices.map((d) => getPiStatus(d, opts).then((r) => ({ id: d.id, ...r })))
  );
  const map = {};
  results.forEach((r) => {
    map[r.id] = r;
  });
  return map;
}
