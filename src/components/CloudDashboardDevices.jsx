// =============================================
// N Signage — Customer dashboard: welcome + the account's displays (hosted website)
// Status comes from each Pi's own heartbeat to the cloud (online = synced within the server's
// online window, 3 idle syncs = 180 s by default), whatever network this browser is on.
// =============================================
import React from 'react';
import { useNavigate } from 'react-router-dom';
import { Plus, Settings2, LogOut, Tv, Film, UploadCloud } from 'lucide-react';
import StatusBadge from './StatusBadge';
import { deviceState, heartbeatAt } from '../utils/deviceStatus';
import { StorageMeter, OrientationBadge } from './DeviceDisplayInfo';
import { deviceStorage } from '../utils/deviceDisplay';

const VIA = {
  network: 'Added on the same Wi-Fi',
  'pairing-code': 'Added with pairing code',
  'legacy+network': 'Linked from this browser (Wi-Fi verified)',
  'legacy+pairing-code': 'Linked from this browser (code verified)',
  migrated: 'Migrated',
  manual: 'Saved by you (name + IP)',
  admin: 'Added by support',
};

function ago(ms) {
  if (!ms) return 'Never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
}

/** Welcome banner with the main actions (top of the customer dashboard). */
export function WelcomeCard({ user, deviceCount, onLogout }) {
  const navigate = useNavigate();
  const devices = { length: deviceCount };
  return (
    <div className="card welcome-card">
        <div>
          <div className="welcome-title">Welcome, {user.displayName || user.username}</div>
          <div className="welcome-sub">
            Signed in as <strong>{user.username}</strong> · {devices.length} display{devices.length === 1 ? '' : 's'} in your account
          </div>
        </div>
        <div className="welcome-actions">
          <button className="btn btn-primary" onClick={() => navigate('/devices', { state: { openAdd: true } })}>
            <Plus size={15} /> Add Device
          </button>
          <button className="btn btn-secondary" onClick={() => navigate('/devices')}>
            <Settings2 size={15} /> Manage Devices
          </button>
          <button className="btn btn-ghost" onClick={onLogout}>
            <LogOut size={15} /> Log out
          </button>
        </div>
      </div>
  );
}

export default function CloudDashboardDevices({ devices, statusMap }) {
  const navigate = useNavigate();
  return (
    <>
      {devices.length === 0 ? (
        <div className="empty-state">
          <div className="empty-state-icon"><Tv size={28} /></div>
          <h3>No displays in your account yet</h3>
          <p>Add your Raspberry Pi display: connect this phone or computer to the same Wi-Fi as the display, or use the pairing code shown on its screen.</p>
          <button className="btn btn-primary" onClick={() => navigate('/devices', { state: { openAdd: true } })} style={{ marginTop: 'var(--space-2)' }}>
            <Plus size={15} /> Add Device
          </button>
        </div>
      ) : (
        <div className="table-container">
          <table className="cloud-devices-table">
            <thead>
              <tr>
                <th>Display</th>
                <th>Device ID</th>
                <th>Last known IP</th>
                <th>Hostname</th>
                <th>Registration</th>
                <th>Status</th>
                <th>Storage</th>
                <th>Orientation</th>
                <th>Last connection</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {devices.map((d) => {
                const st = statusMap[d.id];
                const saved = d.registration === 'saved';
                // last authenticated sync of the Pi with the website (else the last time this browser reached it)
                const lastSeen = saved ? null : heartbeatAt(d) ?? st?.lastSeen ?? null;
                const status = deviceState(d, statusMap);
                return (
                  <tr key={d.id}>
                    <td data-label="Display"><strong>{d.nickName || d.hostname || d.deviceId}</strong>{d.location ? <div className="muted-sm">{d.location}</div> : null}</td>
                    <td data-label="Device ID" className="mono">{saved ? (d.expectedDeviceUid || '— not verified —') : d.piDeviceId}</td>
                    <td data-label="Last known IP" className="mono">{d.ip || '—'}</td>
                    <td data-label="Hostname">{d.hostname || '—'}</td>
                    <td data-label="Registration">
                      <div>{VIA[d.addedVia] || 'Registered'}</div>
                      {d.createdAt && <div className="muted-sm">{new Date(d.createdAt).toLocaleDateString('en-IN', { dateStyle: 'medium' })}</div>}
                    </td>
                    <td data-label="Status"><StatusBadge status={status} /></td>
                    <td data-label="Storage"><StorageMeter compact online={status === 'online'} storage={deviceStorage(d, st)} /></td>
                    <td data-label="Orientation"><OrientationBadge device={d} /></td>
                    <td data-label="Last connection">{saved ? 'No connection yet' : ago(lastSeen)}</td>
                    <td className="row-actions">
                      {saved ? (
                        <button className="btn btn-ghost btn-sm" title="Verify this display" onClick={() => navigate('/devices', { state: { openAdd: true } })}><Plus size={14} /> Verify</button>
                      ) : (
                        <>
                          <button className="btn btn-ghost btn-sm" title="Media on this display" onClick={() => navigate('/media', { state: { deviceId: d.id } })}><Film size={14} /> Media</button>
                          <button className="btn btn-ghost btn-sm" title="Upload to this display" onClick={() => navigate('/upload', { state: { preselectDeviceId: d.id } })}><UploadCloud size={14} /> Upload</button>
                        </>
                      )}
                      <button className="btn btn-ghost btn-sm" title="Rename or remove" onClick={() => navigate('/devices', { state: { editId: d.id } })}><Settings2 size={14} /> Manage</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <section className="media-section" aria-labelledby="media-section-title">
        <h2 id="media-section-title">Media</h2>
        <div className="media-section-grid">
          <button className="card media-action" onClick={() => navigate('/upload')}>
            <UploadCloud size={20} />
            <span><strong>Upload media</strong><small>Send images and videos to your displays</small></span>
          </button>
          <button className="card media-action" onClick={() => navigate('/media')}>
            <Film size={20} />
            <span><strong>Media library</strong><small>See and delete the files on each display</small></span>
          </button>
          <button className="card media-action" onClick={() => navigate('/devices')}>
            <Settings2 size={20} />
            <span><strong>Manage devices</strong><small>Rename, verify or remove displays</small></span>
          </button>
        </div>
      </section>
    </>
  );
}
