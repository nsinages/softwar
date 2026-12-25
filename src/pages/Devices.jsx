// =============================================
// N Signage — Devices Page
// =============================================
import React, { useState, useMemo, useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Plus,
  Search,
  RotateCw,
  Pencil,
  Trash2,
  Tv,
  Loader2,
  X,
  Tag,
  AlertTriangle,
  CheckCircle2,
} from 'lucide-react';
import { getDevices, saveDevice, updateDevice, deleteDevice, DEVICES_CHANGED_EVENT } from '../data/store';
import { getPiStatus } from '../api/piApi';
import { isCloudMode, isCloudDevice, cloudRename, cloudRemove, syncCloudDevices } from '../api/cloudApi';
import { checkUploadRoute } from '../api/p2pUpload';
import { usePiStatus } from '../hooks/usePiStatus';
import { deviceState, statusCounts, lanState } from '../utils/deviceStatus';
import CloudAddDevice from '../components/CloudAddDevice';
import LegacyDevicesPanel from '../components/LegacyDevicesPanel';
import StatusBadge from '../components/StatusBadge';
import ConfirmModal from '../components/ConfirmModal';
import PiDiscoveryPanel from '../components/PiDiscoveryPanel';
import { OrientationBadge, OrientationPicker, StorageMeter } from '../components/DeviceDisplayInfo';
import { orientationOf, ORIENTATION_HINT, deviceName } from '../utils/deviceDisplay';
import { isValidPiName, piNameMatch, PI_NAME_HINT } from '../../shared/piName';

const EMPTY_FORM = {
  deviceId: '',
  nickName: '',
  location: '',
  ip: '',
  orientation: 'landscape',
};

// Strict IPv4 check (the Pi Name rule is shared/piName.js, same as the discovery helper)
const IPV4_RX = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

const sameUser = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

