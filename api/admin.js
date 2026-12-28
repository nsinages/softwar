// /api/admin?action=<action> — the admin dashboard (accounts with role 'admin' only).
//
//   GET  action=overview       → { ok, customers, activity, truncated }
//   POST action=create-id      { customerId, name? }    → { ok, customer }   new customer ID, typed by the admin
//   POST action=cancel-id      { id }                   an ID nobody used yet stops working
//   POST action=set-status     { userIds, active }      disable (and sign out) or enable customer accounts
//   POST action=reset-login    { userId }               → { ok, key }  one-time key for "Forgot password?"
//
// Admins sign in on the normal login page. The first one is made with `npm run admin -- create-admin`,
// never here, and nothing here can change another admin's account.
// Never returned: password hashes, sessions, media names, IP addresses.
import { send, handleError, httpError, readJsonBody, requireSameOrigin, keyHash, ONLINE_WINDOW_MS } from './_lib/cloud.js';
import { withAdmin, revokeSessions } from './_lib/auth.js';
import { newRecoveryKey, hashRecoveryKey, newCustomerId } from './_lib/password.js';
import { rateLimit, ms } from './_lib/db.js';

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROWS = 5000;
const MAX_BULK = 500;
// Shown under "Recent activity"
const EVENTS = ['account-created', 'password-reset', 'password-recovered', 'reset-failed', 'reset-locked',
  'admin-create-id', 'admin-cancel-id', 'admin-disable', 'admin-enable', 'admin-reset-login'];

const uuid = (v) => {
  if (typeof v !== 'string' || !UUID_RX.test(v)) throw httpError(400, 'Invalid id');
  return v;
};

function customerView(r) {
  const status = !r.used_at ? (r.cancelled_at ? 'cancelled' : 'unused')
    : !r.user_id ? 'deleted'
      : r.disabled || r.account_status !== 'active' ? 'disabled' : 'active';
  return {
    id: r.id,
    customerId: r.code,
    name: r.display_name || r.label || '',
    status,
    userId: r.user_id || null,
    username: r.username || null,
    displays: r.displays,
    online: r.online,
    createdAt: ms(r.created_at),
    usedAt: ms(r.used_at),
    lastLoginAt: ms(r.last_login_at),
  };
}

const listCustomers = (t, id = null) => t`
  select c.id, c.code, c.label, c.created_at, c.used_at, c.cancelled_at, c.user_id,
         u.username, u.display_name, u.disabled, u.account_status, u.last_login_at,
         coalesce(d.displays, 0)::int as displays, coalesce(d.online, 0)::int as online
  from nsignage.customer_ids c
  left join nsignage.users u on u.id = c.user_id
  left join (select owner_id, count(*) as displays,
                    count(*) filter (where registration = 'verified'
                                       and last_seen_at > now() - make_interval(secs => ${ONLINE_WINDOW_MS / 1000})) as online
             from nsignage.devices where owner_id is not null group by owner_id) d on d.owner_id = c.user_id
  where ${id}::uuid is null or c.id = ${id}::uuid
  order by c.created_at desc limit ${MAX_ROWS + 1}`;

/** Record who did what (kept 90 days). user_id is the customer; the admin is in the detail. */
const record = (t, event, admin, userId, detail = {}) => t`
  insert into nsignage.security_events (event, user_id, detail) values (${event}, ${userId}, ${t.json({ admin: admin.username, ...detail })})`;

async function overview(t) {
  // accounts made by an older website version or by hand
  await t`select nsignage.assign_missing_customer_ids()`;
  const rows = await listCustomers(t);
  const events = await t`
    select e.id, e.at, e.event, u.username, e.detail->>'admin' as admin, e.detail->>'customerId' as customer_id
    from nsignage.security_events e left join nsignage.users u on u.id = e.user_id
    where e.event = any(${EVENTS}::text[]) and (e.user_id is not null or e.event like 'admin-%')
    order by e.at desc, e.id desc limit 50`;
  return {
    customers: rows.slice(0, MAX_ROWS).map(customerView),
    truncated: rows.length > MAX_ROWS,
    activity: events.map((e) => ({
      id: String(e.id), at: ms(e.at), event: e.event, username: e.username || null, admin: e.admin || null, customerId: e.customer_id || null,
    })),
  };
}

