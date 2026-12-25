// =============================================
// N Signage — a tab left open keeps running the old website after an update (phones keep tabs for
// days). When the person comes back to the tab, compare the page's main script with the one the
// website serves now, and reload once if it changed. Static file only: no API request.
// =============================================

const ENTRY_RX = /\/assets\/index-[\w-]+\.js/;
const CHECK_EVERY = 60 * 1000;
const RELOADED_KEY = 'nsignage.reloadedFrom'; // one reload per old version: never a reload loop

/** Main script named in an index.html, or null. */
export const entryScript = (html) => ENTRY_RX.exec(String(html || ''))?.[0] || null;

/** True when the website now serves another version than the one running here. */
export async function newVersionAvailable(current, { fetchFn = (...a) => fetch(...a) } = {}) {
  if (!current) return false; // development server
  try {
    const res = await fetchFn('/', { cache: 'no-store', credentials: 'omit' });
    const served = res.ok ? entryScript(await res.text()) : null;
    return Boolean(served && served !== current);
  } catch {
    return false; // offline: keep working with this version
  }
}

/**
 * Look for a new version when the page opens and each time the tab is shown again.
 * @param {() => boolean} busy  true = work in progress (upload, chosen files): do not reload now
 * @returns stop function
 */
export function keepFresh(busy, { reload = () => window.location.reload() } = {}) {
  const current = entryScript(document.querySelector('script[type=module][src*="/assets/index-"]')?.getAttribute('src'));
  const alreadyReloaded = () => {
    try { return sessionStorage.getItem(RELOADED_KEY) === current; } catch { return true; }
  };
  let last = 0;
  const check = async () => {
    if (document.hidden || busy() || alreadyReloaded() || Date.now() - last < CHECK_EVERY) return;
    last = Date.now();
    if (await newVersionAvailable(current) && !busy()) {
      sessionStorage.setItem(RELOADED_KEY, current);
      reload();
    }
  };
  check();
  document.addEventListener('visibilitychange', check);
  return () => document.removeEventListener('visibilitychange', check);
}
