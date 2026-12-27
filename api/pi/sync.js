// POST /api/pi/sync — called every few seconds by cloud_agent.py on each Pi.
// Auth: `Authorization: Bearer <device secret>` (separate from customer logins).
// The first sync of a device id registers the secret (stored as SHA-256);
// every later sync must present the same one.
//
// Body (agent 1.0): { deviceId, username, hostname, localIp, port, media,
//                     agentVersion, results }
// Optional (agent protocol 2, see docs/PI-AGENT-V2-CONTRACT.md):
//                   { protocol: 2, capabilities: [...], storage: { freeBytes, totalBytes },
//                     progress: [{ transferId, receivedBytes }] }
//                   display: { orientation }        (agents with the 'orientation' capability: what they saved)
//                   storage.usedBytes               (agent 2.1-ns2+: filesystem "used", like df)
// Response: { ok, serverTime, commands, pollSeconds, registered, display: { orientation, imageDurations, mediaOrder } }
//   display.imageDurations: { "<image file>": seconds } chosen by the owner; images not listed use the
//   player's default. Agents with the 'image-durations' capability save it for the player.
//   display.mediaOrder: [file names] in the order chosen by the owner ([] = by name). Files not listed
//   play after the listed ones. Agents with the 'play-order' capability save it for the player.
//   display.orientation: 'landscape' | 'portrait', chosen by the owner per Pi. The Pi's player fits
//   every image/video into a 16:9 or 9:16 area at playback time. Older agents ignore it.
//   registered: true when this Pi belongs to a customer account. Agents with the
//   'pairing' capability use it to stop/start showing a pairing code; older
//   agents ignore it.
//
// One database transaction per sync: authenticate/register (system context),
// then everything else in the Pi's own 'device' RLS context.
//
// WebRTC remote uploads (REV5 Pis only; docs/WEBRTC-REV4-CONTRACT.md). Connection metadata only.
//   sync body  rtc: { protocol, version, state: 'ready' | 'unavailable', deliverOffers? }   (absent on REV4
//              and older: then nothing below happens and the response has no `rtc` field)
//   response   rtc: { enabled, protocol, armed, armedUntil, offers: [...], pending, iceServers }
//   POST ?action=rtc-poll   { deviceId, waitSeconds? }          → { rtc }   short long-poll while armed
//   POST ?action=rtc-answer { deviceId, sessionId, sdp | error } → { state }
//   POST ?action=rtc-report { deviceId, sessionId, state, ... }  → { state }
// Same `Authorization: Bearer <device secret>`; these actions never register a new device.
import {
  sha256, safeEqual, clientIp, networkKey, send, handleError, httpError, readJsonBody, bearerSecret, keyHash,
  DEVICE_ID_RX, cleanReport, cleanResults, canReplaceSecret, cleanImageDurations, cleanMediaOrder, MEDIA_ORDER_KEY, IDLE_POLL_SECONDS, UNCLAIMED_POLL_SECONDS, BUSY_POLL_SECONDS, ARMED_POLL_SECONDS,
} from '../_lib/cloud.js';
import { withContext, setContext, ms, rateLimit, asDevice } from '../_lib/db.js';
import {
  cleanRtcReport, recordRtcReport, claimOffersForPi, pendingOfferCount, armedState, hasRtcService, piAnswer, piReport, p2pEnabled, rtcSchemaReady,
  p2pDeviceAllowed, iceServers, POLL_MAX_WAIT_S, SUPPORTED_PROTOCOLS,
} from '../_lib/rtc.js';

// New Pis one public network may register per hour (an installer setting up a whole site stays well below)
const NEW_DEVICES_PER_NETWORK = Math.max(1, Number(process.env.NSIGNAGE_NEW_DEVICES_PER_HOUR) || 30);
import {
  applyCommandResults, pendingCommandsForPi,
} from '../_lib/transfers.js';

/**
 * The `rtc` block for a REV5 Pi (device context). Offers are claimed (handed out once), unless
 * deliver is false: then only `pending` (how many wait) and the service fetches them with rtc-poll.
 */
async function rtcBlock(t, deviceId, { deliver = true } = {}) {
  if (!p2pEnabled() || !p2pDeviceAllowed(deviceId)) return { enabled: false };
  const { armed, armedUntil } = await armedState(t, deviceId);
  const offers = deliver ? await claimOffersForPi(t, deviceId) : [];
  const pending = deliver ? 0 : await pendingOfferCount(t, deviceId);
  return { enabled: true, protocol: SUPPORTED_PROTOCOLS[0], armed, armedUntil, offers, pending, iceServers: iceServers() };
}

