// =============================================
// N Signage — WebRTC signaling for remote uploads (website side)
//
// The website only relays CONNECTION METADATA between the logged-in owner's browser and their
// Raspberry Pi: one SDP offer, one SDP answer (vanilla ICE: all candidates inside the SDP),
// state, expiry. Images and videos never reach this code: they go browser → Pi over an
// encrypted WebRTC DataChannel (DTLS). STUN only; no TURN, no relay, no cloud media storage.
//
//   offered ──Pi picks it up (sync / rtc-poll)──► delivered ──Pi answers──► answered
//      │                                             │                          │
//      │                                             └─Pi error─► failed        ├─browser: connected ─► connected
//      └─ past expires_at ─► expired                                            └─browser/Pi: failed ─► failed
//   connected ──browser 'completed' / Pi 'closed'──► completed     any open state ──browser cancel──► cancelled
//
// Bindings fixed at creation (DB trigger): customer, Pi device id, operation, limits, proof,
// creation time, answer deadline (expires_at) and maximum lifetime (valid_until).
// Contract: docs/WEBRTC-REV4-CONTRACT.md.
// =============================================
import crypto from 'node:crypto';
import { httpError, isOnline, sha256, deviceFromRow } from './cloud.js';
import { setContext, ms } from './db.js';
import { MAX_FILE_BYTES, RTC_PROTOCOL, proofInput } from '../../shared/rtcFrames.js';
import { IMAGE_EXTS, VIDEO_EXTS, LINK_EXTS } from '../../shared/mediaTypes.js';

// ---- Configuration (environment) ---------------------------------------------------

const num = (v, def, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== '' && v !== undefined ? Math.min(max, Math.max(min, Math.round(n))) : def;
};

/** Feature flag. OFF unless NSIGNAGE_P2P_ENABLED is exactly true/1/on. */
export const p2pEnabled = () => ['true', '1', 'on', 'yes'].includes(String(process.env.NSIGNAGE_P2P_ENABLED || '').toLowerCase());

/**
 * Pilot allowlist: NSIGNAGE_P2P_DEVICES = comma-separated Pi device ids, or '*' / empty for every
 * device that reports a compatible WebRTC service.
 */
let schemaReady = false;
let schemaMissingAt = 0;
/**
 * Are the signaling tables there (migration 20261215000000_webrtc_signaling.sql)? With the flag on
 * but the migration missing, WebRTC stays off instead of failing: a Pi's heartbeat (sync) and the
 * customer's device list must never break because of remote-upload signaling.
 * Confirmed once per process; a missing schema is re-checked at most once a minute.
 */
export async function rtcSchemaReady(t) {
  if (schemaReady) return true;
  if (schemaMissingAt && Date.now() - schemaMissingAt < 60_000) return false;
  const [r] = await t`select to_regclass('nsignage.device_rtc') is not null and to_regclass('nsignage.rtc_sessions') is not null as ok`;
  if (r?.ok) {
    schemaReady = true;
    return true;
  }
  schemaMissingAt = Date.now();
  console.warn('[N-SIGNAGE RTC] NSIGNAGE_P2P_ENABLED is on, but the WebRTC signaling migration is not applied: remote uploads stay off');
  return false;
}

export function p2pDeviceAllowed(deviceId) {
  const list = String(process.env.NSIGNAGE_P2P_DEVICES || '').trim();
  if (!list || list === '*') return true;
  return list.split(',').map((s) => s.trim().toLowerCase()).includes(String(deviceId).toLowerCase());
}

const DEFAULT_STUN = ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'];
const STUN_RX = /^stuns?:[a-z0-9.-]{1,253}(:\d{1,5})?$/i;

/** STUN servers only (NSIGNAGE_P2P_STUN_URLS, comma-separated). A turn: URL is dropped, never used. */
export function iceServers() {
  const raw = String(process.env.NSIGNAGE_P2P_STUN_URLS || '').trim();
  const urls = (raw ? raw.split(',') : DEFAULT_STUN).map((s) => s.trim()).filter((u) => STUN_RX.test(u));
  return (urls.length ? urls : DEFAULT_STUN).slice(0, 4).map((u) => ({ urls: u }));
}

