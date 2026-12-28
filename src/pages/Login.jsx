// =============================================
// N Signage — Customer authentication pages (hosted website)
//   /  and /login     Sign in with username + password
//   /register         Create an account with the customer ID received from N-Signage (no email)
//   /forgot-password  New password: username + customer ID + number of displays, or a one-time key
// Admins sign in here too; the app then opens the admin dashboard.
// Split layout: navy brand panel (left) + sign-in panel (right); stacked on phones.
// =============================================
import React, { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  LogIn, UserPlus, KeyRound, Loader2, AlertTriangle, Eye, EyeOff, CheckCircle2, Info,
  MonitorPlay, Wifi, ShieldCheck, UploadCloud,
} from 'lucide-react';
import {
  login, register, recoverAccount, resetCheck, resetFinish, plainCode, PASSWORD_MIN, USERNAME_RX, CUSTOMER_ID_RX,
} from '../api/authApi';
import { useAuth } from '../auth/AuthContext';
import { safeNext } from '../utils/safeNext';
import RecoveryKeyNotice from '../components/RecoveryKeyNotice';
import CopyButton from '../components/CopyButton';
import logo from '../assets/logo.png';

const TITLES = {
  login: ['Welcome back', 'Sign in to manage your N-Signage displays.'],
  register: ['Create your account', 'Enter the customer ID you received from N-Signage, then choose a username and password.'],
  check: ['Forgot your password?', 'Answer these questions to choose a new password.'],
  newpw: ['Choose a new password', 'Your details are correct. You will be signed out on every other phone and computer.'],
  key: ['Reset with a one-time key', 'Enter your username and the key: a recovery key you saved, or the one N-Signage gave you.'],
};

function BrandPanel() {
  return (
    <aside className="auth-brand" aria-label="N-Signage">
      <img src={logo} alt="N-Sinages — Digital Sinage Solution" className="auth-brand-logo" />
      <div className="auth-brand-copy">
        <h2>Every screen, managed from one place.</h2>
        <p>See which displays are online, add new screens and send images and videos to them from anywhere.</p>
      </div>
      <div className="auth-preview" aria-hidden="true">
        <div className="auth-preview-bar"><span /><span /><span /></div>
        <div className="auth-preview-body">
          {[['Shop Display 01', true], ['Reception', true], ['Branch 02', false]].map(([n, on]) => (
            <div className="auth-preview-row" key={n}>
              <MonitorPlay size={14} />
              <span className="auth-preview-name">{n}</span>
              <span className={`auth-preview-dot ${on ? 'on' : ''}`} />
              <span className="auth-preview-state">{on ? 'Online' : 'Offline'}</span>
            </div>
          ))}
          <div className="auth-preview-upload"><UploadCloud size={13} /> menu-board.mp4 <span className="auth-preview-progress"><i /></span></div>
        </div>
      </div>
      <ul className="auth-brand-points">
        <li><Wifi size={15} /> Add a display on the same Wi-Fi or with its pairing code</li>
        <li><UploadCloud size={15} /> Upload media from your phone or computer</li>
        <li><ShieldCheck size={15} /> Private accounts, only for N-Signage customers</li>
      </ul>
    </aside>
  );
}

