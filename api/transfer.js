// /api/transfer?action=<action> — send media to a Pi DIRECTLY (browser → Pi receiver),
// end-to-end encrypted. The website never receives, stores or relays media bytes:
// it checks ownership, records metadata and signs short-lived upload tickets.
// Every action needs the logged-in customer who owns the target Pi.
//
//   GET  action=target&deviceId=   → { receiver }   Pi receiver URL, public key, status + message, limits
//   POST action=create   { deviceId, filename, size, sha256, epk }  → { transfer, ticket, uploadUrl, chunkBytes }
//   POST action=ticket   { transferId, epk }   new ticket (expired ticket, retry, resume with a new browser key)
//   GET  action=status&id= → { transfer }       state: created|completed|failed|cancelled|expired
//   GET  action=list     → { transfers }
//   POST action=cancel   { transferId }
//   POST action=confirm-key { deviceId, fingerprint }   owner accepts a changed receiver key
//   POST action=thumbs   { deviceId, epk, names: [...] } → { url, publicKey, fingerprint, tickets, refused, expiresAt }
//        read-only thumbnail tickets (2 min, one per image name the Pi reported); the browser
//        fetches GET <url>/v1/thumb/<name> itself and decrypts the reply (shared/thumbCrypto.js)
//
// epk = the browser's one-time ECDH P-256 public key (public; its hash goes into the ticket).
// "completed" is set only by the Pi's own report (api/pi/receiver.js).
//
// Remote uploads over WebRTC (REV5 Pis; feature flag NSIGNAGE_P2P_ENABLED, see api/_lib/rtc.js and
// docs/WEBRTC-REV4-CONTRACT.md). Connection METADATA only: SDP + state. Never media bytes.
//   POST action=rtc-arm     { deviceIds: [...] }        → { armed: [...] }   owner is on the Upload page
//   POST action=rtc-offer   { deviceId, sdp }            → { session, iceServers }
//   GET  action=rtc-session&id=&wait=<s>                 → { session }        answer SDP once the Pi answered
//   POST action=rtc-report  { sessionId, state, ... }    → { session }        connected | completed | failed
//   POST action=rtc-cancel  { sessionId }                → { session }
import {
  send, handleError, httpError, readJsonBody, requireSameOrigin, keyHash, DEVICE_ID_RX, SAVED_ID_RX,
} from './_lib/cloud.js';
import { requireUser, withCustomer, requireOwnedDevice } from './_lib/auth.js';
import { asSystem, setContext, rateLimit } from './_lib/db.js';
import { ticketsConfigured } from './_lib/tickets.js';
import {
  createDirectTransfer, ticketFor, renewTicket, requireOwnTransfer, transferView, listTransfers, cancelTransfer,
  expireTransfers, receiverForOwner, receiverView, confirmReceiverKey, epkHash, receiverAuthFailedAt,
  requireReceiverReady, receiverHasThumbs, thumbTicketsFor,
} from './_lib/transfers.js';
import {
  p2pEnabled, p2pStatus, rtcRowsFor, createSession, requireOwnSession, sessionView, cancelSession, browserReport,
  armDevices, iceServers, cleanSessionId, POLL_MAX_WAIT_S,
} from './_lib/rtc.js';

const P2P_REASON_TEXT = {
  'p2p-disabled': 'Remote uploads are not enabled on this website.',
  'p2p-unsupported': 'This display does not support remote uploads yet. Please update the display software or connect to the same Wi-Fi network.',
  'display-offline': 'The display is offline, so the file cannot be sent now. Nothing was uploaded. Try again when the display is online.',
  'device-not-verified': 'This display is saved in your account but not connected yet, so files cannot be sent to it. Add it with Find IP first.',
};