export const SUPPORTED_PROTOCOLS = [RTC_PROTOCOL];
export const OFFER_TTL_S = () => num(process.env.NSIGNAGE_P2P_OFFER_TTL_SECONDS, 90, 20, 300);
export const SESSION_MAX_S = () => num(process.env.NSIGNAGE_P2P_SESSION_MAX_SECONDS, 1800, 120, 7200);
export const ARM_S = 300;
export const MAX_OPEN_PER_DEVICE = () => num(process.env.NSIGNAGE_P2P_MAX_SESSIONS_PER_DEVICE, 2, 1, 10);
export const MAX_OPEN_PER_USER = 10;
export const MAX_FILES_PER_SESSION = 100;
export const POLL_MAX_WAIT_S = () => num(process.env.NSIGNAGE_RTC_POLL_WAIT_SECONDS, 8, 0, 25);
export const ANSWER_CONNECT_S = 120;              // an answered session counts as open this long without a 'connected' report
const REPORT_FRESH_MS = 3 * 60_000;               // the Pi's rtc report must be this recent to count as ready

export const RTC_SESSION_STATES = ['offered', 'delivered', 'answered', 'connected', 'completed', 'failed', 'cancelled', 'expired'];
const OPEN_STATES = ['offered', 'delivered', 'answered', 'connected'];
const FINAL_STATES = ['completed', 'failed', 'cancelled', 'expired'];
const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON_RX = /^[a-z0-9][a-z0-9-]{0,39}$/;
const CANDIDATE_TYPES = ['host', 'srflx', 'prflx', 'relay', 'unknown'];

export const cleanSessionId = (v) => {
  const s = String(v || '');
  if (!UUID_RX.test(s)) throw httpError(400, 'Invalid session id', 'bad-session');
  return s.toLowerCase();
};
const cleanReason = (v, def = 'unknown') => (typeof v === 'string' && REASON_RX.test(v) ? v : def);

// ---- SDP validation ------------------------------------------------------------------

export const MAX_SDP_BYTES = 16384;
const MAX_CANDIDATES = 64;
const FINGERPRINT_RX = /^a=fingerprint:sha-256 (?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/i;
const CANDIDATE_RX = /^a=candidate:[A-Za-z0-9+/]{1,32} \d{1,3} (udp|tcp) \d{1,10} [A-Za-z0-9.:_-]{1,253} \d{1,5} typ (host|srflx|prflx|relay)( .*)?$/i;

/**
 * Strict check of an SDP for ONE reliable data channel and nothing else.
 * kind 'offer' (browser) | 'answer' (Pi). Returns the SDP unchanged, or throws 400 'bad-sdp'.
 */
export function validateSdp(sdp, kind) {
  const bad = (why) => httpError(400, `Invalid connection description (${why}).`, 'bad-sdp');
  if (typeof sdp !== 'string' || sdp.length < 40) throw bad('missing');
  if (Buffer.byteLength(sdp) > MAX_SDP_BYTES) throw bad('too large');
  if (!/^[\x20-\x7e\r\n]+$/.test(sdp)) throw bad('not plain text');
  const lines = sdp.split(/\r?\n/).filter((l) => l.length);
  if (lines[0] !== 'v=0') throw bad('not an SDP');
  const media = lines.filter((l) => l.startsWith('m='));
  if (media.length !== 1 || !/^m=application \d{1,5} UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[0])) {
    throw bad('only one data channel is allowed: no audio or video');
  }
  const fps = lines.filter((l) => /^a=fingerprint:/i.test(l));
  if (!fps.length || fps.length > 3 || !fps.some((l) => FINGERPRINT_RX.test(l))) throw bad('DTLS fingerprint');
  if (!lines.some((l) => /^a=ice-ufrag:[\x21-\x7e]{4,256}$/.test(l))) throw bad('ice-ufrag');
  if (!lines.some((l) => /^a=ice-pwd:[\x21-\x7e]{22,256}$/.test(l))) throw bad('ice-pwd');
  if (!lines.some((l) => /^a=sctp-port:\d{1,5}$/.test(l))) throw bad('sctp-port');
  const setups = lines.filter((l) => l.startsWith('a=setup:')).map((l) => l.slice(8));
  const okSetup = kind === 'offer' ? ['actpass'] : ['active', 'passive'];
  if (setups.length !== 1 || !okSetup.includes(setups[0])) throw bad('DTLS role');
  const cands = lines.filter((l) => l.startsWith('a=candidate:'));
  if (cands.length > MAX_CANDIDATES) throw bad('too many candidates');
  let udp = 0;
  for (const c of cands) {
    const m = CANDIDATE_RX.exec(c);
    if (!m) throw bad('candidate');
    if (m[2].toLowerCase() === 'relay') throw bad('relay (TURN) candidates are not allowed');
    if (m[1].toLowerCase() === 'udp') udp += 1;
  }
  if (!udp) throw bad('no network candidates: connection discovery (STUN) failed');
  return sdp;
}

