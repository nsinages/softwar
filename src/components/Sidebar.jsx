// =============================================
// N Signage — Sidebar Navigation Component
// =============================================
import React from 'react';
import { NavLink } from 'react-router-dom';
import {
  LayoutDashboard,
  Tv,
  Film,
  UploadCloud,
  Settings,
  ChevronLeft,
  ChevronRight,
  LogOut,
  UserRound,
} from 'lucide-react';
import logo from '../assets/logo.png';
import logoIcon from '../assets/logo-icon.png';

const MAIN_NAV = [
  { to: '/', icon: LayoutDashboard, label: 'Dashboard' },
  { to: '/devices', icon: Tv, label: 'Devices' },
  { to: '/media', icon: Film, label: 'Media' },
  { to: '/upload', icon: UploadCloud, label: 'Upload' },
];

const BOTTOM_NAV_LAN = [
  { to: '/settings', icon: Settings, label: 'Settings' },
];
// Hosted website: the customer's account settings (password, sessions, recovery key)
const BOTTOM_NAV_CLOUD = [
  { to: '/account', icon: UserRound, label: 'Account' },
];

export default function Sidebar({ collapsed, onToggle, user, onLogout }) {
  const BOTTOM_NAV = user ? BOTTOM_NAV_CLOUD : BOTTOM_NAV_LAN;
  return (
    <>
      <aside
        className={`sidebar ${collapsed ? 'collapsed' : ''}`}
      >
        {/* Brand Header */}
        <div className="sidebar-brand">
          {/* Full logo when expanded, square logo when collapsed */}
          <img src={logo} alt="N-Sinages — Digital Sinage Solution" className="brand-logo-img" />
          <img src={logoIcon} alt="N-Sinages" className="brand-logo-icon" />
        </div>

        {/* Main Nav Items */}
        <nav className="sidebar-nav">
          <div className="sidebar-section-title">Menu</div>

          {MAIN_NAV.map(({ to: path, icon: Icon, label }) => {
            // the customer dashboard lives at /dashboard on the hosted site
            const to = user && path === '/' ? '/dashboard' : path;
            return (
            <NavLink
              key={to}
              to={to}
              end={to === '/'}
              className={({ isActive }) => `sidebar-link ${isActive ? 'active' : ''}`}
              title={label}
            >
              {({ isActive }) => (
                <>
                  <Icon
                    size={18}
                    strokeWidth={isActive ? 2.2 : 1.75}
                    className="sidebar-icon"
                  />
                  <span className="sidebar-label">{label}</span>
                </>
              )}
            </NavLink>
            );
          })}

          <div className="sidebar-divider" />

          <div className="sidebar-section-title">{user ? 'Account' : 'System'}</div>

          {BOTTOM_NAV.map(({ to, icon: Icon, label }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) => `sidebar-link ${isActive ? 'active' : ''}`}
              title={label}
            >
              {({ isActive }) => (
                <>
                  <Icon
                    size={18}
                    strokeWidth={isActive ? 2.2 : 1.75}
                    className="sidebar-icon"
                  />
                  <span className="sidebar-label">{label}</span>
                </>
              )}
            </NavLink>
          ))}

          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              className="sidebar-link"
              title={user?.username ? `Log out (${user.username})` : 'Log out'}
              style={{ width: '100%', background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left', font: 'inherit' }}
            >
              <LogOut size={18} strokeWidth={1.75} className="sidebar-icon" />
              <span className="sidebar-label" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                Log out{user?.username ? ` · ${user.username}` : ''}
              </span>
            </button>
          )}
        </nav>

        {/* Sidebar Footer / Collapse toggle (desktop only) */}
        <div className="sidebar-footer">
          <button
            onClick={onToggle}
            className="btn btn-ghost sidebar-collapse-btn"
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
            <span className="sidebar-collapse-label">Collapse</span>
          </button>
        </div>
      </aside>
    </>
  );
}