export default function Devices() {
  const location = useLocation();
  const navigate = useNavigate();
  const [devices, setDevices] = useState(() => getDevices());
  const [showForm, setShowForm] = useState(false);
  const [editId, setEditId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [errors, setErrors] = useState({});
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [testResults, setTestResults] = useState({});
  // One status rule for every page: the shared poller (heartbeat + same-Wi-Fi check), plus Test results
  const { statusMap } = usePiStatus();
  const statusView = useMemo(() => ({ ...statusMap, ...testResults }), [statusMap, testResults]);
  const counts = statusCounts(devices, statusView);
  const [testingId, setTestingId] = useState(null);
  const [searchQ, setSearchQ] = useState('');
  const [discovered, setDiscovered] = useState(null); // Pi verified by Find IP
  const [manualIp, setManualIp] = useState(false);     // local dashboard: "Enter IP manually" → Connect
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [pageError, setPageError] = useState('');
  const formSession = useRef(0);

  const cloud = isCloudMode();
  const reload = () => setDevices(getDevices());

  // Cloud mode: the list is the Pis registered to the customer account
  useEffect(() => {
    const onChange = () => setDevices(getDevices());
    window.addEventListener(DEVICES_CHANGED_EVENT, onChange);
    if (cloud) {
      syncCloudDevices(); // failures are shown once, in the app-wide banner
    }
    return () => window.removeEventListener(DEVICES_CHANGED_EVENT, onChange);
  }, [cloud]);

  // Handle navigation state (e.g. from dashboard or direct route)
  useEffect(() => {
    if (location.state?.openAdd) {
      openAdd();
    }
    if (location.state?.editId) {
      const d = devices.find(x => x.id === location.state.editId);
      if (d) openEdit(d);
    }
    if (location.state?.deleteId) {
      const d = devices.find(x => x.id === location.state.deleteId);
      if (d) setDeleteTarget(d);
    }
    // Consume the one-shot navigation state so a page refresh does not re-open it
    if (location.state) navigate(location.pathname, { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state]);

  function openEdit(device) {
    setEditId(device.id);
    setDiscovered(null);
    setFormError('');
    setSubmitting(false);
    formSession.current += 1;
    setForm({
      deviceId: device.deviceId || '',
      nickName: device.nickName || '',
      location: device.location || '',
      ip: device.ip || '',
      orientation: orientationOf(device),
    });
    setErrors({});
    setShowForm(true);
  }

  function openAdd() {
    setEditId(null);
    setDiscovered(null);
    setFormError('');
    setSubmitting(false);
    formSession.current += 1;
    setForm(EMPTY_FORM);
    setErrors({});
    setShowForm(true);
  }

  function closeForm() {
    formSession.current += 1; // abandon any Add Device verification in flight
    setShowForm(false);
    setEditId(null);
    setForm(EMPTY_FORM);
    setErrors({});
    setDiscovered(null);
    setManualIp(false);
    setSubmitting(false);
    setFormError('');
  }

  function validate() {
    const e = {};
    if (cloud) {
      if (form.nickName.trim().length > 64) e.nickName = 'Name must be 64 characters or fewer';
      if (form.location.trim().length > 80) e.location = 'Location must be 80 characters or fewer';
      return e;
    }
    if (!form.deviceId.trim()) e.deviceId = 'Signage Name is required';
    else if (!isValidPiName(form.deviceId))
      e.deviceId = PI_NAME_HINT;

    if (form.nickName.trim().length > 64) e.nickName = 'Nickname must be 64 characters or fewer';

    if (!form.ip.trim()) e.ip = editId || manualIp ? 'IP address is required' : 'Click "Find IP" to detect the display\'s IP address.';
    else if (!IPV4_RX.test(form.ip.trim()))
      e.ip = 'Enter a valid IPv4 address (e.g. 10.10.40.94)';
    else if (getDevices().some(d => d.id !== editId && d.ip?.trim() === form.ip.trim()))
      e.ip = 'Another device is already registered with this IP address';
    return e;
  }

  // Add Device: the IP comes from Find IP (UDP broadcast / mDNS). Confirm the
  // Pi at that IP is reachable and is the Pi that Find IP found for this Pi
  // Name (username or hostname) before using the existing registration (saveDevice).
  async function registerNewDevice() {
    const piName = form.deviceId.trim();
    const ip = form.ip.trim();
    const session = formSession.current;
    const current = getDevices();

    const sameIp = current.find(d => d.ip?.trim() === ip);
    if (sameIp) {
      setFormError(`A device with IP ${ip} is already registered (${sameIp.nickName || sameIp.deviceId}).`);
      return;
    }

    setSubmitting(true);
    setFormError('');

    const status = await getPiStatus({ ip });
    if (session !== formSession.current) return; // form was closed meanwhile

    if (!status.ok) {
      setSubmitting(false);
      setFormError(`Could not reach the display at ${ip}. Check that it is powered on, on the same Wi-Fi, and that the IP address is correct. (${status.error})`);
      return;
    }

    // Identity must come from the Pi itself: the Find IP reply for this exact IP,
    // and, when the Pi reports them, the same username and device id in /api/status.
    // Manual IP: the Pi at that address must report a username or hostname that
    // matches the Pi Name; an IP address alone is never accepted.
    const reported = status.data?.pi_username;
    const reportedId = status.data?.device_id;
    if (manualIp) {
      const nameOk = piNameMatch(piName, { username: reported, hostname: status.data?.hostname });
      if (!nameOk) {
        setSubmitting(false);
        setFormError(reported || status.data?.hostname
          ? `The display at ${ip} is "${status.data?.hostname || reported}", not "${piName}". Check the Signage Name or the IP address.`
          : `The device at ${ip} did not report its name, so it cannot be confirmed as "${piName}". Use Find IP, or update the N-Signage software on the display.`);
        return;
      }
      setDiscovered({ ip, username: reported, hostname: status.data?.hostname, deviceId: reportedId, method: 'manual' });
    }
    const found = manualIp ? { ip, username: reported, hostname: status.data?.hostname, deviceId: reportedId } : discovered;
    const verifiedByDiscovery = Boolean(found && found.ip === ip && piNameMatch(piName, found));
    const mismatch = verifiedByDiscovery && (
      (reported && !sameUser(reported, found.username))
      || (reportedId && found.deviceId && reportedId !== found.deviceId));
    if (!verifiedByDiscovery || mismatch) {
      setSubmitting(false);
      setFormError(
        !verifiedByDiscovery
          ? `Click "Find IP" to find the display named "${piName}" first.`
          : `The display now answering at ${ip} is not the one Find IP found. Click "Find IP" again.`
      );
      return;
    }

    const piDeviceId = status.data?.device_id || (verifiedByDiscovery ? found.deviceId : undefined);
    const sameHardware = piDeviceId && current.find(d => d.piDeviceId === piDeviceId);
    if (sameHardware) {
      setSubmitting(false);
      setFormError(`This display is already registered as "${sameHardware.nickName || sameHardware.deviceId}" (${sameHardware.ip}). Edit that device to change its IP address.`);
      return;
    }

    const hostname = status.data?.hostname || (verifiedByDiscovery ? found.hostname : undefined);
    const saved = saveDevice({
      deviceId: reported || found.username,
      nickName: form.nickName.trim(),
      ip,
      ...(hostname && { hostname }),
      ...(piDeviceId && { piDeviceId }),
    });
    reload();
    closeForm();
    setSuccessMsg(`${saved.nickName || saved.deviceId} (${saved.ip}) was added successfully.`);
  }

  function handleSubmit(e) {
    e.preventDefault();
    if (submitting) return;
    const errs = validate();
    if (Object.keys(errs).length > 0) {
      setErrors(errs);
      return;
    }
    setErrors({});
    if (editId && cloud) {
      const device = getDevices().find(d => d.id === editId);
      setSubmitting(true);
      setFormError('');
      cloudRename(device, { name: form.nickName.trim(), location: form.location.trim(), ip: form.ip.trim(), orientation: form.orientation }).then(res => {
        setSubmitting(false);
        if (!res.ok) { setFormError(res.error); return; }
        reload();
        closeForm();
      });
      return;
    }
    if (editId) {
      updateDevice(editId, {
        deviceId: form.deviceId.trim(),
        nickName: form.nickName.trim(),
        ip: form.ip.trim(),
      });
    } else {
      registerNewDevice();
      return;
    }
    reload();
    closeForm();
  }

  async function handleDelete() {
    if (!deleteTarget) return;
    setDeleteLoading(true);
    if (cloud) {
      const res = await cloudRemove(deleteTarget);
      setDeleteLoading(false);
      setDeleteTarget(null);
      setPageError(res.ok ? '' : res.error);
      reload();
      return;
    }
    setTimeout(() => {
      deleteDevice(deleteTarget.id);
      reload();
      setDeleteTarget(null);
      setDeleteLoading(false);
    }, 250);
  }

  async function handleTest(device) {
    setTestingId(device.id);
    setTestResults(r => ({ ...r, [device.id]: null }));
    // Cloud displays: online = the Pi's cloud heartbeat; plus how files can reach it from here
    // (same Wi-Fi, or WebRTC from any network)
    const [result, upload] = await Promise.all([
      getPiStatus(device),
      isCloudDevice(device) ? checkUploadRoute(device).catch(() => null) : null,
    ]);
    setTestResults(r => ({ ...r, [device.id]: upload ? { ...result, upload } : result }));
    setTestingId(null);
  }

  const filtered = useMemo(() => {
    if (!searchQ.trim()) return devices;
    const q = searchQ.toLowerCase();
    return devices.filter(
      d =>
        d.deviceId?.toLowerCase().includes(q) ||
        d.nickName?.toLowerCase().includes(q) ||
        d.hostname?.toLowerCase().includes(q) ||
        d.location?.toLowerCase().includes(q) ||
        d.ip?.includes(q)
    );
  }, [devices, searchQ]);

  return (
    <div>
      {/* Page Header */}
      <div className="page-header">
        <div className="page-header-row">
          <div>
            <h1>Devices</h1>
            <p>Manage and monitor your signage displays</p>
          </div>
          <button className="btn btn-primary" onClick={openAdd}>
            <Plus size={15} />
            <span>Add Device</span>
          </button>
        </div>
      </div>

      {successMsg && (
        <div className="alert alert-success" style={{ marginBottom: 'var(--space-4)' }}>
          <CheckCircle2 size={15} className="alert-icon" />
          <span style={{ flex: 1 }}>{successMsg}</span>
          <button
            className="btn btn-ghost btn-icon btn-sm"
            onClick={() => setSuccessMsg('')}
            aria-label="Dismiss"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {pageError && (
        <div className="alert alert-danger" style={{ marginBottom: 'var(--space-4)' }}>
          <AlertTriangle size={15} className="alert-icon" />
          <span style={{ flex: 1 }}>{pageError}</span>
          <button className="btn btn-ghost btn-icon btn-sm" onClick={() => setPageError('')} aria-label="Dismiss">
            <X size={13} />
          </button>
        </div>
      )}

      {cloud && <LegacyDevicesPanel onLinked={reload} />}

      {/* Filter and Stats Toolbar */}
      <div
        className={devices.length <= 5 ? 'hide-phone' : undefined}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 'var(--space-4)',
          marginBottom: 'var(--space-5)',
          flexWrap: 'wrap',
        }}
      >
        <div className={`search-box ${devices.length <= 5 ? 'hide-phone' : ''}`} style={{ width: 320, maxWidth: '100%' }}>
          <Search size={15} className="search-icon" />
          <input
            className="form-input"
            type="text"
            placeholder="Search by ID, nickname, IP…"
            value={searchQ}
            onChange={e => setSearchQ(e.target.value)}
          />
          {searchQ && (
            <button
              onClick={() => setSearchQ('')}
              className="btn btn-ghost btn-icon btn-sm"
              style={{ position: 'absolute', right: 6 }}
              aria-label="Clear search"
            >
              <X size={13} />
            </button>
          )}
        </div>

        {/* Quick Stats Pills */}
        <div className="hide-phone" style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
          <div
            style={{
              padding: '6px 14px',
              background: 'var(--bg-card)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-full)',
              fontSize: 'var(--text-xs)',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <span style={{ color: 'var(--text-muted)' }}>Total:</span>
            <strong style={{ color: 'var(--text-primary)' }}>{devices.length}</strong>
          </div>

          <div
            style={{
              padding: '6px 14px',
              background: 'var(--bg-card)',
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-full)',
              fontSize: 'var(--text-xs)',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <span style={{ color: 'var(--text-muted)' }}>Tested:</span>
            <strong style={{ color: 'var(--text-primary)' }}>{Object.keys(testResults).length}</strong>
          </div>

          <div
            style={{
              padding: '6px 14px',
              background: 'var(--bg-card)',
              border: '1px solid rgba(16, 185, 129, 0.2)',
              borderRadius: 'var(--radius-full)',
              fontSize: 'var(--text-xs)',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <span className="dot dot-online" style={{ width: 6, height: 6 }} />
            <span style={{ color: 'var(--text-muted)' }}>Online:</span>
            <strong style={{ color: 'var(--success)' }}>
              {counts.online}
            </strong>
          </div>

          <div
            style={{
              padding: '6px 14px',
              background: 'var(--bg-card)',
              border: '1px solid rgba(239, 68, 68, 0.2)',
              borderRadius: 'var(--radius-full)',
              fontSize: 'var(--text-xs)',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <span className="dot dot-offline" style={{ width: 6, height: 6 }} />
            <span style={{ color: 'var(--text-muted)' }}>Offline:</span>
            <strong style={{ color: 'var(--danger)' }}>
              {counts.offline}
            </strong>
          </div>
        </div>
      </div>

      {/* Device Table */}
      {filtered.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon">
            <Tv size={26} />
          </div>
          <h3>{searchQ ? 'No Devices Found' : 'No Devices Configured'}</h3>
          <p>
            {searchQ
              ? `No devices matched "${searchQ}". Try searching with a different keyword.`
              : 'Add your first display to start controlling digital displays.'}
          </p>
          {!searchQ && (
            <button className="btn btn-primary" onClick={openAdd} style={{ marginTop: 'var(--space-2)' }}>
              <Plus size={15} /> Add Device
            </button>
          )}
        </div>
      ) : (
        <div className="table-container">
          <table className="phone-cards">
            <thead>
              <tr>
                <th style={{ width: '20%' }}>Device</th>
                <th style={{ width: '14%' }}>Nickname</th>
                <th style={{ width: '15%' }}>IP Address</th>
                <th style={{ width: '15%' }}>Status</th>
                <th style={{ width: '18%' }}>Storage</th>
                <th style={{ width: '18%', textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(device => {
                const testResult = testResults[device.id];
                const isTesting = testingId === device.id;
                // Same rule as the Dashboard and the sidebar (utils/deviceStatus.js): cloud displays are
                // online while their authenticated heartbeat is fresh, whatever this browser can reach.
                const status = isTesting ? 'checking' : deviceState(device, statusView);
                const lan = cloud && device.registration !== 'saved' ? lanState(device, statusView[device.id]) : 'unknown';

                return (
                  <tr key={device.id}>
                    <td data-label="Display">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <div
                          style={{
                            width: 32,
                            height: 32,
                            borderRadius: 'var(--radius-sm)',
                            background: 'var(--bg-elevated)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            color: 'var(--accent)',
                            flexShrink: 0,
                          }}
                        >
                          <Tv size={16} />
                        </div>
                        <div>
                          <div style={{ fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)' }}>
                            {deviceName(device)}
                          </div>
                          {(device.hostname || device.location) && (
                            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                              {[device.hostname, device.location].filter(Boolean).join(' · ')}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>

                    <td data-label="Nickname">
                      {device.nickName ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: 'var(--text-secondary)' }}>
                          <Tag size={12} style={{ color: 'var(--text-muted)' }} />
                          <span>{device.nickName}</span>
                        </div>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>

                    <td data-label="IP address">
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span className="ip-chip">{device.ip}</span>
                        {testResult?.latency && (
                          <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                            {testResult.latency}ms
                          </span>
                        )}
                      </div>
                    </td>

                    <td data-label="Status">
                      <StatusBadge status={status} />
                      {testResult && lan !== 'unknown' && (
                        <div style={{ fontSize: '11px', marginTop: 3, color: 'var(--text-muted)' }}>
                          {lan === 'reachable' ? 'Reachable on this Wi-Fi' : status === 'online' ? 'Not on this Wi-Fi (connected through the internet)' : 'Not reachable on this Wi-Fi'}
                        </div>
                      )}
                      {testResult?.upload && (
                        <div
                          style={{ fontSize: '11px', marginTop: 3, maxWidth: 220, color: testResult.upload.ready ? 'var(--success)' : 'var(--warning)' }}
                          title={testResult.upload.message || ''}
                        >
                          {testResult.upload.ready
                            ? (testResult.upload.p2p && testResult.upload.lan ? 'Upload ready: same Wi-Fi or any network'
                              : testResult.upload.p2p ? 'Upload ready from any network'
                              : testResult.upload.lan ? 'Upload ready on the same Wi-Fi' : 'Secure upload ready')
                            : testResult.upload.message}
                        </div>
                      )}
                      {testResult?.ok && testResult.data?.current_media && (
                        <div
                          style={{
                            fontSize: '11px',
                            color: 'var(--text-muted)',
                            marginTop: 3,
                            maxWidth: 160,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontFamily: 'var(--font-mono)',
                          }}
                          title={testResult.data.current_media}
                        >
                          ▶ {testResult.data.current_media}
                        </div>
                      )}
                    </td>

                    <td data-label="Storage">
                      <StorageMeter
                        compact
                        online={status === 'online'}
                        storage={testResult?.data?.storage || device.storage}
                      />
                      {cloud && (
                        <div style={{ marginTop: 4 }}><OrientationBadge device={device} /></div>
                      )}
                    </td>

                    <td className="row-actions">
                      <div style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
                        <button
                          className="btn btn-secondary btn-sm"
                          onClick={() => handleTest(device)}
                          disabled={isTesting}
                          title="Test connection"
                        >
                          {isTesting ? (
                            <Loader2
                              size={12}
                              className="spinner"
                              style={{ border: 'none', animation: 'spin 0.8s linear infinite' }}
                            />
                          ) : (
                            <RotateCw size={12} />
                          )}
                          <span>Test</span>
                        </button>
                        <button
                          className="btn btn-ghost btn-icon btn-sm"
                          onClick={() => openEdit(device)}
                          title="Edit device"
                          aria-label="Edit device"
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          className="btn btn-ghost btn-icon btn-sm"
                          onClick={() => setDeleteTarget(device)}
                          title="Delete device"
                          aria-label="Delete device"
                          style={{ color: 'var(--danger)' }}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Add / Edit Device Modal */}
      {showForm && (
        <div
          className="modal-overlay"
          onClick={e => {
            if (e.target === e.currentTarget) closeForm();
          }}
        >
          <div className="modal" style={{ maxWidth: 540 }}>
            <div className="modal-header">
              <div className="modal-title">
                <Tv size={18} style={{ color: 'var(--accent)' }} />
                <span>{editId ? 'Edit Device' : 'Add Device'}</span>
              </div>
              <button
                className="btn btn-ghost btn-icon btn-sm"
                onClick={closeForm}
                aria-label="Close form"
              >
                <X size={16} />
              </button>
            </div>

            {cloud && !editId ? (
              <CloudAddDevice
                onAdded={(saved, info) => {
                  reload();
                  closeForm();
                  setSuccessMsg(saved.registration === 'saved' && !info?.verified
                    ? `${saved.nickName} was saved to your account (IP ${saved.ip}). It shows as "Saved · not connected" until the display is verified.`
                    : `${saved.nickName || saved.hostname || saved.deviceId} was added to your account. You can now manage it from any network.`);
                }}
              />
            ) : cloud ? (
            <form onSubmit={handleSubmit}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
                <div className="form-group">
                  <label className="form-label">Display name</label>
                  <input className="form-input" maxLength={64} value={form.nickName}
                    onChange={e => setForm(f => ({ ...f, nickName: e.target.value }))} />
                  {errors.nickName && <span className="form-error">{errors.nickName}</span>}
                </div>
                <div className="form-group">
                  <label className="form-label">Location</label>
                  <input className="form-input" maxLength={80} value={form.location}
                    onChange={e => setForm(f => ({ ...f, location: e.target.value }))} />
                  {errors.location && <span className="form-error">{errors.location}</span>}
                  {getDevices().find(d => d.id === editId)?.registration !== 'saved' && (
                    <span className="form-hint">Username, hostname and IP address are reported by the display itself.</span>
                  )}
                </div>
                <div className="form-group">
                  <label className="form-label">TV position</label>
                  <OrientationPicker
                    value={form.orientation}
                    disabled={submitting}
                    onChange={o => setForm(f => ({ ...f, orientation: o }))}
                  />
                  <span className="form-hint">
                    {ORIENTATION_HINT[form.orientation === 'portrait' ? 'portrait' : 'landscape']} Applies to all media on this
                    display, old and new; the media files themselves are not changed.
                  </span>
                </div>
                {getDevices().find(d => d.id === editId)?.registration === 'saved' && (
                  <div className="form-group">
                    <label className="form-label" htmlFor="edit-ip">IP address</label>
                    <input id="edit-ip" className="form-input" maxLength={45} style={{ fontFamily: 'var(--font-mono)' }} value={form.ip}
                      onChange={e => setForm(f => ({ ...f, ip: e.target.value }))} />
                    <span className="form-hint">Saved device (not verified yet). Update the IP address if the display moved to another network.</span>
                  </div>
                )}
                {formError && (
                  <div className="alert alert-danger" style={{ fontSize: 'var(--text-xs)' }}>
                    <AlertTriangle size={14} className="alert-icon" />
                    <span>{formError}</span>
                  </div>
                )}
              </div>
              <div className="modal-footer">
                <button type="button" className="btn btn-secondary" onClick={closeForm}>Cancel</button>
                <button type="submit" className="btn btn-primary" disabled={submitting}>
                  {submitting ? 'Saving…' : 'Save Changes'}
                </button>
              </div>
            </form>
            ) : (
            <form onSubmit={handleSubmit}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--space-4)' }}>
                {/* Pi Name: matches the Pi's Linux username or hostname */}
                <div className="form-group">
                  <label className="form-label" htmlFor="lan-pi-name">Signage Name</label>
                  <input
                    id="lan-pi-name"
                    className="form-input"
                    placeholder="e.g. ns001"
                    required
                    autoCapitalize="none"
                    spellCheck={false}
                    value={form.deviceId}
                    onChange={e => {
                      const v = e.target.value;
                      // a new Pi Name invalidates a Find IP result, but never a typed (manual) IP
                      setForm(f => ({ ...f, deviceId: v, ...(!editId && !manualIp && { ip: '' }) }));
                      setFormError('');
                      setDiscovered(null);
                    }}
                  />
                  {errors.deviceId && <span className="form-error">{errors.deviceId}</span>}
                  <span className="form-hint">The display's username or hostname</span>
                </div>

                {/* Nickname */}
                <div className="form-group">
                  <label className="form-label">Nickname (Optional)</label>
                  <input
                    className="form-input"
                    placeholder="e.g. Main Lobby Display, Room 101"
                    value={form.nickName}
                    maxLength={64}
                    onChange={e => setForm(f => ({ ...f, nickName: e.target.value }))}
                  />
                  {errors.nickName && <span className="form-error">{errors.nickName}</span>}
                </div>

                {!editId && (
                  <div>
                    <button type="button" className="btn btn-ghost btn-sm"
                      onClick={() => { setManualIp(m => !m); setDiscovered(null); setForm(f => ({ ...f, ip: '' })); setFormError(''); }}>
                      {manualIp ? 'Use Find IP instead' : 'Enter IP manually'}
                    </button>
                  </div>
                )}

                {/* V3 Discovery Panel (Find IP) */}
                {!manualIp && <PiDiscoveryPanel
                  key={form.deviceId.trim()}
                  identifier={form.deviceId}
                  onUseIp={ip => setForm(f => ({ ...f, ip }))}
                  onFound={setDiscovered}
                />}

                {/* IP Address: detected by Find IP; typed only with "Enter IP manually" or when editing */}
                <div className="form-group">
                  <label className="form-label" htmlFor="lan-ip">Display IP Address</label>
                  <input
                    id="lan-ip"
                    className="form-input"
                    placeholder={editId || manualIp ? 'e.g. 10.10.40.94' : 'Detected by Find IP'}
                    value={form.ip}
                    readOnly={!editId && !manualIp}
                    inputMode="decimal"
                    onChange={e => { if (editId || manualIp) { const v = e.target.value; setForm(f => ({ ...f, ip: v })); setFormError(''); } }}
                    style={{ fontFamily: 'var(--font-mono)', ...(!editId && !manualIp && { background: 'var(--bg-elevated)' }) }}
                  />
                  {errors.ip && <span className="form-error">{errors.ip}</span>}
                  <span className="form-hint">
                    {editId ? 'Static or DHCP assigned local IPv4 address'
                      : manualIp ? 'Type the display\'s IP address. Connect checks that the display at this address reports the Signage Name above.'
                        : 'Filled in automatically when the display is found'}
                  </span>
                </div>

                {formError && (
                  <div className="alert alert-danger" style={{ fontSize: 'var(--text-xs)' }}>
                    <AlertTriangle size={14} className="alert-icon" />
                    <span>{formError}</span>
                  </div>
                )}
              </div>

              <div className="modal-footer">
                <button type="button" className="btn btn-secondary" onClick={closeForm}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={submitting || (!editId && !manualIp && !discovered) || (manualIp && !form.ip.trim())}
                  title={!editId && !manualIp && !discovered ? 'Click "Find IP" first' : undefined}
                >
                  {submitting ? (
                    <>
                      <Loader2 size={14} className="spinner" style={{ border: 'none', animation: 'spin 0.8s linear infinite' }} />
                      Verifying display...
                    </>
                  ) : editId ? 'Save Changes' : manualIp ? 'Connect' : 'Add Device'}
                </button>
              </div>
            </form>
            )}
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      <ConfirmModal
        isOpen={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
        isLoading={deleteLoading}
        title="Delete Device"
        message={
          <span>
            Are you sure you want to remove <strong>{deviceName(deleteTarget)}</strong>?
            <br /><br />
            {cloud
              ? 'This removes the display from your account and cancels its unfinished transfers. Media already on the display stays there and keeps playing. You can add it again later.'
              : 'This will remove the display from this management dashboard. The physical display and its stored files will remain unaffected.'}
          </span>
        }
        confirmLabel="Delete Device"
        variant="danger"
      />
    </div>
  );
}
