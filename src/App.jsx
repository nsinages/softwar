// =============================================
// N Signage — App Root Shell
//
// Hosted website (cloud mode):
//   public  : /  and /login (sign-in page)  /register  /forgot-password
//   private : /dashboard  /devices  /media  /upload  /account (/settings)
//   admins  : same sign-in page, then /admin and /account only
//   /logout : signs out (server revokes the session) and returns to /login
//   Opening a private page while logged out → /login?next=<page>.
//   Data is protected by the server (every /api call checks the session);
//   the redirects only decide which screen to show.
//
// LAN mode (localhost / npm start): no customer login, works exactly as before.
// =============================================
import React, { useState, useEffect, useRef } from 'react';
import { BrowserRouter, Routes, Route, Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, Compass, Loader2, AlertTriangle, RotateCw } from 'lucide-react';
import Sidebar from './components/Sidebar';
import BottomNav from './components/BottomNav';
import TopBar from './components/TopBar';
import Dashboard from './pages/Dashboard';
import Devices from './pages/Devices';
import Media from './pages/Media';
import Upload from './pages/Upload';
import Settings from './pages/Settings';
import AuthPage from './pages/Login';
import AdminShell from './components/AdminShell';
import { getDevices, DEVICES_CHANGED_EVENT } from './data/store';
import { usePiStatus } from './hooks/usePiStatus';
import { isCloudMode } from './api/cloudApi';
import { AuthProvider, useAuth } from './auth/AuthContext';
import { isOnline } from './utils/deviceStatus';
import { safeNext } from './utils/safeNext';

export default function App() {
  // Light theme only
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', 'light');
  }, []);

  if (!isCloudMode()) {
    return (
      <BrowserRouter>
        <Routes>
          {/* There is no customer login on the local network dashboard */}
          {['/login', '/register', '/recover', '/forgot-password', '/logout'].map((p) => (
            <Route key={p} path={p} element={<Navigate to="/" replace />} />
          ))}
          <Route path="*" element={<Shell />} />
        </Routes>
      </BrowserRouter>
    );
  }
  return (
    <BrowserRouter>
      <AuthProvider>
        <CloudRoutes />
      </AuthProvider>
    </BrowserRouter>
  );
}

const PRIVATE_PATHS = ['/dashboard', '/devices', '/media', '/upload', '/account', '/settings', '/admin'];
const AUTH_PATHS = ['/login', '/register', '/forgot-password', '/recover'];

/** /logout: revoke the session on the server, then show the sign-in page. */
function LogoutRoute() {
  const auth = useAuth();
  const done = useRef(false);
  useEffect(() => {
    if (!done.current) { done.current = true; auth.logout(); }
  }, [auth]);
  return (
    <div className="boot-screen" aria-busy="true">
      <Loader2 size={22} style={{ animation: 'spin 0.8s linear infinite', color: 'var(--accent)' }} />
    </div>
  );
}

function CloudRoutes() {
  const auth = useAuth();
  const location = useLocation();

  if (auth.status === 'checking') {
    return (
      <div className="boot-screen" aria-busy="true">
        <Loader2 size={22} style={{ animation: 'spin 0.8s linear infinite', color: 'var(--accent)' }} />
      </div>
    );
  }
  if (auth.status === 'error') {
    return (
      <div className="boot-screen">
        <div className="card boot-card">
          <div className="alert alert-danger"><AlertTriangle size={15} className="alert-icon" /><span>{auth.error}</span></div>
          <button className="btn btn-secondary" onClick={() => auth.check()}><RotateCw size={14} /> Try again</button>
        </div>
      </div>
    );
  }

  if (auth.status === 'out') {
    const isPrivate = PRIVATE_PATHS.some((p) => location.pathname === p || location.pathname.startsWith(`${p}/`));
    if (isPrivate) {
      const next = `${location.pathname}${location.search}`;
      return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
    }
    return (
      <Routes>
        <Route path="/" element={<AuthPage key="login" mode="login" />} />
        <Route path="/login" element={<AuthPage key="login" mode="login" />} />
        <Route path="/register" element={<AuthPage key="register" mode="register" />} />
        <Route path="/forgot-password" element={<AuthPage key="recover" mode="recover" />} />
        <Route path="/recover" element={<Navigate to="/forgot-password" replace />} />
        <Route path="/logout" element={<Navigate to="/login" replace />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }

  if (location.pathname === '/logout') return <LogoutRoute />;
  // An admin's screen; the server checks the role again on every admin request
  if (auth.user.role === 'admin') return <AdminShell user={auth.user} />;
  // Logged in: "/" and the sign-in pages lead into the app
  if (location.pathname === '/') return <Navigate to="/dashboard" replace />;
  if (AUTH_PATHS.includes(location.pathname)) {
    const next = new URLSearchParams(location.search).get('next');
    return <Navigate to={safeNext(next)} replace />;
  }
  return <CustomerShell />;
}

function CustomerShell() {
  const auth = useAuth();
  const navigate = useNavigate();
  return <Shell user={auth.user} onLogout={() => navigate('/logout')} loadError={auth.loadError} onRetry={auth.reloadDevices} />;
}

function Shell({ user, onLogout, loadError, onRetry }) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const { statusMap } = usePiStatus();
  const [, setDevicesVersion] = useState(0);

  // Re-render counts when the device list changes (add/remove, cloud sync)
  useEffect(() => {
    const bump = () => setDevicesVersion(v => v + 1);
    window.addEventListener(DEVICES_CHANGED_EVENT, bump);
    return () => window.removeEventListener(DEVICES_CHANGED_EVENT, bump);
  }, []);

  const devices = getDevices();
  const onlineCount = devices.filter(d => isOnline(d, statusMap)).length;

  return (
    <div className="app-shell">
      <Sidebar
        collapsed={sidebarCollapsed}
        onToggle={() => setSidebarCollapsed(c => !c)}
        user={user}
        onLogout={onLogout}
      />
      <div className="main-content">
        <TopBar
          username={user?.username}
          onlineCount={onlineCount}
          totalCount={devices.length}
        />
        <main className="page-body">
          {loadError && (
            <div className="alert alert-danger" style={{ marginBottom: 'var(--space-4)', alignItems: 'center' }}>
              <AlertTriangle size={15} className="alert-icon" />
              <span style={{ flex: 1 }}>{loadError}</span>
              {onRetry && (
                <button className="btn btn-secondary btn-sm" onClick={onRetry}>
                  <RotateCw size={13} /> Try again
                </button>
              )}
            </div>
          )}
          <Routes>
            <Route path="/" element={<Dashboard user={user} />} />
            <Route path="/dashboard" element={<Dashboard user={user} />} />
            <Route path="/devices" element={<Devices />} />
            <Route path="/media" element={<Media />} />
            <Route path="/upload" element={<Upload />} />
            <Route path="/account" element={<Settings user={user} onLogout={onLogout} />} />
            <Route path="/settings" element={<Settings user={user} onLogout={onLogout} />} />
            <Route
              path="*"
              element={
                <div className="panel blank" style={{ maxWidth: 640 }}>
                  <div className="blank-icon"><Compass size={18} /></div>
                  <div className="blank-body">
                    <div className="blank-title">Page not found</div>
                    <div className="blank-text">The requested page does not exist or has been moved.</div>
                  </div>
                  <Link className="btn btn-secondary" to="/">
                    <ArrowLeft size={14} /> Back to overview
                  </Link>
                </div>
              }
            />
          </Routes>
        </main>
      </div>
      <BottomNav user={user} />
    </div>
  );
}