async function createId(t, admin, body) {
  await rateLimit('admin-create-id', keyHash(admin.id), 200, 3600, t);
  const name = typeof body.name === 'string' ? body.name.replace(/\p{Cc}/gu, '').trim().slice(0, 80) : '';
  const code = newCustomerId(body.customerId);
  // Taken, unless it was cancelled before anybody used it: then it may be created again
  const [r] = await t`insert into nsignage.customer_ids as c (code, label, created_by)
                      values (${code}, ${name || null}, ${admin.id})
                      on conflict (replace(code, '-', '')) do update
                        set code = excluded.code, label = excluded.label, created_by = excluded.created_by, created_at = now(), cancelled_at = null
                        where c.cancelled_at is not null and c.used_at is null
                      returning id, code`;
  if (!r) throw httpError(409, `The customer ID ${code} already exists. Choose another.`, 'id-taken');
  await record(t, 'admin-create-id', admin, null, { customerId: r.code });
  const [row] = await listCustomers(t, r.id);
  return { customer: customerView(row) };
}

async function cancelId(t, admin, body) {
  const [r] = await t`update nsignage.customer_ids set cancelled_at = now()
                      where id = ${uuid(body.id)} and used_at is null and cancelled_at is null returning code`;
  if (!r) throw httpError(409, 'This customer ID was already used or cancelled. Reload the page.', 'id-not-free');
  await record(t, 'admin-cancel-id', admin, null, { customerId: r.code });
  return {};
}

async function setStatus(t, admin, body) {
  if (typeof body.active !== 'boolean') throw httpError(400, 'Missing status');
  if (!Array.isArray(body.userIds) || !body.userIds.length || body.userIds.length > MAX_BULK) {
    throw httpError(400, `Choose 1 to ${MAX_BULK} customers.`);
  }
  const ids = [...new Set(body.userIds.map(uuid))];
  const changed = await t`update nsignage.users
                          set disabled = ${!body.active}, account_status = ${body.active ? 'active' : 'disabled'}
                          where id = any(${ids}::uuid[]) and role = 'customer'
                            and (disabled or account_status <> 'active') = ${body.active}
                          returning id`;
  const done = changed.map((r) => r.id);
  if (!body.active) await t`update nsignage.user_sessions set revoked_at = now() where user_id = any(${done}::uuid[]) and revoked_at is null`;
  await t`insert into nsignage.security_events (event, user_id, detail)
          select ${body.active ? 'admin-enable' : 'admin-disable'}, id, ${t.json({ admin: admin.username })} from unnest(${done}::uuid[]) as id`;
  return { changed: changed.length };
}

async function resetLogin(t, admin, body) {
  const key = newRecoveryKey();
  const [u] = await t`update nsignage.users set recovery_hash = ${hashRecoveryKey(key)}, recovery_created_at = now()
                      where id = ${uuid(body.userId)} and role = 'customer' and not disabled and account_status = 'active'
                      returning id, username`;
  if (!u) throw httpError(409, 'This account is disabled or does not exist. Reload the page.', 'not-active');
  await revokeSessions(t, u.id);
  // the admin has checked who this is: "Forgot password?" with the customer ID works again too
  const [c] = await t`select id from nsignage.customer_ids where user_id = ${u.id}`;
  if (c) await t`delete from nsignage.rate_limits where bucket = 'reset-customer' and key_hash = ${keyHash(c.id)}`;
  await record(t, 'admin-reset-login', admin, u.id);
  return { key, username: u.username };
}

const ACTIONS = { 'create-id': createId, 'cancel-id': cancelId, 'set-status': setStatus, 'reset-login': resetLogin };

export default async function handler(req, res) {
  try {
    const action = String(req.query?.action || '');
    if (req.method === 'GET' && action === 'overview') {
      return send(res, 200, { ok: true, ...(await withAdmin(req, (t) => overview(t))) });
    }
    if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
    requireSameOrigin(req);
    if (!Object.hasOwn(ACTIONS, action)) throw httpError(404, 'Unknown action');
    const body = readJsonBody(req);
    const out = await withAdmin(req, async (t, { user }) => {
      const r = await ACTIONS[action](t, user, body);
      console.log('[N-SIGNAGE ADMIN]', action, JSON.stringify({ admin: user.id }));
      return r;
    });
    return send(res, 200, { ok: true, ...out });
  } catch (err) {
    return handleError(res, err);
  }
}