function requireP2P() {
  if (!p2pEnabled()) throw httpError(409, P2P_REASON_TEXT['p2p-disabled'], 'p2p-disabled');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** GET rtc-session: optionally wait (≤ POLL_MAX_WAIT_S) until the Pi answered or the session ended. */
async function sessionWithWait(req) {
  const id = cleanSessionId(req.query?.id);
  const waitS = Math.min(POLL_MAX_WAIT_S(), Math.max(0, Number(req.query?.wait) || 0));
  const until = Date.now() + waitS * 1000;
  for (let first = true; ; first = false) {
    const session = await withCustomer(req, async (t, { user }) => {
      if (first) await rateLimit('rtc-session', keyHash(user.id), 3600, 3600, t);
      return sessionView(await requireOwnSession(t, user, id));
    });
    if (!['offered', 'delivered'].includes(session.state) || Date.now() + 1000 > until) return session;
    await sleep(1000);
  }
}

function requireTickets() {
  if (!ticketsConfigured()) {
    console.error('[N-SIGNAGE UPLOAD] NSIGNAGE_TICKET_KEY is not configured');
    throw httpError(503, 'Sending files is not available right now (upload signing is not configured on the server).', 'upload-not-configured');
  }
}

function checkDeviceId(deviceId) {
  if (SAVED_ID_RX.test(deviceId)) {
    throw httpError(409, 'This display is saved in your account but not connected yet, so files cannot be sent to it. Add it with Find IP first.', 'device-not-verified');
  }
  if (!DEVICE_ID_RX.test(deviceId)) throw httpError(400, 'Invalid device id');
}

/**
 * Extra facts for receiverStatus(): is ticket signing configured, and was this Pi's receiver
 * refused lately? Read inside the customer's own transaction (after the ownership check, so
 * nothing about another customer's Pi is revealed): a short switch to the 'system' context and back.
 */
async function statusFacts(t, user, deviceId) {
  let authFailedAt = null;
  await setContext(t, 'system');
  try {
    authFailedAt = await receiverAuthFailedAt(t, deviceId);
  } finally {
    await setContext(t, 'user', { user: user.id });
  }
  return { ticketsReady: ticketsConfigured(), authFailedAt };
}

const ticketResponse = (transfer, rc, { ticket, claims }) => ({
  ok: true, transfer: transferView(transfer), ticket, ticketExpiresAt: claims.exp * 1000,
  uploadUrl: `https://${rc.hostname}`, chunkBytes: claims.chunk,
});

export default async function handler(req, res) {
  try {
    const action = String(req.query?.action || '');

    if (req.method === 'GET' && action === 'rtc-session') {
      return send(res, 200, { ok: true, session: await sessionWithWait(req) });
    }

    if (req.method === 'GET') {
      if (!['list', 'status', 'target'].includes(action)) throw httpError(404, 'Unknown action');
      const result = await withCustomer(req, async (t, { user }) => {
        if (action === 'list') return { ok: true, transfers: await listTransfers(t, user) };
        if (action === 'status') return { ok: true, transfer: transferView(await requireOwnTransfer(t, user, req.query?.id)) };
        const deviceId = String(req.query?.deviceId || '');
        checkDeviceId(deviceId);
        const device = await requireOwnedDevice(t, user, deviceId);
        const rc = await receiverForOwner(t, deviceId);
        const facts = await statusFacts(t, user, deviceId);
        return { ok: true, receiver: receiverView(rc, device, Date.now(), facts) };
      });
      return send(res, 200, result);
    }

    if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
    requireSameOrigin(req);
    const body = readJsonBody(req);
    const { user } = await requireUser(req);

    if (action === 'create') {
      requireTickets();
      await rateLimit('transfer-create', keyHash(user.id), 120, 3600);
      const deviceId = String(body.deviceId || '');
      checkDeviceId(deviceId);
      try { // opportunistic cleanup; the daily cron does the rest
        await asSystem((t) => expireTransfers(t, 5));
      } catch (err) {
        console.warn('[N-SIGNAGE TRANSFER] cleanup', err.message);
      }
      const result = await withCustomer(req, async (t, { user: me }) => {
        const device = await requireOwnedDevice(t, me, deviceId);
        const rc = await receiverForOwner(t, deviceId);
        const facts = await statusFacts(t, me, deviceId);
        const tr = await createDirectTransfer(t, me, device, rc, body, facts);
        return ticketResponse(tr, rc, ticketFor(tr, epkHash(body.epk)));
      });
      return send(res, 200, result);
    }

    if (action === 'ticket' || action === 'retry') {
      requireTickets();
      await rateLimit('transfer-ticket', keyHash(user.id), 600, 3600);
      const result = await withCustomer(req, async (t, { user: me }) => {
        const tr = await requireOwnTransfer(t, me, body.transferId);
        const device = await requireOwnedDevice(t, me, tr.deviceId);
        const rc = await receiverForOwner(t, tr.deviceId);
        const { transfer, ticket, claims } = await renewTicket(t, tr, device, rc, body.epk, { ticketsReady: true });
        return ticketResponse(transfer, rc, { ticket, claims });
      });
      return send(res, 200, result);
    }

    if (action === 'cancel') {
      const result = await withCustomer(req, async (t, { user: me }) => {
        const tr = await requireOwnTransfer(t, me, body.transferId); // allowed even if the Pi was removed meanwhile
        return { ok: true, transfer: transferView(await cancelTransfer(t, tr)) };
      });
      return send(res, 200, result);
    }

    if (action === 'thumbs') {
      requireTickets();
      await rateLimit('thumb-tickets', keyHash(user.id), 600, 3600);
      const deviceId = String(body.deviceId || '');
      checkDeviceId(deviceId);
      const hash = epkHash(body.epk);
      const result = await withCustomer(req, async (t, { user: me }) => {
        const device = await requireOwnedDevice(t, me, deviceId);   // 404 for anyone but the owner
        const rc = await receiverForOwner(t, deviceId);
        requireReceiverReady(device, rc);
        if (!receiverHasThumbs(rc)) {
          throw httpError(409, 'This display\'s upload service is too old to show previews. Update it to version 1.2.0 or later.', 'receiver-update-needed');
        }
        const { tickets, refused, expiresAt } = thumbTicketsFor(device, body.names, hash);
        return {
          ok: true, url: `https://${rc.hostname}`, publicKey: rc.publicKey, fingerprint: rc.fingerprint, tickets, refused, expiresAt,
        };
      });
      return send(res, 200, result);
    }

    if (action === 'rtc-arm') {
      requireP2P();
      await rateLimit('rtc-arm', keyHash(user.id), 240, 3600);
      const armed = await withCustomer(req, (t, { user: me }) => armDevices(t, me, body.deviceIds));
      return send(res, 200, { ok: true, armed });
    }

    if (action === 'rtc-offer') {
      requireP2P();
      const deviceId = String(body.deviceId || '');
      checkDeviceId(deviceId);
      await rateLimit('rtc-offer', keyHash(user.id), 120, 3600);
      const result = await withCustomer(req, async (t, { user: me }) => {
        const device = await requireOwnedDevice(t, me, deviceId);          // 404 for anyone but the owner
        const status = p2pStatus(device, (await rtcRowsFor(t, [deviceId])).get(deviceId));
        if (!status.ready) throw httpError(409, P2P_REASON_TEXT[status.reason] || P2P_REASON_TEXT['p2p-unsupported'], status.reason);
        await rateLimit('rtc-offer-device', keyHash(deviceId), 240, 3600, t);
        const session = await createSession(t, me, device, body.sdp);
        console.log('[N-SIGNAGE RTC] session created', JSON.stringify({ user: me.id, deviceId, session: session.id }));
        return { ok: true, session, iceServers: iceServers() };
      });
      return send(res, 200, result);
    }

    if (action === 'rtc-report' || action === 'rtc-cancel') {
      await rateLimit('rtc-report', keyHash(user.id), 600, 3600);
      const session = await withCustomer(req, (t, { user: me }) => (action === 'rtc-cancel'
        ? cancelSession(t, me, body.sessionId)
        : browserReport(t, me, body)));
      return send(res, 200, { ok: true, session });
    }

    if (action === 'confirm-key') {
      const deviceId = String(body.deviceId || '');
      checkDeviceId(deviceId);
      const result = await withCustomer(req, async (t, { user: me }) => {
        const device = await requireOwnedDevice(t, me, deviceId);
        const rc = await confirmReceiverKey(t, deviceId, String(body.fingerprint || ''));
        console.log('[N-SIGNAGE UPLOAD] receiver key confirmed', JSON.stringify({ user: me.id, deviceId }));
        return { ok: true, receiver: receiverView(rc, device) };
      });
      return send(res, 200, result);
    }

    throw httpError(404, 'Unknown action');
  } catch (err) {
    handleError(res, err);
  }
}