// ---- Capability (what the REV5 Pi service reports through /api/pi/sync) ---------------

/**
 * body.rtc of a Pi sync: { protocol, version, state, deliverOffers? } or null (no WebRTC service: REV4 and older).
 * deliverOffers: false → the sync response only says armed / how many offers wait (`pending`), and the
 * WebRTC service collects them itself with rtc-poll (no hand-over between the cloud agent and the service).
 */
export function cleanRtcReport(rtc) {
  if (!rtc || typeof rtc !== 'object' || Array.isArray(rtc)) return null;
  // Integer 1 (contract §3.1); the protocol's name "ns-upload/1" is accepted as the same value
  const named = typeof rtc.protocol === 'string' ? /^ns-upload\/([1-9]\d?)$/.exec(rtc.protocol.trim()) : null;
  const n = named ? Number(named[1]) : rtc.protocol;
  const protocol = Number.isInteger(n) && n >= 1 && n < 100 ? n : null;
  if (!protocol) return null;
  return {
    protocol,
    version: typeof rtc.version === 'string' && /^[A-Za-z0-9._+-]{1,20}$/.test(rtc.version) ? rtc.version : null,
    state: rtc.state === 'ready' ? 'ready' : 'unavailable',
    deliverOffers: rtc.deliverOffers !== false,
  };
}

/** Store the report (device context); written at most every 30 s unless something changed. */
export async function recordRtcReport(t, deviceId, rep) {
  await t`
    insert into nsignage.device_rtc (device_id, protocol, service_version, state, reported_at)
    values (${deviceId}, ${rep.protocol}, ${rep.version}, ${rep.state}, now())
    on conflict (device_id) do update
      set protocol = excluded.protocol, service_version = excluded.service_version, state = excluded.state, reported_at = now()
      where nsignage.device_rtc.reported_at < now() - interval '30 seconds'
         or nsignage.device_rtc.protocol is distinct from excluded.protocol
         or nsignage.device_rtc.state is distinct from excluded.state
         or nsignage.device_rtc.service_version is distinct from excluded.service_version`;
}

export function rtcFromRow(r) {
  if (!r) return null;
  return { protocol: r.protocol, version: r.service_version || null, state: r.state, reportedAt: ms(r.reported_at), armedUntil: ms(r.armed_until) };
}

/**
 * Can the website start a remote (WebRTC) upload to this Pi right now?
 * Never true just because the Pi is online: its WebRTC service must have reported a supported
 * protocol in the last few minutes, and the feature flag / pilot list must allow it.
 *   → { ready: true, protocol } | { ready: false, reason }
 */
export function p2pStatus(device, rtc, now = Date.now()) {
  if (!p2pEnabled()) return { ready: false, reason: 'p2p-disabled' };
  if (!device || device.registration === 'saved') return { ready: false, reason: 'device-not-verified' };
  if (!isOnline(device, now)) return { ready: false, reason: 'display-offline' };
  if (!p2pDeviceAllowed(device.deviceId)) return { ready: false, reason: 'p2p-unsupported' };
  if (!rtc || !SUPPORTED_PROTOCOLS.includes(rtc.protocol) || rtc.state !== 'ready' || !rtc.reportedAt
      || now - rtc.reportedAt > REPORT_FRESH_MS) {
    return { ready: false, reason: 'p2p-unsupported' };
  }
  return { ready: true, protocol: rtc.protocol };
}

/** device_rtc rows for these Pis (customer context: RLS shows only the caller's own Pis). */
export async function rtcRowsFor(t, deviceIds) {
  if (!deviceIds.length) return new Map();
  const rows = await t`select * from nsignage.device_rtc where device_id = any(${deviceIds}::text[])`;
  return new Map(rows.map((r) => [r.device_id, rtcFromRow(r)]));
}

// ---- Sessions ---------------------------------------------------------------------------

function effectiveState(r, now = Date.now()) {
  if (['offered', 'delivered'].includes(r.state) && ms(r.expires_at) <= now) return 'expired';
  if (['answered', 'connected'].includes(r.state) && ms(r.valid_until) <= now) return 'expired';
  return r.state;
}

const limitsOf = (r) => ({
  maxFileBytes: Number(r.max_file_bytes), maxFiles: r.max_files, extensions: [...IMAGE_EXTS, ...VIDEO_EXTS, ...LINK_EXTS],
});

