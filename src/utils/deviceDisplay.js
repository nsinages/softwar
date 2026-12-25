// =============================================
// N Signage — storage and orientation formatting for device cards/tables.
// Pure functions (unit-tested in tests/frontend-utils.test.mjs).
// =============================================

export const ORIENTATIONS = ['landscape', 'portrait'];
// Stored values stay 'landscape' / 'portrait' (database, API, Pi agent); customers see Horizontal / Vertical.
export const ORIENTATION_LABEL = { landscape: 'Horizontal', portrait: 'Vertical' };
export const ORIENTATION_HINT = {
  landscape: 'The TV stands normally. Every image and video is shown upright and fitted to the screen.',
  portrait: 'The TV is mounted on its side. Every image and video is rotated to stand upright and fill the tall screen.',
};

const GB = 1024 ** 3; // binary units, like `df -h` on the Pi, shown as "GB"

const validBytes = (v) => Number.isSafeInteger(v) && v >= 0;

/** 5583457484 → "5.2 GB" (one decimal, consistent rounding). */
export function formatGB(bytes) {
  return `${(Math.round((bytes / GB) * 10) / 10).toFixed(1)} GB`;
}

const MB = 1024 ** 2;

/** Media total: "19 MB" below 1 GB (moves with every upload), "1.50 GB" above. */
function formatMedia(bytes) {
  return bytes < GB ? `${Math.round(bytes / MB)} MB` : `${(bytes / GB).toFixed(2)} GB`;
}

/**
 * Storage view for a device, or { available: false } when there is nothing trustworthy to show:
 * the Pi is offline, sent no report, or the numbers are inconsistent. Never a fake zero.
 *
 * usedBytes is the filesystem's own "used" (agent 2.1-ns2+). Older agents only report free/total;
 * then used = total − free, which also counts root-reserved blocks, so it is marked approximate.
 */
export function storageView(storage, online) {
  if (!online || !storage) return { available: false };
  const { totalBytes, freeBytes, usedBytes } = storage;
  if (!validBytes(totalBytes) || totalBytes <= 0) return { available: false };
  let used = usedBytes;
  let approximate = false;
  if (!validBytes(used) || used > totalBytes) {
    if (!validBytes(freeBytes) || freeBytes > totalBytes) return { available: false };
    used = totalBytes - freeBytes;
    approximate = true;
  }
  const percent = Math.round((used / totalBytes) * 1000) / 10;
  return {
    available: true,
    approximate,
    usedBytes: used,
    totalBytes,
    percent,
    label: `${formatGB(used)} / ${formatGB(totalBytes)}`,
    percentLabel: `${percent.toFixed(1)}% used`,
    // The OS takes ~5 GB, so uploads of a few MB never move the 0.1 GB disk figure: the media
    // folder's own total (from the Pi's file list) is what visibly changes on upload/delete.
    mediaLabel: validBytes(storage.mediaBytes) && validBytes(storage.mediaCount)
      ? `Media: ${formatMedia(storage.mediaBytes)} · ${storage.mediaCount} file${storage.mediaCount === 1 ? '' : 's'}`
      : null,
  };
}

/**
 * Device to open a page with: the one asked for, else the customer's only display. With several
 * displays nothing is chosen for them.
 */
export function initialDeviceId(devices, askedFor) {
  return askedFor || (devices.length === 1 ? devices[0].id : '');
}

/** The storage report to show: a live status check (fresher) wins over the device list. */
export function deviceStorage(device, statusEntry) {
  return statusEntry?.data?.storage || device?.storage || null;
}

/**
 * Name to show for a display. For account (cloud) displays `deviceId` holds the Pi's Linux
 * username (often the same "ns" on every Pi; lanUpload/localHealth match on it), so the
 * customer's display name wins. Browser-saved displays keep "<Pi name> (<nickname>)".
 */
export function deviceName(device) {
  if (!device) return '';
  if (device.cloud) return device.nickName || device.hostname || device.deviceId || '';
  return device.nickName && device.nickName !== device.deviceId
    ? `${device.deviceId} (${device.nickName})`
    : device.deviceId || device.nickName || '';
}

export const orientationOf = (device) => (device?.orientation === 'portrait' ? 'portrait' : 'landscape');

/**
 * Has the Pi applied the orientation chosen on the website?
 *   'applied'     the Pi reported the same orientation
 *   'pending'     saved on the website; the Pi picks it up on its next sync (e.g. it is offline)
 *   'unsupported' the Pi's agent does not know orientations yet (needs the agent update)
 *   'saved'       a name + IP record no Pi has confirmed yet
 */
export function orientationStatus(device) {
  if (!device || device.registration === 'saved') return 'saved';
  if (!(device.capabilities || []).includes('orientation')) return 'unsupported';
  return device.reportedOrientation === orientationOf(device) ? 'applied' : 'pending';
}
