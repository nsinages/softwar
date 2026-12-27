// =============================================
// N Signage — TopBar Header Component
// =============================================
import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { User } from 'lucide-react';
import logo from '../assets/logo.png';
import logoIcon from '../assets/logo-icon.png';

const PAGE_TITLES = {
  '/': { title: 'Dashboard', subtitle: 'Overview of all digital signage devices' },
  '/dashboard': { title: 'Dashboard', subtitle: 'Your displays at a glance' },
  '/devices': { title: 'Devices', subtitle: 'Manage and monitor your signage displays' },
  '/media': { title: 'Media Library' },
  '/upload': { title: 'Upload Media' },
  '/settings': { title: 'Settings', subtitle: 'System preferences and network configuration' },
  '/account': { title: 'Account', subtitle: 'Password, sessions, recovery key and preferences' },
};

export default function TopBar({
  username,
  onlineCount = 0,
  totalCount = 0,
}) {
  const location = useLocation();
  const pageInfo = PAGE_TITLES[location.pathname] || {
    title: 'N-Signage',
    subtitle: 'Digital Signage Management Platform',
  };

  const isAllOnline = totalCount > 0 && onlineCount === totalCount;
  const isPartiallyOnline = onlineCount > 0 && onlineCount < totalCount;

  return (
    <header className="topbar">
      {/* Left: Logo (phones and small tablets, where the sidebar is hidden) + Page Title */}
      <div className="topbar-left">
        <Link to="/" className="topbar-logo" aria-label="N-Sinages, go to the dashboard">
          <img src={logo} alt="" className="topbar-logo-full" />
          <img src={logoIcon} alt="" className="topbar-logo-square" />
        </Link>
        <div className="topbar-title-wrap">
          <div className="topbar-title">{pageInfo.title}</div>
          {pageInfo.subtitle && <div className="topbar-subtitle">{pageInfo.subtitle}</div>}
        </div>
      </div>

      {/* Right: Fleet Health & Profile */}
      <div className="topbar-right">
        {/* Live Network Status Chip */}
        <div
          className="topbar-network-pill"
          title={`${onlineCount} of ${totalCount} devices online`}
        >
          <span
            className={`dot ${
              totalCount === 0
                ? 'dot-offline'
                : isAllOnline || isPartiallyOnline
                ? 'dot-online'
                : 'dot-offline'
            }`}
          />
          <span className="network-pill-text">
            <strong>{onlineCount}</strong>
            <span className="network-pill-total">/{totalCount}</span> Online
          </span>
        </div>

        {/* User Badge */}
        <div className="topbar-user-badge">
          <User size={13} className="user-badge-icon" />
          <span className="user-badge-label">{username || 'Admin'}</span>
        </div>
      </div>
    </header>
  );
}
