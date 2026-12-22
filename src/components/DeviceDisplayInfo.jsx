// =============================================
// N Signage — storage meter + orientation badge/picker for device cards and tables
// =============================================
import React from 'react';
import { HardDrive } from 'lucide-react';
import {
  storageView, ORIENTATIONS, ORIENTATION_LABEL, ORIENTATION_HINT, orientationOf, orientationStatus,
} from '../utils/deviceDisplay';

/** Small screen-shape preview: a 16:9 or 9:16 outline. */
export function OrientationIcon({ orientation, size = 14 }) {
  const portrait = orientation === 'portrait';
  const w = portrait ? size * 0.5625 : size;
  const h = portrait ? size : size * 0.5625;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x={(size - w) / 2 + 0.75} y={(size - h) / 2 + 0.75} width={w - 1.5} height={h - 1.5}
        rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

const STATUS_HINT = {
  pending: 'Saved. The display applies it on its next connection.',
  unsupported: 'Saved. Applies after this display’s N-Signage agent is updated.',
  saved: 'Saved. Applies once this display is verified and connected.',
};

export function OrientationBadge({ device }) {
  const o = orientationOf(device);
  const st = orientationStatus(device);
  const hint = STATUS_HINT[st];
  return (
    <span
      className="orientation-badge"
      title={hint || `${ORIENTATION_LABEL[o]}: ${ORIENTATION_HINT[o]}`}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}
    >
      <OrientationIcon orientation={o} />
      {ORIENTATION_LABEL[o]}
      {hint && <span style={{ color: 'var(--warning)' }}>· pending</span>}
    </span>
  );
}

/** Horizontal / Vertical TV choice for the Edit Device form. */
export function OrientationPicker({ value, onChange, disabled }) {
  const current = value === 'portrait' ? 'portrait' : 'landscape';
  return (
    <div role="radiogroup" aria-label="TV position" style={{ display: 'flex', gap: 'var(--space-2)' }}>
      {ORIENTATIONS.map((o) => {
        const selected = current === o;
        return (
          <button
            key={o}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onChange(o)}
            className={`btn btn-sm ${selected ? 'btn-primary' : 'btn-secondary'}`}
            style={{ flex: 1, justifyContent: 'center', gap: 8, padding: '10px 12px' }}
          >
            <OrientationIcon orientation={o} size={18} />
            <span>{ORIENTATION_LABEL[o]}</span>
                      </button>
        );
      })}
    </div>
  );
}

/** "5.2 GB / 14.7 GB · 35.4% used" with a bar, or "Storage unavailable". */
export function StorageMeter({ storage, online, compact = false }) {
  const v = storageView(storage, online);
  if (!v.available) {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
        <HardDrive size={12} /> Storage unavailable
      </span>
    );
  }
  const color = v.percent >= 90 ? 'var(--danger)' : v.percent >= 75 ? 'var(--warning)' : 'var(--accent)';
  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: compact ? 120 : 0 }}
      title={v.approximate ? 'Approximate: this display’s agent reports only free and total space' : undefined}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 'var(--text-xs)' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
          <HardDrive size={12} style={{ color: 'var(--text-muted)' }} />
          {v.approximate ? '≈ ' : ''}{v.label}
        </span>
        <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{v.percentLabel}</span>
      </div>
      <div
        role="progressbar"
        aria-label="Storage used"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={v.percent}
        style={{ height: 6, borderRadius: 3, background: 'var(--bg-elevated)', overflow: 'hidden' }}
      >
        <div style={{ width: `${Math.min(100, v.percent)}%`, height: '100%', background: color }} />
      </div>
      {v.mediaLabel && (
        <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{v.mediaLabel}</span>
      )}
    </div>
  );
}