/** What the owner's browser sees. The answer SDP only while it is usable. */
export function sessionView(r, now = Date.now()) {
  const state = effectiveState(r, now);
  return {
    id: r.id,
    deviceId: r.device_id,
    operation: r.operation,
    protocol: r.protocol,
    state,
    proofHash: r.proof_hash,
    answerSdp: ['answered', 'connected'].includes(state) ? r.answer_sdp : null,
    failureReason: r.failure_reason || null,
    limits: limitsOf(r),
    createdAt: ms(r.created_at),
    expiresAt: ms(r.expires_at),
    validUntil: ms(r.valid_until),
  };
}

/** What the Pi receives for an offer addressed to it. */
export function offerForPi(r) {
  return {
    sessionId: r.id,
    operation: r.operation,
    protocol: r.protocol,
    offerSdp: r.offer_sdp,
    proofNonce: r.proof_nonce,
    expiresAt: ms(r.expires_at),
    validUntil: ms(r.valid_until),
    limits: limitsOf(r),
    iceServers: iceServers(),
  };
}

/** Open sessions this customer has for this Pi (customer context). */
async function openCounts(t, user, deviceId) {
  const [r] = await t`
    select count(*) filter (where device_id = ${deviceId})::int as device, count(*)::int as total
    from nsignage.rtc_sessions
    where user_id = ${user.id} and state = any(${OPEN_STATES}::text[])
      and ((state in ('offered', 'delivered') and expires_at > now())
        or (state = 'answered' and answered_at > now() - make_interval(secs => ${ANSWER_CONNECT_S}) and valid_until > now())
        or (state = 'connected' and valid_until > now()))`;
  return r;
}

/**
 * Create a session (customer context, after requireOwnedDevice). The caller has checked readiness.
 * @returns the session view for the browser
 */
export async function createSession(t, user, device, sdp) {
  const offer = validateSdp(sdp, 'offer');
  const open = await openCounts(t, user, device.deviceId);
  if (open.device >= MAX_OPEN_PER_DEVICE()) {
    throw httpError(429, 'An upload connection to this display is already being set up. Wait a moment and try again.', 'too-many-sessions');
  }
  if (open.total >= MAX_OPEN_PER_USER) {
    throw httpError(429, 'Too many remote upload connections are open. Finish or cancel some uploads first.', 'too-many-sessions');
  }
  const id = crypto.randomUUID();
  const nonce = crypto.randomBytes(32).toString('base64url');
  const proofHash = sha256(proofInput(id, nonce));
  const [r] = await t`
    insert into nsignage.rtc_sessions
      (id, user_id, device_id, operation, protocol, state, offer_sdp, proof_nonce, proof_hash, max_file_bytes, max_files,
       expires_at, valid_until)
    values (${id}, ${user.id}, ${device.deviceId}, 'upload', ${RTC_PROTOCOL}, 'offered', ${offer}, ${nonce}, ${proofHash},
            ${MAX_FILE_BYTES}, ${MAX_FILES_PER_SESSION},
            now() + make_interval(secs => ${OFFER_TTL_S()}), now() + make_interval(secs => ${SESSION_MAX_S()}))
    returning *`;
  return sessionView(r);
}

/** The caller's own session, or 404 (customer context; RLS hides everyone else's). */
export async function requireOwnSession(t, user, sessionId) {
  const id = cleanSessionId(sessionId);
  const [r] = await t`select * from nsignage.rtc_sessions where id = ${id} and user_id = ${user.id}`;
  if (!r) throw httpError(404, 'Connection session not found.', 'session-not-found');
  return r;
}

/** Clear signaling data once a session can no longer be used (never kept longer than needed). */
const finalSet = (state, reason) => ({ state, failure_reason: reason, offer_sdp: null, answer_sdp: null, proof_nonce: null });

async function finish(t, id, state, reason = null, extra = {}) {
  const set = { ...finalSet(state, reason), ended_at: new Date(), ...extra };
  const [r] = await t`update nsignage.rtc_sessions set ${t(set)} where id = ${id} returning *`;
  return r;
}

/** Browser: cancel (any open state). */
export async function cancelSession(t, user, sessionId) {
  const r = await requireOwnSession(t, user, sessionId);
  if (FINAL_STATES.includes(effectiveState(r))) return sessionView(r);
  return sessionView(await finish(t, r.id, 'cancelled', 'cancelled'));
}

