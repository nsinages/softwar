// /api/auth?action=<action> — customer accounts (username + password, no email).
//
//   GET  action=config               → { ok, registration: 'customer-id' | 'closed' }
//   GET  action=me                   → { ok, user } | 401
//   POST action=register             { customerId, username, password, displayName? } → { ok, user, customerId }
//   POST action=login                { username, password, remember? }   remember=false → 12 h browser-session cookie
//   POST action=logout
//   POST action=logout-others        sign out every other session of this account
//   POST action=change-password      { currentPassword, newPassword }   (signs out other sessions)
//   POST action=recover              { username, recoveryKey, newPassword } → { ok, user, recoveryKey }
//   POST action=regenerate-recovery  { password } → { ok, recoveryKey }
//   POST action=reset-check          { username, customerId, displayCount } → { ok, resetToken }   (10 minutes, single use)
//   POST action=reset-finish         { resetToken, newPassword } → { ok, user }
//   POST action=show-customer-id     { password } → { ok, customerId }
//
// Data: Supabase nsignage.users / nsignage.user_sessions (see supabase/migrations).
// An account can only be created with a customer ID made by an admin (/api/admin); one ID makes one
// account and stays that customer's ID for good.
// Forgotten password, no email: the customer gives the username, the customer ID and the number of
// displays in the account. Or a recovery key, shown once and stored only as a hash: customers can
// make one in Account, and an admin can issue one ("Reset login").
import {
  send, handleError, httpError, readJsonBody, requireSameOrigin, clientKey, safeEqual, keyHash, sha256, randomToken,
} from './_lib/cloud.js';
import {
  createSession, destroySession, currentUser, withCustomer, revokeSessions, getUserByUsername, userView, userFromRow,
} from './_lib/auth.js';
import {
  hashPassword, verifyPassword, needsRehash, validatePassword, validateUsername, normalizeUsername,
  newRecoveryKey, hashRecoveryKey, plainCustomerId, PASSWORD_MAX,
} from './_lib/password.js';
import { asSystem, asAnonymous, rateLimit } from './_lib/db.js';

/** Sign-up: 'customer-id' (default: needs an ID from an admin) or 'closed' (staff only: npm run admin -- create-customer). */
export const registrationMode = () => (String(process.env.NSIGNAGE_REGISTRATION || '').toLowerCase() === 'closed' ? 'closed' : 'customer-id');

const FAIL_LIMIT = 10;           // failed logins per username …
const FAIL_WINDOW_S = 15 * 60;   // … within 15 minutes, then that username is locked for the window
const RESET_TRIES = 3;           // password resets with a customer ID: tries per customer …
const RESET_LOCK_S = 24 * 3600;  // … in 24 hours (the display count is easy to guess, so this must stay low)
const RESET_TOKEN_S = 10 * 60;   // time to choose the new password after a correct answer

function cleanText(v, max) {
  return typeof v === 'string' ? v.replace(/\p{Cc}/gu, '').trim().slice(0, max) : '';
}

/** Counter of one account's attempts from one network the account has signed in from before. */
const homeKey = (username, req) => keyHash(`${username}|${clientKey(req)}`);

/**
 * Count this attempt BEFORE the password is checked (own committed transaction), so guesses sent
 * at the same moment cannot all slip under the limit; a successful login clears the count.
 *
 * Once an account is locked, networks it signed in from in the last 90 days still get their own,
 * equally strict count: a stranger who only knows the username cannot keep the owner out.
 */
async function countAttempt(username, req) {
  const hit = (key) => asAnonymous(async (t) => (await t`
    select nsignage.rate_limit_hit('login-fail', ${key}, ${FAIL_LIMIT}, ${FAIL_WINDOW_S}) as ok`)[0].ok);
  if (await hit(keyHash(username))) return;
  const [known] = await asSystem((t) => t`
    select 1 from nsignage.security_events e join nsignage.users u on u.id = e.user_id
    where u.username = ${username} and e.event in ('login', 'account-created', 'password-recovered')
      and e.ip_hash = ${clientKey(req)} limit 1`);
  if (known && await hit(homeKey(username, req))) return;
  const err = httpError(429, 'Too many failed attempts for this account. Please wait 15 minutes and try again.', 'locked');
  err.retryAfter = FAIL_WINDOW_S;
  throw err;
}