export default function AuthPage({ mode }) {
  const auth = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));
  const registrationOpen = auth?.registration !== 'closed';
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [customerId, setCustomerId] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('id')?.slice(0, 40) || ''); // invite link
  const [displayCount, setDisplayCount] = useState('');
  const [useKey, setUseKey] = useState(false);
  const [resetToken, setResetToken] = useState('');
  const [remember, setRemember] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [newKey, setNewKey] = useState(null); // { key, user } shown once after a reset with a key
  const [created, setCreated] = useState(null); // { customerId, user } after sign-up
  // Which form is on screen
  const view = mode !== 'recover' ? mode : useKey ? 'key' : resetToken ? 'newpw' : 'check';

  const notice = params.get('expired') ? 'Your session ended. Please sign in again.' : auth?.notice;

  function validate() {
    const errs = {};
    const u = username.trim().toLowerCase();
    if (view === 'newpw') { /* username was checked in step 1 */ }
    else if (!u) errs.username = 'Enter your username.';
    else if (view !== 'login' && !USERNAME_RX.test(u)) errs.username = '3–32 characters: letters, numbers, ".", "_" or "-", starting and ending with a letter or number.';
    if ((view === 'register' || view === 'check') && !CUSTOMER_ID_RX.test(plainCode(customerId))) errs.customerId = 'Enter the customer ID exactly as you received it from N-Signage.';
    if (view === 'check') {
      if (!/^\d{1,4}$/.test(displayCount.trim())) errs.displayCount = 'Enter a number.';
      return errs;
    }
    if (!password) errs.password = mode === 'recover' ? 'Choose a new password.' : 'Enter your password.';
    else if (mode !== 'login' && password.length < PASSWORD_MIN) errs.password = `At least ${PASSWORD_MIN} characters.`;
    if (mode !== 'login' && password && password !== confirm) errs.confirm = 'The two passwords do not match.';
    if (view === 'key' && recoveryKey.replace(/[\s-]/g, '').length !== 20) errs.recoveryKey = 'The key has 20 letters and numbers.';
    return errs;
  }

  async function finish(user) {
    await auth.enter(user);
    navigate(next, { replace: true });
  }

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const errs = validate();
    setFieldErrors(errs);
    if (Object.keys(errs).length) { setError(''); return; }
    setError('');
    setBusy(true);
    const u = username.trim();
    const send = {
      login: () => login(u, password, remember),
      register: () => register(customerId, u, password, displayName.trim()),
      check: () => resetCheck(u, customerId, displayCount.trim()),
      newpw: () => resetFinish(resetToken, password),
      key: () => recoverAccount(u, recoveryKey, password),
    };
    const res = await send[view]();
    setBusy(false);
    if (!res.ok) {
      setError(res.error);
      if (res.reason === 'reset-expired') { setResetToken(''); setPassword(''); setConfirm(''); }
      return;
    }
    if (view === 'check') { setResetToken(res.resetToken); return; }
    setPassword('');
    setConfirm('');
    if (view === 'register') setCreated({ customerId: res.customerId, user: res.user });
    else if (res.recoveryKey) setNewKey({ key: res.recoveryKey, user: res.user });
    else await finish(res.user);
  }

  const fieldError = (name) => fieldErrors[name] && <span className="form-error" id={`${name}-err`}>{fieldErrors[name]}</span>;
  const [title, subtitle] = TITLES[view];
  const pwType = showPassword ? 'text' : 'password';

  const customerIdField = (
    <div className="form-group">
      <label className="form-label" htmlFor="auth-customer-id">Customer ID</label>
      <input id="auth-customer-id" className="form-input auth-input" required value={customerId} maxLength={40}
        autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} style={{ fontFamily: 'var(--font-mono)' }}
        autoFocus={view === 'register' && !customerId} aria-invalid={Boolean(fieldErrors.customerId)}
        aria-describedby={fieldErrors.customerId ? 'customerId-err' : undefined} onChange={(e) => setCustomerId(e.target.value)} />
      {fieldError('customerId')}
      {view === 'register' && !fieldErrors.customerId && <span className="form-hint">You get this ID from N-Signage. No ID yet? Contact us.</span>}
    </div>
  );

  let panel;
  if (created) {
    panel = (
      <div className="auth-form">
        <div>
          <h1 className="auth-title">Your account is ready</h1>
          <p className="auth-subtitle">Username: <strong>{created.user.username}</strong></p>
        </div>
        <div className="recovery-key" aria-label="Customer ID">{created.customerId}</div>
        <p className="auth-subtitle" style={{ margin: 0 }}>
          Keep this customer ID private and safe. If you forget your password, you need it to choose a new one.
        </p>
        <CopyButton text={created.customerId} label="Copy customer ID" className="btn btn-secondary" />
        <button type="button" className="btn btn-primary btn-lg auth-submit" onClick={() => finish(created.user)}>Go to my dashboard</button>
      </div>
    );
  } else if (newKey) {
    panel = (
      <div className="auth-form">
        <div className="alert alert-success" style={{ fontSize: 'var(--text-xs)' }}>
          <CheckCircle2 size={14} className="alert-icon" />
          <span>Your password was changed and all other sessions were signed out. The key you used no longer works.</span>
        </div>
        <RecoveryKeyNotice recoveryKey={newKey.key} username={newKey.user.username}
          doneLabel="I have saved it, go to my dashboard" onDone={() => finish(newKey.user)} />
      </div>
    );
  } else if (mode === 'register' && !registrationOpen) {
    panel = (
      <div className="auth-form">
        <h1 className="auth-title" id="auth-title">Accounts are created by N-Signage</h1>
        <p className="auth-subtitle">Please contact N-Signage to get your username and a one-time key to choose your own password.</p>
        <Link className="btn btn-primary btn-lg auth-submit" to="/login"><LogIn size={16} /> Back to sign in</Link>
      </div>
    );
  } else {
    panel = (
      <form className="auth-form" onSubmit={submit} noValidate aria-labelledby="auth-title">
        <div>
          {(view === 'check' || view === 'newpw') && <p className="auth-steps">Step {view === 'check' ? 1 : 2} of 2</p>}
          <h1 className="auth-title" id="auth-title">{title}</h1>
          <p className="auth-subtitle">{subtitle}</p>
        </div>

        {notice && mode === 'login' && !error && (
          <div className="alert alert-info" role="status" style={{ fontSize: 'var(--text-xs)' }}>
            <Info size={14} className="alert-icon" /><span>{notice}</span>
          </div>
        )}

        {view === 'register' && customerIdField}

        {view === 'newpw' ? <input type="text" autoComplete="username" value={username} readOnly hidden /> : (
        <div className="form-group">
          <label className="form-label" htmlFor="auth-username">Username</label>
          <input id="auth-username" className="form-input auth-input" required value={username} maxLength={32}
            autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus={view !== 'register' || Boolean(customerId)}
            aria-invalid={Boolean(fieldErrors.username)} aria-describedby={fieldErrors.username ? 'username-err' : undefined}
            onChange={(e) => setUsername(e.target.value)} />
          {fieldError('username')}
          {mode === 'register' && !fieldErrors.username && <span className="form-hint">3–32 characters: letters, numbers, ".", "_" or "-". Not case-sensitive.</span>}
        </div>
        )}

        {view === 'check' && (
          <>
            {customerIdField}
            <div className="form-group">
              <label className="form-label" htmlFor="auth-count">How many displays are registered in your account?</label>
              <input id="auth-count" className="form-input auth-input" required inputMode="numeric" value={displayCount} maxLength={4}
                autoComplete="off" aria-invalid={Boolean(fieldErrors.displayCount)} onChange={(e) => setDisplayCount(e.target.value)} />
              {fieldError('displayCount')}
              {!fieldErrors.displayCount && <span className="form-hint">Count every display on your Devices page. No displays yet? Enter 0. You have 3 tries in 24 hours. Not sure? Contact N-Signage.</span>}
            </div>
          </>
        )}

        {mode === 'register' && (
          <div className="form-group">
            <label className="form-label" htmlFor="auth-name">Business or display name (optional)</label>
            <input id="auth-name" className="form-input auth-input" value={displayName} maxLength={80}
              autoComplete="organization" onChange={(e) => setDisplayName(e.target.value)} />
          </div>
        )}

        {view === 'key' && (
          <div className="form-group">
            <label className="form-label" htmlFor="auth-recovery">One-time key or recovery key</label>
            <input id="auth-recovery" className="form-input auth-input" required value={recoveryKey} maxLength={40}
              placeholder="XXXX-XXXX-XXXX-XXXX-XXXX" autoComplete="off" autoCapitalize="characters" spellCheck={false}
              aria-invalid={Boolean(fieldErrors.recoveryKey)} style={{ fontFamily: 'var(--font-mono)' }}
              onChange={(e) => setRecoveryKey(e.target.value)} />
            {fieldError('recoveryKey')}
            {!fieldErrors.recoveryKey && <span className="form-hint">No key? Use your customer ID instead, or contact N-Signage.</span>}
          </div>
        )}

        {view !== 'check' && (
        <div className="form-group">
          <div className="auth-label-row">
            <label className="form-label" htmlFor="auth-password">{mode === 'recover' ? 'New password' : 'Password'}</label>
            {mode === 'login' && <Link className="auth-inline-link" to="/forgot-password">Forgot password?</Link>}
          </div>
          <div style={{ position: 'relative' }}>
            <input id="auth-password" className="form-input auth-input" type={pwType} required value={password}
              maxLength={128} style={{ paddingRight: 44 }}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              aria-invalid={Boolean(fieldErrors.password)} aria-describedby={fieldErrors.password ? 'password-err' : undefined}
              onChange={(e) => setPassword(e.target.value)} />
            <button type="button" className="btn btn-ghost btn-icon btn-sm auth-eye" onClick={() => setShowPassword((s) => !s)}
              aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword}>
              {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
          {fieldError('password')}
          {mode !== 'login' && (
            <ul className="pw-rules">
              <li className={password.length >= PASSWORD_MIN ? 'ok' : ''}>At least {PASSWORD_MIN} characters</li>
              <li className={password && (!username.trim() || !password.toLowerCase().includes(username.trim().toLowerCase())) ? 'ok' : ''}>Does not contain your username</li>
              <li>A short sentence is easy to remember and hard to guess</li>
            </ul>
          )}
        </div>
        )}

        {view !== 'login' && view !== 'check' && (
          <div className="form-group">
            <label className="form-label" htmlFor="auth-confirm">Confirm password</label>
            <input id="auth-confirm" className="form-input auth-input" type={pwType} required value={confirm} maxLength={128}
              autoComplete="new-password" aria-invalid={Boolean(fieldErrors.confirm)} onChange={(e) => setConfirm(e.target.value)} />
            {fieldError('confirm')}
          </div>
        )}

        {mode === 'login' && (
          <label className="auth-remember">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span>Keep me signed in for 30 days <small>(only on your own device)</small></span>
          </label>
        )}

        {error && (
          <div className="alert alert-danger" role="alert" style={{ fontSize: 'var(--text-xs)' }}>
            <AlertTriangle size={14} className="alert-icon" />
            <span>{error}</span>
          </div>
        )}

        <button type="submit" className="btn btn-primary btn-lg auth-submit" disabled={busy}>
          {busy ? <Loader2 size={16} style={{ animation: 'spin 0.8s linear infinite' }} />
            : mode === 'login' ? <LogIn size={16} /> : mode === 'register' ? <UserPlus size={16} /> : <KeyRound size={16} />}
          {busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : mode === 'register' ? 'Create account' : view === 'check' ? 'Continue' : 'Set new password'}
        </button>

        <div className="auth-switch">
          {mode === 'login' && registrationOpen && (
            <span>Have a customer ID? <Link to={`/register${params.get('next') ? `?next=${encodeURIComponent(next)}` : ''}`}>Create an account</Link></span>
          )}
          {mode === 'login' && !registrationOpen && <span>Need an account? Contact N-Signage support.</span>}
          {mode === 'register' && <span>Already have an account? <Link to="/login">Sign in</Link></span>}
          {mode === 'recover' && (
            <p style={{ marginBottom: 10 }}>
              <button type="button" className="auth-link-btn" onClick={() => { setUseKey((k) => !k); setResetToken(''); setError(''); setFieldErrors({}); setPassword(''); setConfirm(''); }}>
                {useKey ? 'Use my customer ID instead' : 'I have a one-time key'}
              </button>
            </p>
          )}
          {mode === 'recover' && <span>Remembered it? <Link to="/login">Back to sign in</Link></span>}
        </div>
      </form>
    );
  }

  return (
    <div className="auth-split">
      <BrandPanel />
      <main className="auth-panel">
        <img src={logo} alt="N-Sinages" className="auth-panel-logo" />
        {panel}
        <footer className="auth-footer">© {new Date().getFullYear()} N-Sinages · Digital Signage Solution</footer>
      </main>
    </div>
  );
}
