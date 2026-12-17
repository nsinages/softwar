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
// Response: { ok, serverTime, commands, pollSeconds, registered, display: { orientation, imageDurations } }
//   display.imageDurations: { "<image file>": seconds } chosen by the owner; images not listed use the
//   player's default. Agents with the 'image-durations' capability save it for the player.
//   display.orientation: 'landscape' | 'portrait', chosen by the owner per Pi. The Pi's player fits
//   every image/video into a 16:9 or 9:16 area at playback time. Older agents ignore it.
//   registered: true when this Pi belongs to a customer account. Agents with the
//   'pairing' capability use it to stop/start showing a pairing code; older
//   agents ignore it.
//
// One database transaction per sync: authenticate/register (system context),
// then everything else in the Pi's own 'device' RLS context.
import {
  sha256, safeEqual, clientIp, networkKey, send, handleError, httpError, readJsonBody, bearerSecret, keyHash,
  DEVICE_ID_RX, cleanReport, cleanResults, canReplaceSecret, cleanImageDurations, IDLE_POLL_SECONDS, UNCLAIMED_POLL_SECONDS, BUSY_POLL_SECONDS,
} from '../_lib/cloud.js';
import { withContext, setContext, ms, rateLimit } from '../_lib/db.js';

// New Pis one public network may register per hour (an installer setting up a whole site stays well below)
const NEW_DEVICES_PER_NETWORK = Math.max(1, Number(process.env.NSIGNAGE_NEW_DEVICES_PER_HOUR) || 30);
import {
  applyCommandResults, pendingCommandsForPi,
} from '../_lib/transfers.js';

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
    const body = readJsonBody(req);
    const deviceId = String(body.deviceId || '');
    if (!DEVICE_ID_RX.test(deviceId)) throw httpError(400, 'Invalid device id');
    const secretHash = sha256(bearerSecret(req));
    const report = cleanReport(body);
    const results = cleanResults(body.results);
    const net = networkKey(clientIp(req));
    const mediaJson = JSON.stringify(report.media);
    const mediaHash = sha256(mediaJson);

    let registered = false;
    let orientation = 'landscape';
    let imageDurations = {};
    const commands = await withContext('none', {}, async (t) => {
      // ---- authenticate or register (system context) ----
      await setContext(t, 'system');
      const [existing] = await t`
        select d.id, d.secret_hash, d.owner_id, d.last_seen_at, host(d.local_ip) as local_ip, d.display_orientation, d.image_durations,
               exists (select 1 from nsignage.legacy_browser_devices l where l.device_id = d.id) as legacy_claimed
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
      if (existing?.owner_id) imageDurations = cleanImageDurations(existing.image_durations);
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
      // Connection history (only on changes, not on every heartbeat)
      if (existing && report.localIp && existing.local_ip && existing.local_ip !== report.localIp) {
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
      return pendingCommandsForPi(t, deviceId);
    });

    send(res, 200, {
      ok: true,
      serverTime: Date.now(),
      commands,
      pollSeconds: commands.length ? BUSY_POLL_SECONDS : registered ? IDLE_POLL_SECONDS : UNCLAIMED_POLL_SECONDS,
      registered,
      display: { orientation, imageDurations },
    });
  } catch (err) {
    handleError(res, err);
  }
}