/** Forget the failed attempts (after a successful login or recovery; 'system' context). */
const clearAttempts = (t, username, req) => t`
  delete from nsignage.rate_limits where bucket = 'login-fail' and key_hash in (${keyHash(username)}, ${homeKey(username, req)})`;

async function recordFailure(req, known) {
  await asSystem((t) => t`insert into nsignage.security_events (event, ip_hash, detail)
                          values ('login-failed', ${clientKey(req)}, ${t.json({ known })})`);
}

function newRecovery() {
  const recoveryKey = newRecoveryKey();
  return { recoveryKey, recoveryHash: hashRecoveryKey(recoveryKey) };
}

async function register(req, res) {
  if (registrationMode() === 'closed') {
    throw httpError(403, 'New accounts are created by N-Signage support. Please contact us to get your login.', 'registration-closed');
  }
  await rateLimit('register', clientKey(req), 10, 3600);
  const body = readJsonBody(req);
  const badId = () => httpError(400, 'This customer ID is not valid or was already used. Check it, or contact N-Signage.', 'bad-customer-id');
  const customerId = plainCustomerId(body.customerId);
  if (!customerId) throw badId();
  // Checked before the username and the (slow) password hash: without a valid ID nobody learns
  // which usernames exist or makes the server work
  const [free] = await asSystem((t) => t`
    select 1 from nsignage.customer_ids where replace(code, '-', '') = ${customerId} and used_at is null and cancelled_at is null`);
  if (!free) {
    await asSystem((t) => t`insert into nsignage.security_events (event, ip_hash) values ('bad-customer-id', ${clientKey(req)})`);
    throw badId();
  }
  const username = normalizeUsername(body.username);
  validateUsername(username);
  validatePassword(body.password, username);
  const passwordHash = await hashPassword(body.password);

  const { user, code } = await asSystem(async (t) => {
    // Locked until the transaction ends: two sign-ups at the same moment cannot share one ID
    const [cid] = await t`select id, code, label from nsignage.customer_ids
                          where replace(code, '-', '') = ${customerId} and used_at is null and cancelled_at is null for update`;
    if (!cid) throw badId();
    // unique(username) makes two simultaneous sign-ups for one name impossible
    const [r] = await t`
      insert into nsignage.users (username, display_name, password_hash)
      values (${username}, ${cleanText(body.displayName, 80) || cid.label || null}, ${passwordHash})
      on conflict (username) do nothing
      returning *`;
    if (!r) throw httpError(409, 'This username is already taken. Please choose another.', 'username-taken');
    await t`update nsignage.customer_ids set user_id = ${r.id}, used_at = now() where id = ${cid.id}`;
    await createSession(t, req, res, r.id);
    await t`insert into nsignage.security_events (event, user_id, ip_hash) values ('account-created', ${r.id}, ${clientKey(req)})`;
    return { user: userFromRow(r), code: cid.code };
  });
  console.log('[N-SIGNAGE AUTH] account created', JSON.stringify({ user: user.id, username }));
  send(res, 200, { ok: true, user: userView(user), customerId: code });
}

