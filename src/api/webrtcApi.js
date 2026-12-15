// =============================================
// N Signage — WebRTC signaling client (browser ↔ website)
//
// Connection METADATA only (SDP offer/answer, state). No media ever goes through these calls:
// files travel browser → display over the encrypted DataChannel (src/api/p2pUpload.js).
// Server side: api/transfer.js (rtc-* actions) and api/_lib/rtc.js.
// =============================================
import axios from 'axios';
import { notifyIfLoggedOut } from './cloudApi';

const url = (action) => `/api/transfer?action=${action}`;

/** Error carrying the server's machine reason (e.g. 'p2p-unsupported', 'too-many-sessions'). */
export class SignalingError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'SignalingError';
    this.reason = reason;
  }
}

function toError(error, fallback) {
  notifyIfLoggedOut(error);
  if (axios.isCancel(error) || error?.name === 'CanceledError' || error?.name === 'AbortError') {
    return new SignalingError('Cancelled.', 'cancelled');
  }
  const data = error?.response?.data;
  if (data?.reason || data?.error) return new SignalingError(data.error || fallback, data.reason || 'signaling-failed');
  if (error?.code === 'ECONNABORTED') return new SignalingError('The website did not answer in time. Check your internet connection.', 'signaling-timeout');
  return new SignalingError(fallback, error?.response ? 'signaling-failed' : 'network');
}

/**
 * Tell the website the owner is on the Upload page, so these displays' WebRTC services get ready to
 * answer quickly. Best effort: failures are ignored (uploads still work, only slower to connect).
 */
export async function armRemoteUpload(deviceIds) {
  if (!deviceIds.length) return [];
  try {
    const res = await axios.post(url('rtc-arm'), { deviceIds }, { timeout: 15000 });
    return res.data.armed || [];
  } catch {
    return [];
  }
}

/** → { session, iceServers } */
export async function createRtcSession(deviceId, sdp, { signal } = {}) {
  try {
    const res = await axios.post(url('rtc-offer'), { deviceId, sdp }, { timeout: 20000, signal });
    return res.data;
  } catch (error) {
    throw toError(error, 'Could not start a direct connection to the display.');
  }
}

/** Session state; with wait > 0 the website holds the request until the display answered (≤ a few s). */
export async function getRtcSession(id, { wait = 0, signal } = {}) {
  try {
    const res = await axios.get(`${url('rtc-session')}&id=${encodeURIComponent(id)}&wait=${wait}`, { timeout: 20000 + wait * 1000, signal });
    return res.data.session;
  } catch (error) {
    throw toError(error, 'Could not check the connection to the display.');
  }
}

/** Lifecycle/telemetry report (best effort; never blocks or fails an upload). */
export async function reportRtcSession(sessionId, report) {
  try {
    await axios.post(url('rtc-report'), { sessionId, ...report }, { timeout: 10000 });
  } catch { /* telemetry only */ }
}

export async function cancelRtcSession(sessionId) {
  try {
    await axios.post(url('rtc-cancel'), { sessionId }, { timeout: 10000 });
  } catch { /* the session expires by itself */ }
}
