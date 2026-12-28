// =============================================
// N Signage — Customer session state for the hosted website (cloud mode)
//
// The session itself is an HttpOnly cookie set by /api/auth; JavaScript never
// sees it. This context only knows WHO is logged in (from /api/auth?action=me)
// and reacts when the server says the session ended (401 not-logged-in).
// =============================================
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { getMe, getAuthConfig, logout as apiLogout, LOGGED_OUT_EVENT } from '../api/authApi';
import { syncCloudDevices } from '../api/cloudApi';
import { replaceDevices } from '../data/store';
import { setHealthAccount, clearHealthCache } from '../api/localHealth';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  // state: checking | in | out | error
  const [state, setState] = useState({ status: 'checking', user: null, error: '', loadError: '', notice: '' });
  const [registration, setRegistration] = useState('customer-id');

  /** Logged in: load this account's devices, then show the app. */
  const enter = useCallback(async (user) => {
    if (user?.role === 'admin') { // admins have no displays
      setHealthAccount('');
      replaceDevices([]);
      setState({ status: 'in', user, error: '', loadError: '', notice: '' });
      return;
    }
    setHealthAccount(user?.id); // display health is cached in localStorage per account
    const res = await syncCloudDevices();
    if (!res.ok) replaceDevices([]); // never show a stale or previous user's list
    setState({ status: 'in', user, error: '', loadError: res.ok ? '' : res.error, notice: '' });
  }, []);

  const check = useCallback(async () => {
    setState((s) => ({ ...s, status: 'checking' }));
    const me = await getMe();
    if (me.ok) await enter(me.user);
    else if (me.loggedOut) {
      setHealthAccount('');
      replaceDevices([]);
      setState({ status: 'out', user: null, error: '', loadError: '', notice: '' });
    } else setState({ status: 'error', user: null, error: me.error, loadError: '', notice: '' });
  }, [enter]);

  const logout = useCallback(async () => {
    const res = await apiLogout();
    clearHealthCache();
    // Previews and display connections must not survive for the next person using this browser: every
    // module that keeps some drops them on this event (as when the session ends by itself)
    window.dispatchEvent(new Event(LOGGED_OUT_EVENT));
    setState({
      status: 'out', user: null, error: '', loadError: '',
      // the session cookie can only be ended by the website: never claim it when that failed
      notice: res.ok ? 'You have been logged out.'
        : 'The website could not be reached, so you may still be signed in on this browser. Check the internet connection, reload the page and log out again.',
    });
  }, []);

  const reloadDevices = useCallback(async () => {
    const res = await syncCloudDevices();
    setState((s) => ({ ...s, loadError: res.ok ? '' : res.error }));
  }, []);

  useEffect(() => {
    getAuthConfig().then((c) => setRegistration(c.registration));
    check();
    // Session expired or revoked (logout elsewhere, password changed): back to login
    const onLoggedOut = () => {
      setHealthAccount('');
      replaceDevices([]);
      setState({ status: 'out', user: null, error: '', loadError: '', notice: 'Your session ended. Please log in again.' });
    };
    window.addEventListener(LOGGED_OUT_EVENT, onLoggedOut);
    return () => window.removeEventListener(LOGGED_OUT_EVENT, onLoggedOut);
  }, [check]);

  const value = useMemo(() => ({ ...state, registration, enter, check, logout, reloadDevices }), [state, registration, enter, check, logout, reloadDevices]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/** Null in LAN mode (no AuthProvider): there is no customer login there. */
export function useAuth() {
  return useContext(AuthContext);
}
