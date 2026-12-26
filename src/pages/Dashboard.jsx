// =============================================
// N Signage — Dashboard Page
// =============================================
import React from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Tv,
  CheckCircle2,
  AlertCircle,
  Plus,
  Loader2,
} from 'lucide-react';
import { usePiStatus } from '../hooks/usePiStatus';
import { getDevices } from '../data/store';
import { isOnline, isOffline } from '../utils/deviceStatus';
import DeviceCard from '../components/DeviceCard';
import CloudDashboardDevices from '../components/CloudDashboardDevices';

export default function Dashboard({ user }) {
  // read on every render: the device list is reloaded in the background
  const devices = getDevices();
  const { statusMap, isChecking, refresh } = usePiStatus();
  const navigate = useNavigate();

  // Derived stats
  const onlineDevices = devices.filter(d => isOnline(d, statusMap));
  // saved records (name + IP, not connected yet) are neither online nor offline
  const offlineDevices = devices.filter(d => isOffline(d, statusMap));

  return (
    <div>
      {/* Metric Summary Cards */}
      <div className="stat-grid">
        <div className="stat-card accent">
          <div className="stat-content">
            <span className="stat-label">Total Devices</span>
            <div className="stat-value">{devices.length}</div>
            <span className="stat-subtext">Configured displays</span>
          </div>
          <div className="stat-icon-wrapper">
            <Tv size={22} />
          </div>
        </div>

        <div className="stat-card success">
          <div className="stat-content">
            <span className="stat-label">Online</span>
            <div className="stat-value" style={{ color: 'var(--success)' }}>
              {onlineDevices.length}
            </div>
            <span className="stat-subtext">{user ? 'Answering on this Wi-Fi' : 'Responding on network'}</span>
          </div>
          <div className="stat-icon-wrapper">
            <CheckCircle2 size={22} />
          </div>
        </div>

        <div className="stat-card danger">
          <div className="stat-content">
            <span className="stat-label">{user ? 'Not reachable' : 'Offline'}</span>
            <div className="stat-value" style={{ color: offlineDevices.length > 0 && !user ? 'var(--danger)' : 'var(--text-muted)' }}>
              {offlineDevices.length}
            </div>
            <span className="stat-subtext">{user ? 'Off, or on another network' : 'Unreachable / inactive'}</span>
          </div>
          <div className="stat-icon-wrapper">
            <AlertCircle size={22} />
          </div>
        </div>

      </div>

      {/* Devices Section */}
      <div>
        <div
          style={{
            marginBottom: 'var(--space-4)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div>
            <h2 style={{ fontSize: 'var(--text-lg)', fontWeight: 'var(--weight-semibold)', color: 'var(--text-primary)' }}>
              Displays
            </h2>
            <p className="hide-phone" style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: 2 }}>
              Status and storage of each display
            </p>
          </div>
          {isChecking && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                color: 'var(--text-muted)',
                fontSize: 'var(--text-xs)',
              }}
            >
              <Loader2 size={13} className="spinner" style={{ border: 'none', animation: 'spin 0.8s linear infinite' }} />
              <span>Checking displays…</span>
            </div>
          )}
        </div>

        {user ? (
          <CloudDashboardDevices devices={devices} statusMap={statusMap} />
        ) : devices.length === 0 ? (
          <div className="empty-state">
            <div className="empty-state-icon">
              <Tv size={28} />
            </div>
            <h3>No Devices Configured</h3>
            <p>Add your first signage display to begin managing and broadcasting media.</p>
            <button
              className="btn btn-primary"
              onClick={() => navigate('/devices', { state: { openAdd: true } })}
              style={{ marginTop: 'var(--space-2)' }}
            >
              <Plus size={15} /> Add Device
            </button>
          </div>
        ) : (
          <div className="device-grid">
            {devices.map(device => (
              <DeviceCard
                key={device.id}
                device={device}
                statusEntry={statusMap[device.id]}
                onEdit={() => navigate('/devices', { state: { editId: device.id } })}
                onDelete={() => navigate('/devices', { state: { deleteId: device.id } })}
                onTest={() => refresh()}
                onManageMedia={() => navigate('/media', { state: { deviceId: device.id } })}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