/**
 * Browser report: { state: 'connected' | 'completed' | 'failed', reason?, localCandidateType?, remoteCandidateType?,
 * filesSaved?, bytesSaved? }. Telemetry and lifecycle only: upload success is decided by the Pi's
 * acknowledgement over the authenticated DataChannel, not by this report.
 */
export async function browserReport(t, user, body) {
  const r = await requireOwnSession(t, user, body.sessionId);
  const st = effectiveState(r);
  const want = String(body.state || '');
  if (!['connected', 'completed', 'failed'].includes(want)) throw httpError(400, 'Invalid report state', 'bad-report');
  if (FINAL_STATES.includes(st)) return sessionView(r);
  const types = {
    local_candidate_type: CANDIDATE_TYPES.includes(body.localCandidateType) ? body.localCandidateType : null,
    remote_candidate_type: CANDIDATE_TYPES.includes(body.remoteCandidateType) ? body.remoteCandidateType : null,
  };
  const counts = {
    files_saved: Number.isSafeInteger(body.filesSaved) && body.filesSaved >= 0 ? body.filesSaved : null,
    bytes_saved: Number.isSafeInteger(body.bytesSaved) && body.bytesSaved >= 0 ? body.bytesSaved : null,
  };
  if (want === 'connected') {
    if (st !== 'answered') throw httpError(409, 'This session cannot be marked connected now.', 'bad-state');
    // the answer has been used: it is not needed any more
    const [u] = await t`update nsignage.rtc_sessions set state = 'connected', connected_at = now(), answer_sdp = null,
                        local_candidate_type = ${types.local_candidate_type}, remote_candidate_type = ${types.remote_candidate_type}
                        where id = ${r.id} returning *`;
    return sessionView(u);
  }
  if (want === 'completed') {
    if (st !== 'connected') throw httpError(409, 'Only a connected session can be completed.', 'bad-state');
    return sessionView(await finish(t, r.id, 'completed', null, counts));
  }
  return sessionView(await finish(t, r.id, 'failed', cleanReason(body.reason, 'browser-failed'), { ...counts,
    ...(types.local_candidate_type && { local_candidate_type: types.local_candidate_type }),
    ...(types.remote_candidate_type && { remote_candidate_type: types.remote_candidate_type }) }));
}

/** Arm the WebRTC service of these Pis (owner on the Upload page). Ownership + readiness checked here. */
export async function armDevices(t, user, deviceIds) {
  const ids = [...new Set((Array.isArray(deviceIds) ? deviceIds : []).map(String))].filter((d) => /^[a-f0-9]{16}$/.test(d)).slice(0, 200);
  if (!ids.length) return [];
  const owned = await t`select * from nsignage.devices where owner_id = ${user.id} and id = any(${ids}::text[])`;
  const rtc = await rtcRowsFor(t, owned.map((d) => d.id));
  const ready = owned.map(deviceFromRow).filter((d) => p2pStatus(d, rtc.get(d.deviceId)).ready).map((d) => d.deviceId);
  if (!ready.length) return [];
  await setContext(t, 'system');
  try {
    await t`update nsignage.device_rtc set armed_until = now() + make_interval(secs => ${ARM_S})
            where device_id = any(${ready}::text[])
              and (armed_until is null or armed_until < now() + make_interval(secs => ${ARM_S - 60}))`;
  } finally {
    await setContext(t, 'user', { user: user.id });
  }
  return ready;
}

// ---- Pi side (device context) ------------------------------------------------------------

/**
 * Offers addressed to this Pi, from its CURRENT owner, not expired: claimed atomically
 * (offered → delivered). Only this authenticated Pi can ever receive them. An offer delivered but
 * not answered within 20 s is handed out again (the response carrying it may have been lost); the
 * Pi de-duplicates by sessionId and the website accepts exactly one answer per session.
 */
export async function claimOffersForPi(t, deviceId) {
  const rows = await t`
    update nsignage.rtc_sessions s set state = 'delivered', delivered_at = now()
    where s.id in (
      select r.id from nsignage.rtc_sessions r join nsignage.devices d on d.id = r.device_id
      where r.device_id = ${deviceId} and r.expires_at > now() and r.user_id = d.owner_id
        and (r.state = 'offered' or (r.state = 'delivered' and r.delivered_at < now() - interval '20 seconds'))
      order by r.created_at limit 4
      for update of r skip locked)
    returning s.*`;
  return rows.map(offerForPi);
}

