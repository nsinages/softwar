// =============================================
// N Signage — Admin dashboard: customer IDs and customer accounts
//
// The server decides who may see this (/api/admin checks the admin role on every request);
// this page is only the screen. It never shows passwords or a customer's media.
// =============================================
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, Ban, CheckCircle2, Clock, KeyRound, Loader2, Plus, RotateCw, Search, Users, UserCheck, X,
} from 'lucide-react';
import { getOverview, createCustomerId, cancelCustomerId, setCustomersActive, resetCustomerLogin } from '../api/adminApi';
import { CUSTOMER_ID_RX, plainCode } from '../api/authApi';
import ConfirmModal from '../components/ConfirmModal';
import CopyButton from '../components/CopyButton';

const STATUS = {
  active: ['Active', 'badge-success'],
  unused: ['Not used yet', 'badge-info'],
  disabled: ['Disabled', 'badge-danger'],
  cancelled: ['Cancelled', 'badge-neutral'],
  deleted: ['Deleted', 'badge-neutral'],
};
const FILTERS = [
  ['all', 'All', (c) => c.status !== 'cancelled'],
  ['active', 'Active', (c) => c.status === 'active'],
  ['unused', 'Not used yet', (c) => c.status === 'unused'],
  ['empty', 'No displays', (c) => c.status === 'active' && c.displays === 0],
  ['disabled', 'Disabled', (c) => c.status === 'disabled'],
  ['cancelled', 'Cancelled', (c) => c.status === 'cancelled'],
];
const EVENT_TEXT = {
  'account-created': 'created an account',
  'password-reset': 'changed a forgotten password with the customer ID',
  'password-recovered': 'changed a forgotten password with a one-time key',
  'reset-failed': 'wrong answer on "Forgot password?"',
  'reset-locked': 'password reset locked for 24 hours (3 wrong tries)',
  'admin-disable': 'account disabled',
  'admin-enable': 'account enabled',
  'admin-reset-login': 'one-time key issued',
  'admin-create-id': 'customer ID created',
  'admin-cancel-id': 'customer ID cancelled',
};
const WARN_EVENTS = new Set(['reset-failed', 'reset-locked']);
const PAGE = 50;
const MAX_BULK = 500; // the server's limit for one request

