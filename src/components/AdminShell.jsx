// =============================================
// N Signage — page frame for admins: logo, Customers / Account, log out.
// Admins manage customers, not displays, so none of the display pages are here.
// =============================================
import React from 'react';
import { Link, NavLink, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { LogOut, UserRound, Users } from 'lucide-react';
import Admin from '../pages/Admin';
import AccountSettings from './AccountSettings';
import logo from '../assets/logo.png';

const TABS = [
  { to: '/admin', icon: Users, label: 'Customers' },
  { to: '/account', icon: UserRound, label: 'Account' },
];

export default function AdminShell({ user }) {
  const navigate = useNavigate();
  return (
    <div className="admin-shell">
      <header className="admin-bar">
        <Link to="/admin" className="admin-logo" aria-label="N-Sinages admin, customers"><img src={logo} alt="" /></Link>
        <span className="badge badge-accent admin-tag">Admin</span>
        <nav className="admin-tabs" aria-label="Main">
          {TABS.map(({ to, icon: Icon, label }) => (
            <NavLink key={to} to={to} className={({ isActive }) => `admin-tab ${isActive ? 'active' : ''}`}>
              <Icon size={17} aria-hidden="true" /> <span>{label}</span>
            </NavLink>
          ))}
        </nav>
        <button type="button" className="btn btn-ghost btn-sm admin-logout" onClick={() => navigate('/logout')} title={`Log out (${user.username})`}>
          <LogOut size={16} aria-hidden="true" /> <span>Log out</span>
        </button>
      </header>
      <main className="page-body">
        <Routes>
          <Route path="/admin" element={<Admin />} />
          <Route path="/account" element={(
            <>
              <div className="page-header"><h1>Account</h1></div>
              <div style={{ maxWidth: 640 }}><AccountSettings user={user} /></div>
            </>
          )} />
          <Route path="*" element={<Navigate to="/admin" replace />} />
        </Routes>
      </main>
    </div>
  );
}
