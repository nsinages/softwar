// GET /api/cron/cleanup — scheduled by vercel.json (daily; Vercel Hobby allows
// one run per day). Expires abandoned transfers and purges expired rows
// (sessions, nonces, pairing codes, rate limits, old security events and
// finished transfers). There are no media copies to clean up: media goes
// directly from the browser to the Pi.
//
// Auth: Vercel sends `Authorization: Bearer $CRON_SECRET`. Without CRON_SECRET
// configured the endpoint refuses to run.
import { send, handleError, httpError, safeEqual } from '../_lib/cloud.js';
import { asSystem } from '../_lib/db.js';
import { expireTransfers } from '../_lib/transfers.js';
import { expireRtcSessions, p2pEnabled } from '../_lib/rtc.js';

export default async function handler(req, res) {
  try {
    const secret = process.env.CRON_SECRET;
    if (!secret) throw httpError(503, 'CRON_SECRET is not configured', 'cron-not-configured');
    if (!safeEqual(String(req.headers.authorization || ''), `Bearer ${secret}`)) throw httpError(401, 'Unauthorized');

    let checked = 0; let expired = 0;
    for (let i = 0; i < 20; i += 1) { // up to 2000 per run
      const batch = await asSystem((t) => expireTransfers(t, 100));
      checked += batch.checked;
      expired += batch.expired;
      if (batch.checked < 100) break;
    }
    const purged = await asSystem(async (t) => {
      const [{ r }] = await t`select nsignage.purge_expired() as r`;
      const sightings = await t`delete from nsignage.device_network_sightings where seen_at < now() - interval '15 minutes' returning 1`;
      return { ...r, sightings: sightings.length };
    });
    // WebRTC signaling rows (metadata only): expire, clear SDP, purge after 7 days. Kept separate so
    // a database without the WebRTC migration (feature never enabled) still runs the rest.
    let rtc = null;
    try {
      rtc = await asSystem((t) => expireRtcSessions(t));
    } catch (err) {
      if (p2pEnabled()) console.warn('[N-SIGNAGE CRON] rtc cleanup', err.reason || err.message);
    }
    const out = { checked, expired, purged, ...(rtc && { rtc }) };
    console.log('[N-SIGNAGE CRON] cleanup', JSON.stringify(out));
    send(res, 200, { ok: true, ...out });
  } catch (err) {
    handleError(res, err);
  }
}
