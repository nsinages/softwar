// =============================================
// N Signage — bottom tab bar: the navigation on phones and small tablets
// (the sidebar is hidden there; see the 900px rules in index.css)
// =============================================
import React from 'react';
import { NavLink } from 'react-router-dom';
import { House, Tv, Film, UploadCloud, Settings, UserRound } from 'lucide-react';

export default function BottomNav({ user }) {
  const tabs = [
    { to: user ? '/dashboard' : '/', icon: House, label: 'Home' },
    { to: '/devices', icon: Tv, label: 'Devices' },
    { to: '/upload', icon: UploadCloud, label: 'Upload' },
    { to: '/media', icon: Film, label: 'Media' },
    user ? { to: '/account', icon: UserRound, label: 'Account' } : { to: '/settings', icon: Settings, label: 'Settings' },
  ];
  return (
    <nav className="bottom-nav" aria-label="Main">
      {tabs.map(({ to, icon: Icon, label }) => (
        <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => `bottom-nav-link ${isActive ? 'active' : ''}`}>
          <span className="bottom-nav-icon"><Icon size={21} aria-hidden="true" /></span>
          <span>{label}</span>
        </NavLink>
      ))}
    </nav>
  );
}