/** Offers waiting for this Pi (not handed out), without claiming them. (device context) */
export async function pendingOfferCount(t, deviceId) {
  const [r] = await t`
    select count(*)::int as n from nsignage.rtc_sessions r join nsignage.devices d on d.id = r.device_id
    where r.device_id = ${deviceId} and r.expires_at > now() and r.user_id = d.owner_id
      and (r.state = 'offered' or (r.state = 'delivered' and r.delivered_at < now() - interval '20 seconds'))`;
  return r.n;
}

/** Is this Pi armed right now? (device context) */
export async function armedState(t, deviceId) {
  const [r] = await t`select armed_until from nsignage.device_rtc where device_id = ${deviceId} and armed_until > now()`;
  return r ? { armed: true, armedUntil: ms(r.armed_until) } : { armed: false, armedUntil: null };
}

/** Does this Pi have a capability row at all (i.e. is it a REV5 Pi)? (device context) */
export async function hasRtcService(t, deviceId) {
  const [r] = await t`select 1 from nsignage.device_rtc where device_id = ${deviceId}`;
  return Boolean(r);
}

async function requirePiSession(t, deviceId, sessionId) {
  const id = cleanSessionId(sessionId);
  const [r] = await t`
    select r.*, (r.user_id = d.owner_id) as owner_ok
    from nsignage.rtc_sessions r join nsignage.devices d on d.id = r.device_id
    where r.id = ${id} and r.device_id = ${deviceId} for update of r`;
  if (!r) throw httpError(404, 'Session not found', 'session-not-found');
  return r;
}

/** Pi answers an offer it received: { sessionId, sdp } or { sessionId, error: { reason } }. */
export async function piAnswer(t, deviceId, body) {
  const r = await requirePiSession(t, deviceId, body.sessionId);
  const st = effectiveState(r);
  if (st !== 'delivered' || !r.owner_ok) {
    throw httpError(409, st === 'expired' ? 'The session expired before it was answered.' : 'This session cannot be answered.', st === 'expired' ? 'session-expired' : 'bad-state');
  }
  if (body.error) {
    const reason = cleanReason(body.error?.reason, 'pi-refused');
    await finish(t, r.id, 'failed', reason);
    return { state: 'failed' };
  }
  const answer = validateSdp(body.sdp, 'answer');
  await t`update nsignage.rtc_sessions set state = 'answered', answer_sdp = ${answer}, answered_at = now() where id = ${r.id}`;
  return { state: 'answered' };
}

/** Pi lifecycle report: { sessionId, state: 'connected' | 'closed' | 'failed', reason?, filesSaved?, bytesSaved? }. */
export async function piReport(t, deviceId, body) {
  const r = await requirePiSession(t, deviceId, body.sessionId);
  const st = effectiveState(r);
  const want = String(body.state || '');
  if (!['connected', 'closed', 'failed'].includes(want)) throw httpError(400, 'Invalid report state', 'bad-report');
  if (FINAL_STATES.includes(st)) return { state: st };
  const counts = {
    files_saved: Number.isSafeInteger(body.filesSaved) && body.filesSaved >= 0 ? body.filesSaved : null,
    bytes_saved: Number.isSafeInteger(body.bytesSaved) && body.bytesSaved >= 0 ? body.bytesSaved : null,
  };
  if (want === 'connected') {
    if (st === 'answered') {
      await t`update nsignage.rtc_sessions set state = 'connected', connected_at = now(), answer_sdp = null where id = ${r.id}`;
      return { state: 'connected' };
    }
    return { state: st };
  }
  if (want === 'closed') {
    const done = await finish(t, r.id, st === 'connected' ? 'completed' : 'failed', st === 'connected' ? null : cleanReason(body.reason, 'closed-before-connect'), counts);
    return { state: done.state };
  }
  const done = await finish(t, r.id, 'failed', cleanReason(body.reason, 'pi-failed'), counts);
  return { state: done.state };
}

// ---- Cleanup (system context, cron) -------------------------------------------------------

export async function expireRtcSessions(t) {
  const expired = await t`
    update nsignage.rtc_sessions set state = 'expired', failure_reason = coalesce(failure_reason, 'expired'),
           offer_sdp = null, answer_sdp = null, proof_nonce = null, ended_at = now()
    where (state in ('offered', 'delivered') and expires_at < now())
       or (state in ('answered', 'connected') and valid_until < now())
    returning 1`;
  const purged = await t`delete from nsignage.rtc_sessions where created_at < now() - interval '7 days' returning 1`;
  const disarmed = await t`update nsignage.device_rtc set armed_until = null where armed_until < now() returning 1`;
  return { expired: expired.length, purged: purged.length, disarmed: disarmed.length };
}