async function login(req, res) {
  const body = readJsonBody(req);
  const username = normalizeUsername(body.username);
  const password = body.password;
  if (!username || username.length > 64 || typeof password !== 'string' || !password || password.length > PASSWORD_MAX) {
    throw httpError(400, 'Enter your username and password.');
  }
  await rateLimit('login-ip', clientKey(req), 30, 600);
  await countAttempt(username, req);

  const user = await asSystem((t) => getUserByUsername(t, username));
  const ok = await verifyPassword(password, user?.passwordHash); // same work for unknown users
  if (!user || !ok || user.disabled) {
    // same message for unknown user, wrong password and disabled account (no account enumeration)
    await recordFailure(req, Boolean(user));
    console.warn('[N-SIGNAGE AUTH] login failed', JSON.stringify({ known: Boolean(user) }));
    throw httpError(401, 'Incorrect username or password.', 'bad-credentials');
  }
  const remember = body.remember !== false && user.role !== 'admin'; // admins sign in again after 12 hours
  const newHash = needsRehash(user.passwordHash) ? await hashPassword(password) : null;
  await asSystem(async (t) => {
    await clearAttempts(t, username, req);
    // one row per account and network and day is enough to recognise the owner's networks (countAttempt)
    await t`insert into nsignage.security_events (event, user_id, ip_hash)
            select 'login', ${user.id}, ${clientKey(req)}
            where not exists (select 1 from nsignage.security_events
                              where event = 'login' and user_id = ${user.id} and ip_hash = ${clientKey(req)} and at > now() - interval '1 day')`;
    if (newHash) await t`update nsignage.users set password_hash = ${newHash} where id = ${user.id}`;
    await createSession(t, req, res, user.id, { remember });
  });
  console.log('[N-SIGNAGE AUTH] login', JSON.stringify({ user: user.id, remember }));
  send(res, 200, { ok: true, user: userView(user) });
}

async function changePassword(req, res) {
  const body = readJsonBody(req);
  const { user } = await currentUserOr401(req);
  await rateLimit('change-password', keyHash(user.id), 10, 3600);
  if (!(await verifyPassword(body.currentPassword, user.passwordHash))) {
    throw httpError(400, 'Your current password is incorrect.', 'bad-credentials');
  }
  validatePassword(body.newPassword, user.username, user.role);
  if (body.newPassword === body.currentPassword) throw httpError(400, 'The new password must be different.', 'weak-password');
  const hash = await hashPassword(body.newPassword);
  const result = await withCustomer(req, async (t, { user: u, sessionHash }) => {
    const [r] = await t`update nsignage.users set password_hash = ${hash}, password_changed_at = now()
                        where id = ${u.id} returning *`;
    const revoked = await revokeSessions(t, u.id, sessionHash); // same transaction as the password change
    await t`insert into nsignage.security_events (event, user_id, detail) values ('password-changed', ${u.id}, ${t.json({ revoked })})`;
    return { user: userFromRow(r), revoked };
  });
  console.log('[N-SIGNAGE AUTH] password changed', JSON.stringify({ user: user.id, revokedSessions: result.revoked }));
  send(res, 200, { ok: true, user: userView(result.user), revokedSessions: result.revoked });
}

async function currentUserOr401(req) {
  const cur = await currentUser(req);
  if (!cur) throw httpError(401, 'Please log in again.', 'not-logged-in');
  return cur;
}

async function recover(req, res) {
  const body = readJsonBody(req);
  const username = normalizeUsername(body.username);
  await rateLimit('recover-ip', clientKey(req), 10, 3600);
  if (!username || username.length > 64) throw httpError(400, 'Enter your username.');
  const user = await asSystem((t) => getUserByUsername(t, username));
  const keyHashed = hashRecoveryKey(body.recoveryKey);
  // Same response for unknown username and wrong key
  if (!user || !user.recoveryHash || user.disabled || !safeEqual(user.recoveryHash, keyHashed)) {
    // Only wrong keys count towards the account's limit, so nobody can use it up to block the owner
    // (a key has 100 random bits: it cannot be guessed)
    await rateLimit('recover-user', keyHash(username), 5, 3600);
    await asSystem((t) => t`insert into nsignage.security_events (event, ip_hash) values ('recovery-failed', ${clientKey(req)})`);
    throw httpError(400, 'The username or recovery key is not correct.', 'bad-recovery');
  }
  validatePassword(body.newPassword, username, user.role);
  const hash = await hashPassword(body.newPassword);
  const { recoveryKey, recoveryHash } = newRecovery(); // a used key is never valid again
  const updated = await asSystem(async (t) => {
    // only succeeds if the key was not used concurrently
    const [r] = await t`
      update nsignage.users
         set password_hash = ${hash}, password_changed_at = now(), recovery_hash = ${recoveryHash}, recovery_created_at = now()
       where id = ${user.id} and recovery_hash = ${user.recoveryHash}
      returning *`;
    if (!r) throw httpError(400, 'The username or recovery key is not correct.', 'bad-recovery');
    const revoked = await revokeSessions(t, user.id);
    await clearAttempts(t, username, req);
    await createSession(t, req, res, user.id, { remember: user.role !== 'admin' });
    await t`insert into nsignage.security_events (event, user_id, ip_hash, detail) values ('password-recovered', ${user.id}, ${clientKey(req)}, ${t.json({ revoked })})`;
    return userFromRow(r);
  });
  console.log('[N-SIGNAGE AUTH] password reset with recovery key', JSON.stringify({ user: user.id }));
  send(res, 200, { ok: true, user: userView(updated), recoveryKey });
}