/** Authenticate an EXISTING Pi by its secret and run fn(t) as that Pi (one transaction). Never registers. */
async function asKnownDevice(req, deviceId, bucket, limit, fn) {
  const secretHash = sha256(bearerSecret(req));
  return withContext('none', {}, async (t) => {
    await setContext(t, 'system');
    const [d] = await t`select secret_hash from nsignage.devices where id = ${deviceId}`;
    if (!d?.secret_hash || !safeEqual(d.secret_hash, secretHash)) throw httpError(401, 'Device authentication failed', 'bad-device-secret');
    await rateLimit(bucket, keyHash(deviceId), limit, 3600, t);
    await setContext(t, 'device', { device: deviceId });
    return fn(t);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rtcAction(req, res, action) {
  const body = readJsonBody(req);
  const deviceId = String(body.deviceId || '');
  if (!DEVICE_ID_RX.test(deviceId)) throw httpError(400, 'Invalid device id');
  if (action === 'rtc-answer') {
    const r = await asKnownDevice(req, deviceId, 'rtc-answer', 240, (t) => piAnswer(t, deviceId, body));
    return send(res, 200, { ok: true, ...r });
  }
  if (action === 'rtc-report') {
    const r = await asKnownDevice(req, deviceId, 'rtc-pi-report', 600, (t) => piReport(t, deviceId, body));
    return send(res, 200, { ok: true, ...r });
  }
  // rtc-poll: return at once when an offer is waiting, the Pi is not armed, or the feature is off;
  // otherwise hold up to waitSeconds (≤ NSIGNAGE_RTC_POLL_WAIT_SECONDS), checking every second.
  const waitS = Math.min(POLL_MAX_WAIT_S(), Math.max(0, Number(body.waitSeconds) || 0));
  const until = Date.now() + waitS * 1000;
  let rtc = await asKnownDevice(req, deviceId, 'rtc-poll', 1200, async (t) => {
    if (!(await hasRtcService(t, deviceId))) throw httpError(409, 'Report the WebRTC service in /api/pi/sync first.', 'rtc-not-reported');
    return rtcBlock(t, deviceId);
  });
  while (rtc.enabled && rtc.armed && !rtc.offers.length && Date.now() + 1000 <= until) {
    await sleep(1000);
    rtc = await asDevice(deviceId, (t) => rtcBlock(t, deviceId));
  }
  return send(res, 200, { ok: true, serverTime: Date.now(), rtc });
}

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
    const action = String(req.query?.action || '');
    if (action) {
      if (!['rtc-poll', 'rtc-answer', 'rtc-report'].includes(action)) throw httpError(404, 'Unknown action');
      return await rtcAction(req, res, action);
    }
    const body = readJsonBody(req);
    const deviceId = String(body.deviceId || '');
    if (!DEVICE_ID_RX.test(deviceId)) throw httpError(400, 'Invalid device id');
    const secretHash = sha256(bearerSecret(req));
    const report = cleanReport(body);
    const rtcReport = cleanRtcReport(body.rtc);
    let rtc = null;
    const results = cleanResults(body.results);
    const net = networkKey(clientIp(req));
    const mediaJson = JSON.stringify(report.media);
    const mediaHash = sha256(mediaJson);

    let registered = false;
    let orientation = 'landscape';
    let imageDurations = {};
    let mediaOrder = [];
    const commands = await withContext('none', {}, async (t) => {
      // ---- authenticate or register (system context) ----
      await setContext(t, 'system');
      const [existing] = await t`
        select d.id, d.secret_hash, d.owner_id, d.last_seen_at, host(d.local_ip) as local_ip, d.display_orientation, d.image_durations,
               exists (select 1 from nsignage.legacy_browser_devices l where l.device_id = d.id) as legacy_claimed,
               exists (select 1 from nsignage.device_events e where e.device_id = d.id and e.event_type = 'ip-changed'
                       and e.created_at > now() - interval '5 minutes') as ip_change_noted
        from nsignage.devices d where d.id = ${deviceId} for update`;
      if (!existing) {
        // Registration needs no prior credential, so cap how many NEW device ids one public network
        // can create (stops anyone filling the devices table). Counted inside this transaction:
        // only registrations that succeed use up the allowance. Known Pis are never limited here.
        await rateLimit('pi-register', keyHash(net || clientIp(req)), NEW_DEVICES_PER_NETWORK, 3600, t);
        await t`insert into nsignage.devices (id, secret_hash, pi_username) values (${deviceId}, ${secretHash}, ${report.username})`;
        console.log('[N-SIGNAGE CLOUD] new device registered', deviceId);
      } else if (!existing.secret_hash) {
        await t`update nsignage.devices set secret_hash = ${secretHash} where id = ${deviceId}`;
      } else if (!safeEqual(existing.secret_hash, secretHash)) {
        // A re-flashed SD card creates a new secret. Accept it only for a Pi that
        // no account (or legacy browser) has claimed and that has been silent for
        // a while; otherwise its owner must remove it first (that clears the secret).
        const owned = Boolean(existing.owner_id) || existing.legacy_claimed;
        if (!canReplaceSecret({ secretHash: existing.secret_hash, lastSeen: ms(existing.last_seen_at) }, owned)) {
          console.warn('[N-SIGNAGE CLOUD] sync rejected: secret mismatch', deviceId);
          throw httpError(401, 'Device secret does not match. Remove this Pi on the website (Devices → delete), then it can re-register.', 'bad-device-secret');
        }
        console.warn('[N-SIGNAGE CLOUD] device secret replaced for an unclaimed Pi', deviceId);
        await t`insert into nsignage.device_events (device_id, event_type) values (${deviceId}, 'secret-replaced')`;
        await t`update nsignage.devices set secret_hash = ${secretHash} where id = ${deviceId}`;
      }

      registered = Boolean(existing?.owner_id);
      if (existing?.display_orientation === 'portrait') orientation = 'portrait';
      if (existing?.owner_id) {
        imageDurations = cleanImageDurations(existing.image_durations);
        mediaOrder = cleanMediaOrder(existing.image_durations?.[MEDIA_ORDER_KEY]);
      }
      // ---- everything else as this Pi only ----
      await setContext(t, 'device', { device: deviceId });
      await t`
        update nsignage.devices set
          pi_username = ${report.username}, hostname = ${report.hostname}, local_ip = ${report.localIp},
          api_port = ${report.port}, agent_version = ${report.agentVersion}, agent_protocol = ${report.protocol},
          capabilities = ${report.capabilities}::text[], current_media = ${report.currentMedia},
          storage_free_bytes = ${report.storage?.freeBytes ?? null}, storage_total_bytes = ${report.storage?.totalBytes ?? null},
          storage_used_bytes = ${report.storage?.usedBytes ?? null}, reported_orientation = ${report.reportedOrientation},
          media = case when media_hash is distinct from ${mediaHash} then ${t.json(report.media)} else media end,
          media_hash = ${mediaHash},
          last_seen_at = now()
        where id = ${deviceId}`;
      // Connection history (only on changes, not on every heartbeat; an address that keeps changing is noted every 5 min)
      if (existing && !existing.ip_change_noted && report.localIp && existing.local_ip && existing.local_ip !== report.localIp) {
        await t`insert into nsignage.device_events (device_id, event_type, ip_address, details)
                values (${deviceId}, 'ip-changed', ${report.localIp}::inet, ${t.json({ previous: existing.local_ip })})`;
      }
      if (!existing || Date.now() - ms(existing.last_seen_at) > 5 * 60_000) {
        await t`insert into nsignage.device_events (device_id, event_type, ip_address, details)
                values (${deviceId}, 'online', ${report.localIp}::inet, ${t.json({ agentVersion: report.agentVersion })})`;
      }
      if (net) {
        // Find Pi index; refreshed at most every 30 s per network
        await t`
          insert into nsignage.device_network_sightings (device_id, net_key) values (${deviceId}, ${net})
          on conflict (device_id, net_key) do update set seen_at = now()
          where nsignage.device_network_sightings.seen_at < now() - interval '30 seconds'`;
      }
      // Media is sent directly to the Pi's upload receiver (api/pi/receiver.js); sync only carries delete commands
      await applyCommandResults(t, deviceId, results);
      // WebRTC (REV5 Pis only): capability report + offers. REV4 Pis send no `rtc`: no extra query.
      // With the feature flag off the new tables are never touched (the migration may not be applied yet).
      if (rtcReport && p2pEnabled() && await rtcSchemaReady(t)) {
        await recordRtcReport(t, deviceId, rtcReport);
        rtc = registered ? await rtcBlock(t, deviceId, { deliver: rtcReport.deliverOffers }) : { enabled: false };
      } else if (rtcReport) {
        rtc = { enabled: false };
      }
      return pendingCommandsForPi(t, deviceId);
    });

    send(res, 200, {
      ok: true,
      serverTime: Date.now(),
      commands,
      pollSeconds: commands.length ? BUSY_POLL_SECONDS : rtc?.armed ? ARMED_POLL_SECONDS : registered ? IDLE_POLL_SECONDS : UNCLAIMED_POLL_SECONDS,
      registered,
      display: { orientation, imageDurations, mediaOrder },
      ...(rtc && { rtc }),
    });
  } catch (err) {
    handleError(res, err);
  }
}
