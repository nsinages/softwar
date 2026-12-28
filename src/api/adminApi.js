// =============================================
// N Signage — admin dashboard client (/api/admin, admin accounts only)
// =============================================
import axios from 'axios';
import { LOGGED_OUT_EVENT } from './authApi';

async function call(method, action, body) {
  try {
    const res = await axios({ method, url: `/api/admin?action=${action}`, data: body, timeout: 30000 });
    return { ok: true, ...res.data };
  } catch (error) {
    const data = error.response?.data;
    // Signed out elsewhere, or no longer an admin: back to the sign-in page
    if (error.response?.status === 401 || data?.reason === 'not-admin') window.dispatchEvent(new Event(LOGGED_OUT_EVENT));
    return {
      ok: false,
      reason: data?.reason,
      error: data?.error || (error.response ? 'Something went wrong. Please try again.' : 'Could not reach N-Signage. Check your internet connection.'),
    };
  }
}

export const getOverview = () => call('get', 'overview');
export const createCustomerId = (customerId, name) => call('post', 'create-id', { customerId, name });
export const cancelCustomerId = (id) => call('post', 'cancel-id', { id });
export const setCustomersActive = (userIds, active) => call('post', 'set-status', { userIds, active });
export const resetCustomerLogin = (userId) => call('post', 'reset-login', { userId });