const day = (at) => (at ? new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const time = (at) => new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
// After "#": browsers never send this part to a server, so the ID stays out of access logs
const inviteText = (c) => `Your N-Signage customer ID: ${c.customerId}\nCreate your account: ${window.location.origin}/register#id=${c.customerId}\nKeep this ID private. You need it if you forget your password.`;

function Dialog({ title, icon: Icon, onClose, busy, children }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, busy]);
  return (
    <div className="modal-overlay">
      <div className="modal" style={{ maxWidth: 460 }} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-header">
          <div className="modal-title"><Icon size={18} style={{ color: 'var(--accent)' }} /> <span>{title}</span></div>
          <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={onClose} disabled={busy} aria-label="Close dialog"><X size={16} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

function CreateDialog({ onClose, onCreated }) {
  const [name, setName] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState(null);

  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    if (!CUSTOMER_ID_RX.test(plainCode(customerId))) { setError('The customer ID needs 6 to 24 letters and numbers. You can use "-" between them.'); return; }
    setBusy(true); setError('');
    const r = await createCustomerId(customerId, name.trim());
    setBusy(false);
    if (!r.ok) { setError(r.error); return; }
    setMade(r.customer);
    onCreated(r.customer);
  }

  return (
    <Dialog title={made ? 'Customer ID created' : 'Create customer ID'} icon={Plus} onClose={onClose} busy={busy}>
      {made ? (
        <div className="admin-stack">
          <div className="recovery-key">{made.customerId}</div>
          <p className="form-hint">Give this ID{made.name ? <> to <strong>{made.name}</strong></> : ' to the customer'}. It creates one account and stays their ID for good. You can find it again in the list.</p>
          <div className="modal-footer" style={{ flexWrap: 'wrap' }}>
            <CopyButton text={made.customerId} label="Copy ID" className="btn btn-secondary" />
            <CopyButton text={inviteText(made)} label="Copy message for customer" className="btn btn-primary" />
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="admin-stack">
          <div className="form-group">
            <label className="form-label" htmlFor="cust-name">Customer or business name</label>
            <input id="cust-name" className="form-input" value={name} maxLength={80} autoFocus autoComplete="off" required
              placeholder="Ravi Stores" onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="cust-id">Customer ID</label>
            <input id="cust-id" className="form-input" value={customerId} maxLength={24} autoComplete="off" autoCapitalize="characters" spellCheck={false} required
              placeholder="RAVI-4827" style={{ fontFamily: 'var(--font-mono)' }} onChange={(e) => setCustomerId(e.target.value.toUpperCase())} />
            <span className="form-hint">6 to 24 letters and numbers, “-” is allowed. Make it hard to guess: avoid 000001, 000002 and so on.</span>
          </div>
          {error && <div className="alert alert-danger" role="alert"><AlertTriangle size={14} className="alert-icon" /><span>{error}</span></div>}
          <div className="modal-footer">
            <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={busy || !name.trim() || !customerId.trim()}>
              {busy ? <Loader2 size={14} className="admin-spin" /> : <Plus size={14} />} Create ID
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function KeyDialog({ info, onClose }) {
  return (
    <Dialog title="One-time key" icon={KeyRound} onClose={onClose}>
      <div className="admin-stack">
        <div className="recovery-key">{info.key}</div>
        <p className="form-hint">
          Shown <strong>only now</strong>. Give it to <strong>{info.username}</strong> by phone or in person. They open
          “Forgot password?”, choose “I have a one-time key”, then set a new password.
        </p>
        <div className="modal-footer">
          <CopyButton text={info.key} label="Copy key" className="btn btn-secondary" />
          <button type="button" className="btn btn-primary" onClick={onClose}>Done</button>
        </div>
      </div>
    </Dialog>
  );
}

function CustomerRow({ c, checked, onCheck, onAction }) {
  const [label, badge] = STATUS[c.status];
  const canSelect = c.status === 'active' || c.status === 'disabled';
  return (
    <li className="admin-row">
      <input type="checkbox" checked={checked} disabled={!canSelect} onChange={(e) => onCheck(c.userId, e.target.checked)}
        aria-label={`Select ${c.name || c.username || c.customerId}`} />
      <div className="admin-who">
        <strong>{c.name || c.username || 'No name'}</strong>
        <small>{c.username ? `Username: ${c.username}` : c.status === 'unused' ? 'Waiting for the customer to create the account' : 'No account'}</small>
      </div>
      <div className="admin-id">
        <code>{c.customerId}</code>
        <CopyButton text={c.customerId} iconOnly title="Copy customer ID" className="btn btn-ghost btn-icon btn-sm" />
      </div>
      <div className="admin-state"><span className={`badge ${badge}`}>{label}</span></div>
      <div className="admin-num">
        {c.userId ? <><strong>{c.displays}</strong> {c.displays === 1 ? 'display' : 'displays'}<small>{c.displays > 0 ? `${c.online} online` : ''}</small></> : '—'}
      </div>
      <div className="admin-date"><small>{c.userId ? 'Last sign-in' : 'Created'}</small>{day(c.userId ? c.lastLoginAt : c.createdAt)}</div>
      <div className="admin-actions">
        {c.status === 'unused' && (
          <>
            <CopyButton text={inviteText(c)} label="Copy message" />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onAction('cancel', c)}>Cancel ID</button>
          </>
        )}
        {c.status === 'active' && (
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => onAction('reset', c)}><KeyRound size={13} /> Reset login</button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onAction('disable', c)}>Disable</button>
          </>
        )}
        {c.status === 'disabled' && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onAction('enable', c)}><UserCheck size={13} /> Enable</button>
        )}
      </div>
    </li>
  );
}

