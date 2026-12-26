// Where to go after signing in (?next=…): only a page of this website, never another site.
const BASE = 'https://site.invalid';
const AUTH_PAGE_RX = /^\/(login|register|forgot-password|recover|logout)(?![\w-])/;

export function safeNext(next, fallback = '/dashboard') {
  // Browsers read "\" as "/" and drop tabs and line breaks, so "/\evil.com" would mean "//evil.com"
  if (typeof next !== 'string' || !next.startsWith('/') || /[\\\p{Cc}]/u.test(next)) return fallback;
  let url;
  try { url = new URL(next, BASE); } catch { return fallback; }
  const path = `${url.pathname}${url.search}${url.hash}`;
  if (url.origin !== BASE || path.startsWith('//') || AUTH_PAGE_RX.test(path)) return fallback;
  return path;
}
