// =============================================
// N Signage — remote upload over WebRTC: app wiring
//
// Connects the transport-independent uploader (./p2pUploader.js) to the website: STUN settings
// and per-display readiness from the device list (cloudApi), signaling (webrtcApi), and the
// shared checksum cache (one file sent to several displays is hashed once).
// See ./p2pUploader.js for the flow and docs/WEBRTC-REV4-CONTRACT.md for the protocol.
// =============================================
import { getP2PConfig } from './cloudApi';
import { LOGGED_OUT_EVENT } from './authApi';
import { fileChecksum, checkUploadReadiness } from './transferApi';
import { findLanRoute } from './lanUpload';
import { bridgeEligible } from './lanBridge';
import { createRtcSession, getRtcSession, reportRtcSession, cancelRtcSession } from './webrtcApi';
import {
  createP2PUploader, p2pAvailableWith, p2pUnavailableReasonWith, P2P_TEXT, UNSUPPORTED_TEXT, chooseUploadRoute, remoteMethod,
} from './p2pUploader';

export { P2P_TEXT, UNSUPPORTED_TEXT, chooseUploadRoute, remoteMethod };

/** Can this display receive remote uploads right now (website flag on + display's WebRTC service ready)? */
export const p2pAvailable = (device) => p2pAvailableWith({ getP2PConfig }, device);

/** Why not (a P2P_TEXT key), or null when available. */
export const p2pUnavailableReason = (device) => (p2pAvailable(device) ? null : p2pUnavailableReasonWith({ getP2PConfig }, device));

const uploader = createP2PUploader({ createRtcSession, getRtcSession, reportRtcSession, cancelRtcSession, getP2PConfig, fileChecksum });

/** Send one file to one display over WebRTC (same result shape as transferApi.sendFileDirect). */
export const sendFileP2P = (device, file, opts) => uploader.sendFileP2P(device, file, opts);

/** The display's small JPEG preview of `name` over the remote connection (Media page, any network). */
export const getThumbP2P = (device, name, opts) => uploader.getThumbP2P(device, name, opts);

/** The full media file over the remote connection (preview window from another network). */
export const getMediaP2P = (device, name, opts) => uploader.getMediaP2P(device, name, opts);

/** Freeze over the remote connection: { set, file } → { ok, file } | { ok:false, error }. */
export const freezeP2P = (device, request, opts) => uploader.freezeP2P(device, request, opts);

/** Delete files over the remote connection → { ok, deleted, failed } (see p2pUploader.deleteP2P). */
export const deleteP2P = (device, names, opts) => uploader.deleteP2P(device, names, opts);

/** What this display can do over a remote connection: { thumbs, media } (opens one if needed). */
export const remoteFeaturesP2P = (device, opts) => uploader.remoteFeatures(device, opts);

/** Does this display send previews over a remote connection (opens one if needed)? */
export const thumbsSupportedP2P = (device, opts) => uploader.thumbsSupported(device, opts);

/** Close every remote connection (end of a deployment, page left). */
export const closeAllP2P = () => uploader.closeAll();
try { window.addEventListener(LOGGED_OUT_EVENT, closeAllP2P); } catch { /* non-browser */ }

/**
 * How files can reach this cloud display from this browser right now (Upload page, Devices → Test):
 * same Wi-Fi first, then WebRTC from any network. See chooseUploadRoute.
 */
export async function checkUploadRoute(device) {
  const p2pEnabled = getP2PConfig().enabled;
  const lan = Boolean(await findLanRoute(device).catch(() => null));
  // the old tunnel receiver only while remote uploads are off (its "not installed" text is obsolete for REV5)
  const legacy = lan || p2pEnabled ? null : await checkUploadReadiness(device.piDeviceId).catch(() => null);
  return chooseUploadRoute({
    lan, bridge: bridgeEligible(device), p2pEnabled,
    p2pReady: p2pAvailable(device), p2pReason: p2pUnavailableReason(device), legacy,
  });
}
