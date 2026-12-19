import { useEffect } from 'react';

/**
 * Keep the screen on while `active` (Screen Wake Lock API). A phone that turns its screen off
 * pauses the page, and a WebRTC upload then stops until the display gives up on it. The browser
 * drops the lock whenever the page is hidden, so it is asked for again when the page is visible.
 * Browsers without the API (or that refuse it, e.g. low battery) simply keep their normal behaviour.
 */
export function useWakeLock(active) {
  useEffect(() => {
    if (!active || typeof navigator === 'undefined' || !navigator.wakeLock?.request) return undefined;
    let lock = null;
    let stopped = false;
    const request = async () => {
      if (stopped || document.visibilityState !== 'visible' || (lock && !lock.released)) return;
      try {
        const l = await navigator.wakeLock.request('screen');
        if (stopped) l.release().catch(() => {});
        else lock = l;
      } catch { /* refused: nothing to do */ }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') request(); };
    request();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      document.removeEventListener('visibilitychange', onVisible);
      lock?.release().catch(() => {});
    };
  }, [active]);
}