/**
 * Forgotten password, step 1: username + customer ID + number of displays in the account.
 *
 * The display count is easy to guess, so the real protection is the secret customer ID and only
 * 3 tries per customer in 24 hours, counted BEFORE the answer is checked. Every failure gives the
 * same answer, so nobody learns which part was wrong. A stranger without the ID cannot lock a customer.
 */
async function resetCheck(req, res) {
  const body = readJsonBody(req);
  await rateLimit('reset-ip', clientKey(req), 10, 3600);
  const fail = () => httpError(400, 'These details are not correct. After 3 wrong tries, password reset is locked for 24 hours. Need help? Contact N-Signage.', 'bad-reset');
  const username = normalizeUsername(body.username);
  const customerId = plainCustomerId(body.customerId);
  const answer = /^\d{1,4}$/.test(String(body.displayCount ?? '').trim()) ? Number(body.displayCount) : null;
  if (!customerId || !username || answer === null) throw fail();

  // Same number as the customer's Devices page: verified displays and saved ones
  const [r] = await asSystem((t) => t`
    select c.id, c.user_id, u.username, u.role, u.disabled, u.account_status,
           (select count(*)::int from nsignage.devices d where d.owner_id = u.id) as displays
    from nsignage.customer_ids c join nsignage.users u on u.id = c.user_id
    where replace(c.code, '-', '') = ${customerId}`);
  const inTime = Boolean(r) && await asAnonymous(async (t) => (await t`
    select nsignage.rate_limit_hit('reset-customer', ${keyHash(r.id)}, ${RESET_TRIES}, ${RESET_LOCK_S}) as ok`)[0].ok);
  // An account without displays has nothing to ask about: an admin has to help
  const right = inTime && r.role === 'customer' && !r.disabled && r.account_status === 'active'
    && r.username === username && r.displays > 0 && r.displays === answer;
  if (!right) {
    await asSystem((t) => t`insert into nsignage.security_events (event, user_id, ip_hash)
                            values (${r && !inTime ? 'reset-locked' : 'reset-failed'}, ${r?.user_id ?? null}, ${clientKey(req)})`);
    throw fail();
  }
  const resetToken = randomToken();
  await asSystem((t) => t`update nsignage.customer_ids
                          set reset_hash = ${sha256(resetToken)}, reset_expires_at = now() + make_interval(secs => ${RESET_TOKEN_S})
                          where id = ${r.id}`);
  send(res, 200, { ok: true, resetToken });
}

/** Forgotten password, step 2: the new password. Signs out every other session. */
async function resetFinish(req, res) {
  const body = readJsonBody(req);
  await rateLimit('reset-finish-ip', clientKey(req), 20, 3600);
  const expired = () => httpError(400, 'This took too long or was already used. Please start again.', 'reset-expired');
  if (typeof body.resetToken !== 'string' || body.resetToken.length < 20 || body.resetToken.length > 200) throw expired();
  const tokenHash = sha256(body.resetToken);
  const [found] = await asSystem((t) => t`
    select u.username from nsignage.customer_ids c join nsignage.users u on u.id = c.user_id
    where c.reset_hash = ${tokenHash} and c.reset_expires_at > now()`);
  if (!found) throw expired();
  validatePassword(body.newPassword, found.username);
  const hash = await hashPassword(body.newPassword);
  const user = await asSystem(async (t) => {
    const [c] = await t`update nsignage.customer_ids set reset_hash = null, reset_expires_at = null
                        where reset_hash = ${tokenHash} and reset_expires_at > now() returning id, user_id`;
    if (!c) throw expired();
    // disabled or made staff since step 1: no
    const [r] = await t`update nsignage.users set password_hash = ${hash}, password_changed_at = now()
                        where id = ${c.user_id} and role = 'customer' and not disabled and account_status = 'active' returning *`;
    if (!r) throw expired();
    const revoked = await revokeSessions(t, r.id);
    await clearAttempts(t, r.username, req);
    await t`delete from nsignage.rate_limits where bucket = 'reset-customer' and key_hash = ${keyHash(c.id)}`;
    await createSession(t, req, res, r.id);
    await t`insert into nsignage.security_events (event, user_id, ip_hash, detail)
            values ('password-reset', ${r.id}, ${clientKey(req)}, ${t.json({ revoked })})`;
    return userFromRow(r);
  });
  console.log('[N-SIGNAGE AUTH] password reset with customer ID', JSON.stringify({ user: user.id }));
  send(res, 200, { ok: true, user: userView(user) });
}

