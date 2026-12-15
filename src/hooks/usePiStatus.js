// =============================================
// N Signage V2 — usePiStatus Hook
// Checks all Pi devices on an interval. One shared poller for the whole app,
// however many components use the hook (the shell and the Dashboard used to
// poll twice). Cloud displays: each refresh reloads the device list (the Pis'
// authenticated heartbeats decide online/offline, see utils/deviceStatus.js) and
// checks the same Wi-Fi from this browser (api/localHealth.js, kept separately as
// `lan`). Paused while the tab is hidden.
// =============================================

import { useState, useEffect } from 'react';
import { checkAllDevices } from '../api/piApi';
import { isCloudMode, syncCloudDevices } from '../api/cloudApi';
import { cloudStatusEntry } from '../utils/deviceStatus';
import { readHealthCache, entryFromCache } from '../api/localHealth';
import { getDevices, getSettings, DEVICES_CHANGED_EVENT } from '../data/store';

const shared = {
  statusMap: {},
  isChecking: false,
  lastChecked: null,
  listeners: new Set(),
  timer: null,
  intervalMs: 0,
  inFlight: null,
};

const notify = () => shared.listeners.forEach((fn) => fn());

/** Last results this browser saved for the account's cloud displays. */
function cachedMap() {
  const cache = readHealthCache();
  const map = {};
  getDevices().forEach((d) => {
    const e = d.piDeviceId ? entryFromCache(cache[d.piDeviceId]) : null;
    // cloud displays: the heartbeat from the device list decides online; the cached direct check is `lan`
    if (d.cloud) map[d.id] = cloudStatusEntry(d, { lan: e });
    else if (e) map[d.id] = e;
  });
  return map;
}

const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

async function refresh() {
  if (shared.inFlight) return shared.inFlight;
  if (getDevices().length === 0) return undefined;
  shared.isChecking = true;
  notify();
  shared.inFlight = (async () => {
    try {
      // Cloud: one request refreshes every display's heartbeat (online status, storage, IP,
      // orientation, remote-upload readiness); then this browser checks the same Wi-Fi.
      if (isCloudMode()) await syncCloudDevices();
      const devices = getDevices();
      const results = await checkAllDevices(devices, { fresh: false });
      const checkedAt = new Date();
      const enriched = {};
      Object.entries(results).forEach(([id, result]) => {
        enriched[id] = { ...result, checkedAt };
      });
      shared.statusMap = enriched;
      shared.lastChecked = checkedAt;
    } finally {
      shared.isChecking = false;
      shared.inFlight = null;
      notify();
    }
  })();
  return shared.inFlight;
}

function start(intervalMs) {
  if (shared.timer && shared.intervalMs === intervalMs) return;
  clearInterval(shared.timer);
  shared.intervalMs = intervalMs;
  shared.timer = setInterval(() => { if (!hidden()) refresh(); }, intervalMs);
}

function stop() {
  clearInterval(shared.timer);
  shared.timer = null;
}

function onVisible() {
  if (!hidden()) refresh();
}

function onDevicesChanged() {
  // A new account or device list: show what this browser knows for it right away
  shared.statusMap = { ...cachedMap(), ...pick(shared.statusMap) };
  notify();
  if (!hidden()) refresh();
}

/** Keep only entries for devices that are still in the list. */
function pick(map) {
  const ids = new Set(getDevices().map((d) => d.id));
  return Object.fromEntries(Object.entries(map).filter(([id]) => ids.has(id)));
}

/**
 * @param {number} [overrideInterval] - Override poll interval in seconds
 * @returns {{ statusMap: Object, isChecking: boolean, lastChecked: Date|null, refresh: function }}
 */
export function usePiStatus(overrideInterval = null) {
  const [, setTick] = useState(0);

  useEffect(() => {
    const listener = () => setTick((n) => n + 1);
    const first = shared.listeners.size === 0;
    shared.listeners.add(listener);
    if (first) {
      shared.statusMap = { ...cachedMap(), ...pick(shared.statusMap) };
      document.addEventListener('visibilitychange', onVisible);
      window.addEventListener(DEVICES_CHANGED_EVENT, onDevicesChanged);
      if (!hidden()) setTimeout(refresh, 0);
    }
    start((overrideInterval ?? getSettings().pollInterval) * 1000);
    listener();
    return () => {
      shared.listeners.delete(listener);
      if (shared.listeners.size === 0) {
        stop();
        document.removeEventListener('visibilitychange', onVisible);
        window.removeEventListener(DEVICES_CHANGED_EVENT, onDevicesChanged);
      }
    };
  }, [overrideInterval]);

  return { statusMap: shared.statusMap, isChecking: shared.isChecking, lastChecked: shared.lastChecked, refresh };
}
