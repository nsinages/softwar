// =============================================
// N Signage — YouTube links played on the display
//
// The website never stores the link. It is wrapped in a tiny ".yt" file (JSON) and sent to the
// display like any photo or video (same Wi-Fi helper, remote WebRTC upload, or relay). The
// display keeps that file in its media folder, downloads the full video once with yt-dlp, and
// plays the downloaded copy in the playlist. Deleting the ".yt" file on the Media page removes it.
//
// Must stay in line with the Pi (N-Signage/mpv-agent/youtube.py parse_link).
// =============================================

export const YT_EXT = 'yt';
export const YT_MIME = 'application/json';
export const YT_MAX_BYTES = 2048;

const ID_RX = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);

/** The 11-character video id of a YouTube link, or '' when it is not a single YouTube video. */
export function youTubeId(input) {
  let text = String(input || '').trim();
  if (!text) return '';
  if (ID_RX.test(text)) return text;
  if (!/^[a-z]+:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try { url = new URL(text); } catch { return ''; }
  if (!/^https?:$/.test(url.protocol)) return '';
  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) return '';
  const parts = url.pathname.split('/').filter(Boolean);
  let id = '';
  if (host.endsWith('youtu.be')) id = parts[0] || '';
  else if (parts[0] === 'watch') id = url.searchParams.get('v') || '';
  else if (['shorts', 'embed', 'live', 'v', 'e'].includes(parts[0])) id = parts[1] || '';
  return ID_RX.test(id) ? id : '';
}

export function youTubeUrl(id) {
  return `https://www.youtube.com/watch?v=${id}`;
}

export function youTubeThumb(id) {
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

/** Content of a ".yt" file. */
export function youTubeLinkJson(id) {
  return JSON.stringify({ type: 'youtube', v: 1, url: youTubeUrl(id) });
}

/** Video id inside ".yt" file text, or ''. */
export function parseYouTubeLink(text) {
  try {
    const data = JSON.parse(String(text || ''));
    if (!data || data.type !== 'youtube') return '';
    return youTubeId(data.url);
  } catch {
    return '';
  }
}

/**
 * File name for a link: the customer's label, else "YouTube <date time>". Never the video id: the
 * cloud logs file names of transfers, and the link must stay on the display only.
 * Same character rules as safeMediaName.
 */
export function youTubeFileName(label = '', now = new Date()) {
  let stem = String(label || '').replace(/[^A-Za-z0-9._ ()-]/g, '_').replace(/\.{2,}/g, '.').replace(/^[^A-Za-z0-9]+/, '')
    .replace(/\.+$/, '').slice(0, 100).trim();
  if (!stem) {
    const p = (n) => String(n).padStart(2, '0');
    stem = `YouTube ${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}-${p(now.getMinutes())}-${p(now.getSeconds())}`;
  }
  return `${stem}.${YT_EXT}`;
}

/** The File sent to displays for a YouTube link. */
export function makeYouTubeFile(id, label = '') {
  return new File([youTubeLinkJson(id)], youTubeFileName(label), { type: YT_MIME, lastModified: Date.now() });
}