export default function Admin() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [shown, setShown] = useState(PAGE);
  const [selected, setSelected] = useState(() => new Set());
  const [creating, setCreating] = useState(false);
  const [confirm, setConfirm] = useState(null); // { type, title, message, label, run }
  const [busy, setBusy] = useState(false);
  const [keyInfo, setKeyInfo] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    const r = await getOverview();
    setLoading(false);
    if (!r.ok) { setError(r.error); return; }
    setError('');
    setData(r);
  }, []);
  useEffect(() => { load(); }, [load]);

  const customers = useMemo(() => data?.customers || [], [data]);
  const count = useMemo(() => Object.fromEntries(FILTERS.map(([k, , f]) => [k, customers.filter(f).length])), [customers]);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const test = FILTERS.find(([k]) => k === filter)[2];
    return customers.filter((c) => test(c) && (!q || [c.name, c.username, c.customerId].some((v) => v?.toLowerCase().includes(q))));
  }, [customers, filter, query]);
  const selectable = rows.filter((c) => c.status === 'active' || c.status === 'disabled');
  // Only customers in the list now: a hidden selection must never be disabled by accident
  const chosen = selectable.filter((c) => selected.has(c.userId));
  const allChosen = selectable.length > 0 && chosen.length === selectable.length;

  const check = (userId, on) => setSelected((s) => { const n = new Set(s); if (on) n.add(userId); else n.delete(userId); return n; });
  const pick = (key) => { setFilter(key); setShown(PAGE); setSelected(new Set()); };

  async function setActive(list, active) {
    const ids = list.map((c) => c.userId);
    let changed = 0;
    for (let i = 0; i < ids.length; i += MAX_BULK) {
      const r = await setCustomersActive(ids.slice(i, i + MAX_BULK), active);
      if (!r.ok) return r;
      changed += r.changed;
    }
    setSelected(new Set());
    return { ok: true, notice: `${changed} ${changed === 1 ? 'account' : 'accounts'} ${active ? 'enabled' : 'disabled'}.` };
  }

  function ask(type, target) {
    const list = Array.isArray(target) ? target : [target];
    const who = list.length === 1 ? (list[0].name || list[0].username || list[0].customerId) : `${list.length} customers`;
    const dialogs = {
      cancel: {
        title: 'Cancel this customer ID?', label: 'Cancel ID',
        message: `${target.customerId} (${who}) can no longer be used to create an account.`,
        run: async () => { const r = await cancelCustomerId(target.id); return r.ok ? { ok: true, notice: 'Customer ID cancelled.' } : r; },
      },
      disable: {
        title: `Disable ${who}?`, label: 'Disable',
        message: 'They are signed out now and cannot sign in until you enable the account again. Their displays keep playing what they already have.',
        run: () => setActive(list, false),
      },
      enable: {
        title: `Enable ${who}?`, label: 'Enable', variant: 'primary', message: 'They can sign in again with their username and password.', run: () => setActive(list, true),
      },
      reset: {
        title: `Reset login for ${who}?`, label: 'Create one-time key', variant: 'primary',
        message: 'First make sure you are really talking to this customer, for example by calling the phone number you know. This signs them out everywhere and gives you a one-time key they use to choose a new password.',
        run: async () => { const r = await resetCustomerLogin(target.userId); if (r.ok) setKeyInfo(r); return r; },
      },
    };
    setNotice('');
    setConfirm(dialogs[type]);
  }

  async function runConfirm() {
    setBusy(true);
    const r = await confirm.run();
    setBusy(false);
    setConfirm(null);
    if (r.ok) { setError(''); setNotice(r.notice || ''); await load(); } else setError(r.error);
  }

  const toDisable = chosen.filter((c) => c.status === 'active');
  const toEnable = chosen.filter((c) => c.status === 'disabled');

  return (
    <div>
      <div className="page-header page-header-row">
        <div>
          <h1>Customers</h1>
          <p>Create a customer ID, give it to the customer, and they create their own account with it.</p>
        </div>
        <button type="button" className="btn btn-primary btn-lg" onClick={() => setCreating(true)}><Plus size={16} /> Create customer ID</button>
      </div>

      {error && (
        <div className="alert alert-danger admin-alert" role="alert">
          <AlertTriangle size={15} className="alert-icon" /><span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={load}><RotateCw size={13} /> Reload</button>
        </div>
      )}
      {notice && <div className="alert alert-success admin-alert" role="status"><CheckCircle2 size={15} className="alert-icon" /><span>{notice}</span></div>}

      {!data ? (
        loading && <div className="empty-state" aria-busy="true"><Loader2 size={22} className="admin-spin" /></div>
      ) : (
        <>
          <div className="stat-grid admin-stats">
            {[['Active customers', count.active, Users, 'success'], ['IDs not used yet', count.unused, Clock, 'info'],
              ['Displays', customers.reduce((n, c) => n + c.displays, 0), CheckCircle2, 'accent'], ['Disabled', count.disabled, Ban, 'danger']]
              .map(([label, value, Icon, tone]) => (
                <div className={`stat-card ${tone}`} key={label}>
                  <div className="stat-content"><div className="stat-label">{label}</div><div className="stat-value">{value}</div></div>
                  <div className="stat-icon-wrapper"><Icon size={20} aria-hidden="true" /></div>
                </div>
              ))}
          </div>

          <div className="admin-tools">
            <div className="search-box">
              <Search size={16} className="search-icon" aria-hidden="true" />
              <input className="form-input" type="search" placeholder="Search name, username or ID" aria-label="Search customers"
                value={query} onChange={(e) => { setQuery(e.target.value); setShown(PAGE); }} />
            </div>
            <div className="admin-filters" role="group" aria-label="Filter">
              {FILTERS.map(([key, label]) => (
                <button type="button" key={key} className={`admin-chip ${filter === key ? 'active' : ''}`} aria-pressed={filter === key} onClick={() => pick(key)}>
                  {label} <span>{count[key]}</span>
                </button>
              ))}
            </div>
          </div>
          {filter === 'empty' && (
            <p className="form-hint" style={{ marginBottom: 'var(--space-3)' }}>
              These accounts have no display. Accounts made by bots usually look like this, but a new customer can too. Check before disabling.
            </p>
          )}

          {selectable.length > 0 && (
            <div className="admin-bulk">
              <label><input type="checkbox" checked={allChosen}
                onChange={(e) => setSelected(new Set(e.target.checked ? selectable.map((c) => c.userId) : []))} />
                {chosen.length ? `${chosen.length} selected` : `Select all ${selectable.length}`}</label>
              {toDisable.length > 0 && <button type="button" className="btn btn-danger btn-sm" onClick={() => ask('disable', toDisable)}><Ban size={13} /> Disable {toDisable.length}</button>}
              {toEnable.length > 0 && <button type="button" className="btn btn-secondary btn-sm" onClick={() => ask('enable', toEnable)}><UserCheck size={13} /> Enable {toEnable.length}</button>}
            </div>
          )}

          {rows.length ? (
            <ul className="admin-list">
              {rows.slice(0, shown).map((c) => <CustomerRow key={c.id} c={c} checked={selected.has(c.userId)} onCheck={check} onAction={ask} />)}
            </ul>
          ) : (
            <div className="empty-state">
              <h3>{customers.length ? 'No customers match' : 'No customers yet'}</h3>
              <p>{customers.length ? 'Try another search or filter.' : 'Create the first customer ID to get started.'}</p>
            </div>
          )}
          {rows.length > shown && (
            <button type="button" className="btn btn-secondary admin-more" onClick={() => setShown((n) => n + PAGE)}>Show more ({rows.length - shown})</button>
          )}
          {data.truncated && <p className="form-hint">Only the newest {customers.length} customers are listed.</p>}

          <section className="card admin-activity">
            <div className="card-header"><div className="card-title"><Clock size={18} style={{ color: 'var(--accent)' }} /><span>Recent activity</span></div></div>
            {data.activity.length ? (
              <ul>
                {data.activity.map((e) => (
                  <li key={e.id} className={WARN_EVENTS.has(e.event) ? 'warn' : ''}>
                    <time dateTime={new Date(e.at).toISOString()}>{time(e.at)}</time>
                    <span><strong>{e.username || e.customerId || ''}</strong> {EVENT_TEXT[e.event] || e.event}{e.admin ? ` by ${e.admin}` : ''}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="form-hint">Nothing yet.</p>}
          </section>
        </>
      )}

      {creating && (
        <CreateDialog onClose={() => setCreating(false)}
          onCreated={() => { setNotice(''); pick('all'); setQuery(''); load(); }} />
      )}
      {keyInfo && <KeyDialog info={keyInfo} onClose={() => setKeyInfo(null)} />}
      <ConfirmModal isOpen={Boolean(confirm)} onClose={() => setConfirm(null)} onConfirm={runConfirm} isLoading={busy}
        title={confirm?.title} message={confirm?.message} confirmLabel={confirm?.label} variant={confirm?.variant || 'danger'} />
    </div>
  );
}
