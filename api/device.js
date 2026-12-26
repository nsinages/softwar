// /api/device?deviceId=<id>&action=<action> — manage a Pi through the cloud.
// Every action needs the logged-in customer account that owns the Pi
// (checked in SQL and enforced again by RLS in the 'user' context).
//
//   GET  action=status            last state reported by the Pi (heartbeat)
//   GET  action=media             media files the Pi reports it has (+ legacy preview URLs)
//   POST action=command           { type: 'delete', filenames: [...] }  (or one: filename)
//   GET  action=result&id=<cmd>   progress of a queued command
//
// Uploads use /api/transfer (checksums, cancel/retry, relay copy deleted after delivery).
import {
  send, handleError, httpError, readJsonBody, requireSameOrigin, isOnline, MEDIA_NAME_RX, ONLINE_WINDOW_MS, withMediaTotal,
} from './_lib/cloud.js';
import { withCustomer, requireOwnedDevice } from './_lib/auth.js';

const CMD_ID_RX = /^[0-9a-f-]{36}$/i;
const MAX_DELETE_FILES = 100;
const MAX_QUEUED_DELETES = 1000; // per display = the most files a display reports

function statusAction(device, now = Date.now()) {
  const online = isOnline(device, now);
  return {
    ok: online,
    online,
    lastSeen: device.lastSeen,
    heartbeatAgeMs: device.lastSeen ? Math.max(0, now - device.lastSeen) : null,
    onlineWindowMs: ONLINE_WINDOW_MS,
    error: online ? undefined : 'The display has not connected to the cloud recently. Check that it is powered on and has internet access.',
    data: {
      status: online ? 'online' : 'offline',
      pi_username: device.username,
      hostname: device.hostname,
      ip: device.localIp,
      device_id: device.deviceId,
      current_media: device.currentMedia || undefined,
      media_count: device.media?.length ?? 0,
      agent_version: device.agentVersion,
      agent_protocol: device.protocol || 1,
      capabilities: device.capabilities || [],
      storage: online && device.storage ? withMediaTotal(device.storage, device.media) : null,
      orientation: device.orientation || 'landscape',
      reported_orientation: device.reportedOrientation || null,
    },
  };
}

// The website keeps no copy of any media (no previews): only the names and sizes the Pi reports.
// Files waiting to be deleted are left out of the list (`pending` names them) until the Pi answered.
async function mediaAction(t, device, now = Date.now()) {
  const rows = await t`select distinct payload->>'filename' as name from nsignage.device_commands
                       where device_id = ${device.deviceId} and type = 'delete' and state = 'queued'`;
  const pending = new Set(rows.map((r) => r.name));
  return {
    ok: true,
    online: isOnline(device),
    heartbeatAgeMs: device.lastSeen ? Math.max(0, now - device.lastSeen) : null, // how old this list is
    media: (device.media || []).filter((m) => !pending.has(m.name)).map((m) => ({ ...m, url: null })),
    pending: [...pending],
  };
}

export default async function handler(req, res) {
  try {
    const action = String(req.query?.action || '');
    if (action === 'upload') {
      throw httpError(410, 'Uploads now use /api/transfer. Please reload the page.', 'use-transfer-api');
    }
    const deviceId = String(req.query?.deviceId || '');
    if (req.method === 'POST') requireSameOrigin(req);
    const result = await withCustomer(req, async (t, { user }) => {
      const device = await requireOwnedDevice(t, user, deviceId, { allowSaved: true });
      if (device.registration === 'saved') {
        // Saved by the customer (name + IP) but no Pi has confirmed it: nothing to report or control yet
        const notConnected = 'Saved in your account, but this display is not connected yet. Add it with Find IP to verify it.';
        if (req.method === 'GET' && action === 'status') {
          return { ok: false, saved: true, online: false, lastSeen: null, error: notConnected, data: { status: 'unknown', ip: device.localIp, hostname: device.hostname } };
        }
        if (req.method === 'GET' && action === 'media') return { ok: true, saved: true, online: false, media: [], pending: [], message: notConnected };
        throw httpError(409, notConnected, 'device-not-verified');
      }
      if (req.method === 'GET' && action === 'status') return statusAction(device);
      if (req.method === 'GET' && action === 'media') return mediaAction(t, device);
      if (req.method === 'GET' && action === 'result') {
        const id = String(req.query?.id || '');
        if (!CMD_ID_RX.test(id)) throw httpError(400, 'Invalid command id');
        const [c] = await t`select state, error, result, created_at, completed_at from nsignage.device_commands
                            where id = ${id} and device_id = ${deviceId}`;
        if (!c) throw httpError(404, 'Command not found');
        const state = c.state === 'withdrawn' ? 'failed' : c.state;
        return { ok: true, online: isOnline(device), result: { state, error: c.error || undefined, filename: c.result?.filename, at: (c.completed_at || c.created_at).getTime() } };
      }
      if (req.method === 'POST' && action === 'command') {
        const body = readJsonBody(req);
        if (body.type !== 'delete') throw httpError(400, 'Unknown command');
        const names = body.filenames === undefined ? [String(body.filename || '')] : body.filenames;
        if (!Array.isArray(names) || !names.length || names.length > MAX_DELETE_FILES) throw httpError(400, `Choose 1 to ${MAX_DELETE_FILES} files`);
        if (!names.every((n) => typeof n === 'string' && MEDIA_NAME_RX.test(n))) throw httpError(400, 'Invalid filename');
        const filenames = [...new Set(names)];
        const [{ n }] = await t`select count(*)::int as n from nsignage.device_commands where device_id = ${deviceId} and state = 'queued'`;
        if (n + filenames.length > MAX_QUEUED_DELETES) {
          throw httpError(429, 'Too many files are already waiting to be deleted on this display. Wait until it has deleted them.', 'too-many-commands');
        }
        // RLS (commands_owner) only allows commands for the customer's own Pi
        // A file already waiting to be deleted is not queued again.
        const rows = await t`
          insert into nsignage.device_commands (device_id, type, payload)
          select ${deviceId}, 'delete', jsonb_build_object('filename', f.name)
          from unnest(${filenames}::text[]) as f(name)
          where not exists (select 1 from nsignage.device_commands c
                            where c.device_id = ${deviceId} and c.type = 'delete' and c.state = 'queued' and c.payload->>'filename' = f.name)
          returning id, payload, created_at`;
        const commands = rows.map((c) => ({ id: c.id, type: 'delete', filename: c.payload.filename, createdAt: c.created_at.getTime() }));
        return { ok: true, filenames, commands, command: commands[0] || null };
      }
      throw httpError(404, 'Unknown action');
    });
    send(res, 200, result);
  } catch (err) {
    handleError(res, err);
  }
}