/** The customer's own ID, behind their password: with it a password can be reset. */
async function showCustomerId(req, res) {
  const body = readJsonBody(req);
  const { user } = await currentUserOr401(req);
  await rateLimit('show-customer-id', keyHash(user.id), 10, 3600);
  if (!(await verifyPassword(body.password, user.passwordHash))) {
    throw httpError(400, 'Your password is incorrect.', 'bad-credentials');
  }
  const [c] = await asSystem((t) => t`select code from nsignage.customer_ids where user_id = ${user.id}`);
  if (!c) throw httpError(404, 'This account has no customer ID yet. Please contact N-Signage.', 'no-customer-id');
  send(res, 200, { ok: true, customerId: c.code });
}

async function regenerateRecovery(req, res) {
  const body = readJsonBody(req);
  const { user } = await currentUserOr401(req);
  await rateLimit('regen-recovery', keyHash(user.id), 5, 3600);
  if (!(await verifyPassword(body.password, user.passwordHash))) {
    throw httpError(400, 'Your password is incorrect.', 'bad-credentials');
  }
  const { recoveryKey, recoveryHash } = newRecovery();
  const updated = await withCustomer(req, async (t, { user: u }) => {
    const [r] = await t`update nsignage.users set recovery_hash = ${recoveryHash}, recovery_created_at = now()
                        where id = ${u.id} returning *`;
    await t`insert into nsignage.security_events (event, user_id) values ('recovery-key-regenerated', ${u.id})`;
    return userFromRow(r);
  });
  send(res, 200, { ok: true, user: userView(updated), recoveryKey });
}

export default async function handler(req, res) {
  try {
    const action = String(req.query?.action || '');
    if (req.method === 'GET' && action === 'config') {
      return send(res, 200, { ok: true, registration: registrationMode() });
    }
    if (req.method === 'GET' && action === 'me') {
      const cur = await currentUser(req);
      if (!cur) return send(res, 401, { ok: false, reason: 'not-logged-in' });
      return send(res, 200, { ok: true, user: userView(cur.user) });
    }
    if (req.method !== 'POST') throw httpError(405, 'Method not allowed');
    requireSameOrigin(req);
    switch (action) {
      case 'register': return await register(req, res);
      case 'login': return await login(req, res);
      case 'logout':
        await destroySession(req, res);
        return send(res, 200, { ok: true });
      case 'logout-others': {
        const revoked = await withCustomer(req, (t, { user, sessionHash }) => revokeSessions(t, user.id, sessionHash));
        return send(res, 200, { ok: true, revokedSessions: revoked });
      }
      case 'change-password': return await changePassword(req, res);
      case 'recover': return await recover(req, res);
      case 'regenerate-recovery': return await regenerateRecovery(req, res);
      case 'reset-check': return await resetCheck(req, res);
      case 'reset-finish': return await resetFinish(req, res);
      case 'show-customer-id': return await showCustomerId(req, res);
      case 'session':
        // Anonymous browser sessions were replaced by customer accounts
        throw httpError(410, 'Please reload the page and log in.', 'accounts-required');
      default:
        throw httpError(404, 'Unknown action');
    }
  } catch (err) {
    handleError(res, err);
  }
}
