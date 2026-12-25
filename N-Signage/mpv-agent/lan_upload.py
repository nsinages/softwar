#!/usr/bin/env python3
"""N-Signage same-Wi-Fi upload helper page, served by the Pi's own Flask API (port 5000).

Why this exists: the website (https://software.nsinages.in) is HTTPS and the Pi's API is plain
HTTP on the local network, so browsers block the website from sending files to the Pi directly
("mixed content"). Instead the website opens THIS page (http://<pi-ip>:5000/lan-upload) in a
small window and hands it the selected file with window.postMessage. This page then uploads
the file to its own /api/upload on the local network and reports progress and the result back.
The same page also makes small previews (images, and the first frame of videos) of the files the
website asks for and hands them back the same way, for the website's Media page.
It also serves /lan-thumb/<file>: a small JPEG preview (first frame for videos), made with ffmpeg
and cached on the Pi, which the website loads directly once the browser has been allowed to reach
local-network devices (Chrome "Local Network Access"), so the Media page shows pictures by itself.
No tunnel and no cloud storage are involved: the bytes go phone/PC -> Pi over the Wi-Fi only.

Freeze (/lan-freeze): the website's Freeze button makes the display show ONE image, or play ONE
video (also a YouTube link) on repeat, until Unfreeze.
The choice is kept only on this Pi (data/freeze.json, never in the cloud database); player.py and
durations.lua read it. GET says what is frozen; POST {"deviceId", "file"} sets it (file null =
unfreeze). The website calls it directly (Local Network Access) or through this page's window
(message ns-lan-freeze), the same two ways it loads previews.

Delete (/lan-delete): the website's Media page deletes one or many files at once, straight on this
Pi, instead of waiting for the cloud agent's next sync. POST {"deviceId", "files": [names]}.

Large files: the page sends a file in parts of 8 MB (/lan-part, then /lan-part-finish), so the
browser never holds the whole file in memory and there is no size limit but the display's free
space. A dropped connection continues at the part where it stopped. Needs app.py with
NSIGNAGE_STORE; with an older app.py the page sends the file in one /api/upload request as before.

Safety:
  - Files are accepted ONLY from the window that opened this page, and ONLY when that window's
    origin is one of ALLOWED_ORIGINS (checked on every message).
  - The page uploads only to its own origin (the Pi it is served by).
  - It reports this Pi's device id so the website can refuse a different Pi at the same IP.
  - Strict CSP, no framing.
  - /lan-freeze POST: refused from other websites (Origin must be the N-Signage website or this
    page), and when the device id sent does not match this Pi. /lan-delete has the same checks and
    removes only media files directly in the media folder. Only an image or video that is
    on the Pi can be frozen.

Install (MPV Pi, guide layout): copy next to app.py (/home/ns/n-signage/app/lan_upload.py) and
add to app.py after `app = Flask(__name__)`:

    import lan_upload
    lan_upload.register(app)
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path

from flask import Response, abort, jsonify, request, send_file

IDENTITY = Path('/home/ns/n-signage/data/device_identity.json')
ALLOWED_ORIGINS = (
    'https://software.nsinages.in',
    'http://localhost:5173',   # website dev server on the staff PC
)
# Website dev server on the staff PC, on any port (Vite picks 5174, 5175... when 5173 is busy).
# Only a program on the same computer as the browser can have this origin.
LOCAL_DEV_RX = re.compile(r'^http://(localhost|127\.0\.0\.1)(:\d{1,5})?$')
DEVICE_RX = re.compile(r'^[0-9a-f]{16}$')
MEDIA_DIR = Path('/home/ns/n-signage/media')
THUMB_DIR = Path('/home/ns/n-signage/data/thumbs')
YOUTUBE_DIR = Path('/home/ns/n-signage/data/youtube')
FREEZE = Path('/home/ns/n-signage/data/freeze.json')
THUMB_SIZE = 480                    # longest side, pixels
THUMB_KEEP_DAYS = 30
VIDEO_EXT = {'.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi'}
IMAGE_EXT = {'.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'}
# What can be frozen: images, videos the player plays, and YouTube links (their downloaded video).
MEDIA_EXT = IMAGE_EXT | VIDEO_EXT | {'.yt'}
PART_BYTES = 8 * 1024 * 1024         # one part of an upload (kept in memory while it arrives)
PART_KEEP_S = 6 * 3600              # an upload that stopped for longer is thrown away
STORAGE_MARGIN = 64 * 1024 * 1024   # always left free on the card
PART_ID_RX = re.compile(r'^[0-9a-z]{16,40}$')
_part_lock = threading.Lock()
MAX_DELETE = 500                    # files per /lan-delete request
FREEZE_EXT = IMAGE_EXT | {'.mp4', '.mkv', '.mov', '.avi', '.webm', '.yt'}
_thumb_lock = threading.Lock()      # one ffmpeg at a time: the Pi is also playing video

PAGE = r"""<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>N-Signage upload</title>
<style>
 body{font-family:system-ui,sans-serif;background:#f4f5f7;margin:0;padding:16px;color:#1d2330}
 .card{max-width:420px;margin:24px auto;background:#fff;border-radius:12px;padding:22px;box-shadow:0 2px 10px #0001}
 h1{font-size:1.15rem;margin:0 0 6px} p{margin:6px 0;line-height:1.45;color:#445}
 .bar{height:10px;background:#e4e7ee;border-radius:6px;overflow:hidden;margin:14px 0 6px}
 .bar i{display:block;height:100%;width:0;background:#f47721;transition:width .2s}
 .ok{color:#14532d}.err{color:#991b1b} small{color:#778}
</style></head>
<body data-device="__DEVICE__" data-allowed="__ALLOWED__" data-part="__PART__">
<div class="card">
 <h1>N-Signage: sending to this display</h1>
 <p id="msg">Connecting to the N-Signage website...</p>
 <div class="bar"><i id="bar"></i></div>
 <small id="sub">Keep this window open. It closes by itself when the upload is finished.</small>
</div>
<script>
(function () {
  var deviceId = document.body.dataset.device;
  var allowed = document.body.dataset.allowed.split(' ');
  var parentOrigin = new URLSearchParams(location.search).get('o') || '';
  var msg = document.getElementById('msg'), bar = document.getElementById('bar'), sub = document.getElementById('sub');
  var xhr = null, started = false;
  function say(text, cls) { msg.textContent = text; msg.className = cls || ''; }
  function tell(data) { try { window.opener.postMessage(data, parentOrigin); } catch (e) {} }

  var localDev = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(parentOrigin);
  if (!window.opener || (allowed.indexOf(parentOrigin) < 0 && !localDev)) {
    say('Open this page from the N-Signage website (Upload Media).', 'err');
    sub.textContent = '';
    return;
  }

  function verify(name, size, done) {
    var h = new XMLHttpRequest();
    h.open('HEAD', '/media/' + encodeURIComponent(name));
    h.onload = function () { done(h.status === 200 && Number(h.getResponseHeader('Content-Length')) === size); };
    h.onerror = function () { done(false); };
    h.send();
  }

  // The file goes in parts, each read from disk just before it is sent: any size works, also on a
  // phone. A part that fails is sent again (the display says where to continue).
  var PART = Number(document.body.dataset.part) || 0, cancelled = false;
  function uploadParts(id, file) {
    var off = 0, fails = 0, startedAt = Date.now();
    var key = Array.prototype.map.call(crypto.getRandomValues(new Uint8Array(12)), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    var query = '?id=' + key + '&size=' + file.size + '&name=' + encodeURIComponent(file.name);
    var fail = function (text) {
      say('Upload failed: ' + text, 'err');
      tell({ type: 'ns-lan-result', id: id, ok: false, error: text });
      drop();
    };
    var drop = function () { try { navigator.sendBeacon('/lan-part-cancel' + query); } catch (e) {} };
    var progress = function (n) {
      bar.style.width = Math.round(n / file.size * 100) + '%';
      tell({ type: 'ns-lan-progress', id: id, loaded: n, total: file.size });
    };
    var lost = function () {
      if (cancelled) return;
      fails++;
      if (fails > (off ? 20 : 3)) {
        var pct = Math.round(off / file.size * 100), secs = Math.round((Date.now() - startedAt) / 1000);
        fail(off === 0
          ? 'The upload could not start (0% sent after ' + secs + ' s). Check this computer is on the same network as the display; '
            + 'if it is, antivirus web protection, a VPN / proxy or a browser extension may be blocking it.'
          : 'Connection to the display was lost at ' + pct + '% (after ' + secs + ' s). The Wi-Fi / network dropped: '
            + 'move closer to the router, or use the same Wi-Fi as the display, and try again.');
        return;
      }
      say('Connection interrupted. Continuing "' + file.name + '"...');
      setTimeout(next, Math.min(1000 * fails, 5000));
    };
    var parse = function (x) { try { return JSON.parse(x.responseText || '{}') || {}; } catch (e) { return {}; } };
    function next() {
      if (cancelled) return;
      if (off >= file.size) { finish(); return; }
      file.slice(off, off + PART).arrayBuffer().then(function (buf) {
        if (cancelled) return;
        say('Uploading "' + file.name + '"...');
        xhr = new XMLHttpRequest();
        xhr.open('POST', '/lan-part' + query + '&offset=' + off);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.timeout = 180000;
        var at = off;
        xhr.upload.onprogress = function (e) { progress(Math.min(file.size, at + e.loaded)); };
        xhr.onload = function () {
          var body = parse(xhr);
          if ((xhr.status === 200 || xhr.status === 409) && typeof body.received === 'number') {
            if (body.received > at) fails = 0;
            else if (++fails > 20) { fail('The display did not accept the file.'); return; }
            off = body.received;
            progress(off);
            next();
          } else if (xhr.status >= 400 && xhr.status < 500 || xhr.status === 507) {
            fail('The display could not save the file: ' + (body.error || 'HTTP ' + xhr.status) + '.');
          } else lost();
        };
        xhr.onerror = xhr.ontimeout = lost;
        xhr.send(buf);
      }, function () { fail('The browser could not read "' + file.name + '". Choose the file again and retry.'); });
    }
    function finish() {
      say('Uploaded. The display is saving the file (videos may be converted, this can take a while)...');
      tell({ type: 'ns-lan-processing', id: id });
      xhr = new XMLHttpRequest();
      xhr.open('POST', '/lan-part-finish' + query);
      xhr.onload = function () { saved(id, file, xhr); };
      xhr.onerror = function () {
        if (!cancelled) fail('The connection dropped while the display was saving the file. Check its media list before sending again.');
      };
      xhr.send();
    }
    window.addEventListener('pagehide', function () { if (off < file.size) drop(); });
    abortParts = function () { cancelled = true; if (xhr) xhr.abort(); drop(); say('Cancelled.', 'err'); };
    progress(0);
    next();
  }
  var abortParts = null;

  // The display's answer to a finished upload
  function saved(id, file, xhr) {
    var body = {};
    try { body = JSON.parse(xhr.responseText || '{}'); } catch (e) {}
    if (xhr.status !== 201 || typeof body.saved !== 'string') {
      var err = (body && body.error) ? body.error : ('the display answered HTTP ' + xhr.status);
      say('Upload failed: ' + err, 'err');
      tell({ type: 'ns-lan-result', id: id, ok: false, error: 'The display could not save the file: ' + err + '.' });
      return;
    }
    var finish = function (ok) {
      if (ok) { bar.style.width = '100%'; say('Saved on the display as "' + body.saved + '".', 'ok'); }
      else say('The display saved "' + body.saved + '" but it could not be checked.', 'err');
      tell({ type: 'ns-lan-result', id: id, ok: ok, savedAs: body.saved, converted: Boolean(body.converted),
             error: ok ? undefined : 'The display saved "' + body.saved + '" but its size could not be checked.' });
    };
    if (body.converted) finish(true);          // converted video: size differs from the original by design
    else verify(body.saved, file.size, finish);
  }

  // Chrome refuses (net::ERR_ACCESS_DENIED) to upload a file from disk that was picked on another
  // site (the website). Read it into memory here first and upload that copy.
  function upload(id, file) {
    if (!(file instanceof Blob) || !file.name) { tell({ type: 'ns-lan-result', id: id, ok: false, error: 'No file received.' }); return; }
    started = true;
    if (PART && file.size && !/\.yt$/i.test(file.name)) { uploadParts(id, file); return; }
    say('Reading "' + file.name + '"...');
    file.arrayBuffer().then(function (buf) {
      send(id, new File([buf], file.name, { type: file.type || 'application/octet-stream' }));
    }, function () {
      say('Upload failed: the browser could not read the file.', 'err');
      tell({ type: 'ns-lan-result', id: id, ok: false, error: 'The browser could not read "' + file.name + '". Choose the file again and retry.' });
    });
  }

  function send(id, file) {
    say('Uploading "' + file.name + '"...');
    bar.style.width = '0';
    var form = new FormData();
    form.append('file', file, file.name);
    xhr = new XMLHttpRequest();
    var sent = 0, startedAt = Date.now();
    xhr.open('POST', '/api/upload');
    xhr.upload.onprogress = function (e) {
      if (!e.lengthComputable) return;
      sent = e.loaded;
      bar.style.width = Math.round(e.loaded / e.total * 100) + '%';
      tell({ type: 'ns-lan-progress', id: id, loaded: e.loaded, total: e.total });
    };
    xhr.upload.onload = function () {
      say('Uploaded. The display is saving the file (videos may be converted, this can take a while)...');
      tell({ type: 'ns-lan-processing', id: id });
    };
    xhr.onload = function () { saved(id, file, xhr); };
    xhr.onerror = function () {
      // Say where it stopped: at 0% something on this computer blocked it; part way, the network dropped.
      var pct = file.size ? Math.round(sent / file.size * 100) : 0;
      var secs = Math.round((Date.now() - startedAt) / 1000);
      var why = sent === 0
        ? 'The upload could not start (0% sent after ' + secs + ' s). Check this computer is on the same network as the display; '
          + 'if it is, antivirus web protection, a VPN / proxy or a browser extension may be blocking it.'
        : 'Connection to the display was lost at ' + pct + '% (after ' + secs + ' s). The Wi-Fi / network dropped: '
          + 'move closer to the router, or use the same Wi-Fi as the display, and try again.';
      say('Upload failed: ' + why, 'err');
      tell({ type: 'ns-lan-result', id: id, ok: false, error: why });
    };
    xhr.onabort = function () { say('Cancelled.', 'err'); };
    xhr.send(form);
  }

  // ---- Previews: draw each file small on a canvas here (same origin as the media) ----
  var THUMB_MAX = 640, THUMB_TIMEOUT = 20000;
  function toThumb(source, w, h, done) {
    if (!w || !h) { done(null); return; }
    var scale = Math.min(1, THUMB_MAX / Math.max(w, h));
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale)); c.height = Math.max(1, Math.round(h * scale));
    try { c.getContext('2d').drawImage(source, 0, 0, c.width, c.height); } catch (e) { done(null); return; }
    c.toBlob(function (b) { done(b); }, 'image/jpeg', 0.82);
  }
  function thumbOf(name, done) {
    var url = '/media/' + encodeURIComponent(name), finished = false, timer;
    function end(blob) { if (finished) return; finished = true; clearTimeout(timer); done(blob); }
    timer = setTimeout(function () { end(null); }, THUMB_TIMEOUT);
    if (/\.(mp4|m4v|webm|mov|mkv)$/i.test(name)) {
      var v = document.createElement('video');
      v.muted = true; v.preload = 'auto'; v.playsInline = true;
      v.onloadedmetadata = function () { v.currentTime = Math.min(1, (v.duration || 0) / 10); };
      v.onseeked = function () { toThumb(v, v.videoWidth, v.videoHeight, function (b) { v.removeAttribute('src'); v.load(); end(b); }); };
      v.onerror = function () { end(null); };
      v.src = url;
    } else {
      var img = new Image();
      img.onload = function () { toThumb(img, img.naturalWidth, img.naturalHeight, end); };
      img.onerror = function () { end(null); };
      img.src = url;
    }
  }
  function previews(id, names) {
    started = true;
    names = (Array.isArray(names) ? names : []).filter(function (n) { return typeof n === 'string' && n && n.indexOf('/') < 0; }).slice(0, 200);
    var next = 0, active = 0, finishedCount = 0;
    say('Loading previews (0 of ' + names.length + ')...');
    sub.textContent = 'Keep this window open. It closes by itself when the previews are ready.';
    function pump() {
      if (finishedCount === names.length) { bar.style.width = '100%'; say('Previews ready.', 'ok'); tell({ type: 'ns-lan-thumbs-done', id: id }); return; }
      while (active < 2 && next < names.length) {
        (function (name) {
          active++;
          thumbOf(name, function (blob) {
            active--; finishedCount++;
            bar.style.width = Math.round(finishedCount / names.length * 100) + '%';
            say('Loading previews (' + finishedCount + ' of ' + names.length + ')...');
            tell({ type: 'ns-lan-thumb', id: id, name: name, ok: Boolean(blob), blob: blob || undefined });
            pump();
          });
        })(names[next++]);
      }
    }
    pump();
  }

  // ---- Full file for the website's preview window (kept only in that tab's memory) ----
  function wholeFile(id, name) {
    started = true;
    if (typeof name !== 'string' || !name || name.indexOf('/') >= 0) { tell({ type: 'ns-lan-file', id: id, ok: false, error: 'Bad file name.' }); return; }
    say('Opening "' + name + '"...');
    sub.textContent = 'Keep this window open. It closes by itself.';
    var x = new XMLHttpRequest();
    x.open('GET', '/media/' + encodeURIComponent(name));
    x.responseType = 'blob';
    x.onprogress = function (e) { if (e.lengthComputable) bar.style.width = Math.round(e.loaded / e.total * 100) + '%'; };
    x.onload = function () {
      if (x.status !== 200) { tell({ type: 'ns-lan-file', id: id, ok: false, error: 'The display answered HTTP ' + x.status + '.' }); return; }
      bar.style.width = '100%'; say('Done.', 'ok');
      tell({ type: 'ns-lan-file', id: id, ok: true, blob: x.response });
    };
    x.onerror = function () { tell({ type: 'ns-lan-file', id: id, ok: false, error: 'Connection to the display was lost.' }); };
    x.send();
  }

  // ---- Freeze: show only one image on the display (kept on this Pi) ----
  function freeze(id, op, file) {
    started = true;
    var set = op === 'set';
    say(set ? (file ? 'Freezing the display on "' + file + '"...' : 'Unfreezing the display...') : 'Checking the display...');
    sub.textContent = 'Keep this window open. It closes by itself.';
    var x = new XMLHttpRequest();
    x.open(set ? 'POST' : 'GET', '/lan-freeze');
    x.onload = function () {
      var body = {};
      try { body = JSON.parse(x.responseText || '{}'); } catch (e) {}
      if (x.status !== 200) {
        tell({ type: 'ns-lan-freeze', id: id, ok: false, error: body.error || ('The display answered HTTP ' + x.status + '.') });
        return;
      }
      bar.style.width = '100%'; say('Done.', 'ok');
      tell({ type: 'ns-lan-freeze', id: id, ok: true, file: body.file || null, deviceId: body.deviceId });
    };
    x.onerror = function () { tell({ type: 'ns-lan-freeze', id: id, ok: false, error: 'Connection to the display was lost.' }); };
    if (set) {
      x.setRequestHeader('Content-Type', 'text/plain');
      x.send(JSON.stringify({ deviceId: deviceId, file: typeof file === 'string' && file ? file : null }));
    } else x.send();
  }

  window.addEventListener('message', function (e) {
    if (e.origin !== parentOrigin || e.source !== window.opener) return;
    var m = e.data || {};
    if (m.type === 'ns-lan-thumbs' && !started) previews(m.id, m.names);
    else if (m.type === 'ns-lan-file' && !started) wholeFile(m.id, m.name);
    else if (m.type === 'ns-lan-upload' && !started) upload(m.id, m.file);
    else if (m.type === 'ns-lan-freeze' && !started) freeze(m.id, m.op, m.file);
    else if (m.type === 'ns-lan-cancel' && abortParts) abortParts();
    else if (m.type === 'ns-lan-cancel' && xhr) xhr.abort();
  });

  // Announce ourselves (repeat briefly in case the website was busy)
  var tries = 0;
  (function hello() {
    if (started || tries++ > 20) return;
    tell({ type: 'ns-lan-ready', v: 1, deviceId: deviceId });
    setTimeout(hello, 500);
  })();
})();
</script>
</body></html>"""

HEADERS = {
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                               "connect-src 'self'; img-src 'self'; media-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
}


def device_id():
    try:
        value = json.loads(IDENTITY.read_text()).get('device_id', '')
    except (OSError, ValueError, AttributeError):
        return ''
    return value if DEVICE_RX.fullmatch(value or '') else ''


def render(parts=False):
    return (PAGE.replace('__DEVICE__', device_id()).replace('__ALLOWED__', ' '.join(ALLOWED_ORIGINS))
            .replace('__PART__', str(PART_BYTES if parts else 0)))


def _make_thumb(src, out, video):
    scale = f"scale='if(gt(iw,ih),min({THUMB_SIZE},iw),-2)':'if(gt(iw,ih),-2,min({THUMB_SIZE},ih))'"
    tmp = out.with_suffix('.tmp.jpg')
    for seek in (['-ss', '1'], []) if video else ([],):
        cmd = ['ffmpeg', '-nostdin', '-v', 'error', '-y', *seek, '-i', str(src),
               '-frames:v', '1', '-vf', scale, '-q:v', '5', str(tmp)]
        try:
            subprocess.run(cmd, timeout=40, check=True, capture_output=True)
        except (subprocess.SubprocessError, OSError):
            continue
        if tmp.exists() and tmp.stat().st_size > 0:   # a video shorter than 1 s gives no frame at -ss 1
            os.replace(tmp, out)
            return True
    tmp.unlink(missing_ok=True)
    return False


def _prune_thumbs():
    cutoff = time.time() - THUMB_KEEP_DAYS * 86400
    for f in THUMB_DIR.glob('*.jpg'):
        try:
            if f.stat().st_atime < cutoff and f.stat().st_mtime < cutoff:
                f.unlink()
        except OSError:
            pass


def _youtube_video(link):
    """Downloaded video of a YouTube link file (.yt), or None while it is not downloaded yet."""
    try:
        import youtube   # same folder (app/youtube.py), optional
    except ImportError:
        return None
    vid = youtube.read_link(str(link))
    video = YOUTUBE_DIR / f'{vid}.mp4' if vid else None
    return video if video and video.is_file() else None


def thumbnail(name):
    """Path of a cached JPEG preview of media file `name`, made on first use; None if impossible."""
    if not name or '/' in name or '\\' in name or name.startswith('.'):
        return None
    src = MEDIA_DIR / name
    ext = src.suffix.lower()
    if ext == '.yt' and src.is_file():       # YouTube link: preview of its downloaded video
        src, ext = _youtube_video(src), '.mp4'
        if src is None:
            return None
    if ext not in VIDEO_EXT | IMAGE_EXT or not src.is_file():
        return None
    st = src.stat()
    key = hashlib.sha1(f'{name}|{st.st_size}|{st.st_mtime_ns}|{THUMB_SIZE}'.encode()).hexdigest()
    out = THUMB_DIR / f'{key}.jpg'
    if out.exists():
        return out
    with _thumb_lock:
        if out.exists():
            return out
        THUMB_DIR.mkdir(parents=True, exist_ok=True)
        if not _make_thumb(src, out, ext in VIDEO_EXT):
            return None
        _prune_thumbs()
    return out


def _valid_name(name):
    return isinstance(name, str) and bool(name) and '/' not in name and '\\' not in name and not name.startswith('.')


def frozen_file():
    """File the display is frozen on, or None. A freeze whose file was deleted counts as none."""
    try:
        name = json.loads(FREEZE.read_text()).get('file')
    except (OSError, ValueError, AttributeError):
        return None
    if not _valid_name(name) or Path(name).suffix.lower() not in FREEZE_EXT or not (MEDIA_DIR / name).is_file():
        return None
    return name


def set_freeze(name):
    """Freeze the display on image `name` (None = unfreeze). Atomic: the player never reads half a file."""
    if name is None:
        FREEZE.unlink(missing_ok=True)
        return
    FREEZE.parent.mkdir(parents=True, exist_ok=True)
    tmp = FREEZE.with_name('.freeze.json.tmp')
    tmp.write_text(json.dumps({'file': name, 'since': int(time.time())}))
    os.replace(tmp, FREEZE)


def _origin_allowed(origin):
    # Browsers send Origin on every POST: refuse other websites (a page could otherwise freeze the
    # display through a visitor's browser). No Origin = a tool on the network, like /api/upload.
    if not origin:
        return True
    return origin in ALLOWED_ORIGINS or bool(LOCAL_DEV_RX.fullmatch(origin)) or origin == f'http://{request.host}'


def freeze_request(body):
    """Apply a POST /lan-freeze body. Returns (http status, reply dict)."""
    me = device_id()
    if not isinstance(body, dict):
        return 400, {'error': 'Bad request.'}
    if body.get('deviceId') != me or not me:
        return 409, {'error': 'This is a different display than the one chosen on the website.', 'deviceId': me}
    name = body.get('file')
    if name is None:
        set_freeze(None)
        return 200, {'ok': True, 'deviceId': me, 'file': None}
    if not _valid_name(name) or Path(name).suffix.lower() not in FREEZE_EXT:
        return 400, {'error': 'Only an image or a video can be frozen.', 'deviceId': me}
    if not (MEDIA_DIR / name).is_file():
        return 404, {'error': f'"{name}" is no longer on the display.', 'deviceId': me}
    set_freeze(name)
    return 200, {'ok': True, 'deviceId': me, 'file': name}


def delete_request(body):
    """Apply a POST /lan-delete body. Returns (http status, reply dict). A missing file counts as deleted."""
    me = device_id()
    if not isinstance(body, dict):
        return 400, {'error': 'Bad request.'}
    if body.get('deviceId') != me or not me:
        return 409, {'error': 'This is a different display than the one chosen on the website.', 'deviceId': me}
    names = body.get('files')
    if not isinstance(names, list) or not 0 < len(names) <= MAX_DELETE:
        return 400, {'error': f'Choose 1 to {MAX_DELETE} files.', 'deviceId': me}
    if not all(_valid_name(n) and '\0' not in n and Path(n).suffix.lower() in MEDIA_EXT for n in names):
        return 400, {'error': 'Bad file name.', 'deviceId': me}
    deleted, failed = [], []
    for name in dict.fromkeys(names):
        try:
            (MEDIA_DIR / name).unlink(missing_ok=True)
            deleted.append(name)
        except OSError:
            failed.append({'name': name, 'error': 'The display could not delete it.'})
    return 200, {'ok': True, 'deviceId': me, 'deleted': deleted, 'failed': failed}


def _part_path(args):
    """(path, name, size) of an upload sent in parts, or None when the request is not a valid one."""
    key, name, size = args.get('id', ''), args.get('name', ''), args.get('size', '')
    if not PART_ID_RX.fullmatch(key) or not re.fullmatch(r'[1-9][0-9]{0,15}', size):
        return None
    return MEDIA_DIR / f'.upload_{key}.part', name, int(size)


def receive_part(args, data):
    """Add one part to an upload. Returns (http status, reply dict); `received` = where to continue."""
    parsed = _part_path(args)
    offset = args.get('offset', '')
    if not parsed or not re.fullmatch(r'[0-9]{1,16}', offset) or not data:
        return 400, {'error': 'bad request'}
    path, name, size = parsed
    offset = int(offset)
    if Path(name).suffix.lower() not in FREEZE_EXT - {'.yt'}:   # what app.py saves
        return 400, {'error': 'unsupported file type'}
    with _part_lock:
        MEDIA_DIR.mkdir(parents=True, exist_ok=True)
        have = path.stat().st_size if path.exists() else 0
        if offset != have:
            return 409, {'received': have}
        if offset + len(data) > size:
            return 400, {'error': 'the file is larger than announced'}
        if offset == 0:
            for old in MEDIA_DIR.glob('.upload_*.part'):   # uploads that were given up
                try:
                    if time.time() - old.stat().st_mtime > PART_KEEP_S:
                        old.unlink()
                except OSError:
                    pass
        if size - offset + STORAGE_MARGIN > shutil.disk_usage(MEDIA_DIR).free:
            path.unlink(missing_ok=True)
            return 507, {'error': 'not enough free storage on the display. Delete some media and try again'}
        try:
            with open(path, 'ab') as fh:
                fh.write(data)
        except OSError:                                   # card full: keep only whole parts
            os.truncate(path, have)
            return 507, {'error': 'the display could not write the file (storage full?)'}
    return 200, {'received': offset + len(data)}


def register(app):
    def refused():
        if not _origin_allowed(request.headers.get('Origin', '')):
            return jsonify(error='Not allowed from this website.'), 403
        if not app.config.get('NSIGNAGE_STORE'):
            abort(404)
        return None

    @app.post('/lan-part')
    def lan_part():
        no = refused()
        if no:
            return no
        if not 0 < (request.content_length or 0) <= PART_BYTES:
            return jsonify(error='bad request'), 400
        status, reply = receive_part(request.args, request.get_data(cache=False))
        return jsonify(reply), status

    @app.post('/lan-part-finish')
    def lan_part_finish():
        no = refused()
        if no:
            return no
        parsed = _part_path(request.args)
        if not parsed:
            return jsonify(error='bad request'), 400
        path, name, size = parsed
        with _part_lock:
            if not path.is_file() or path.stat().st_size != size:
                return jsonify(error='the file did not arrive completely'), 409
            ready = path.with_name(f'.upload_{path.name[8:-5]}_done.part')   # a second finish finds nothing
            os.replace(path, ready)
        return app.config['NSIGNAGE_STORE'](str(ready), name)

    @app.post('/lan-part-cancel')
    def lan_part_cancel():
        no = refused()
        if no:
            return no
        parsed = _part_path(request.args)
        if parsed:
            with _part_lock:
                parsed[0].unlink(missing_ok=True)
        return Response(status=204)

    @app.get('/lan-thumb/<path:name>')
    def lan_thumb(name):
        path = thumbnail(name)
        if not path:
            abort(404)
        resp = send_file(path, mimetype='image/jpeg', conditional=True)
        resp.headers['Cache-Control'] = 'private, max-age=86400'
        resp.headers['X-Content-Type-Options'] = 'nosniff'
        return resp

    @app.route('/lan-freeze', methods=['GET', 'POST', 'OPTIONS'])
    def lan_freeze():
        no_store = {'Cache-Control': 'no-store'}
        if request.method == 'OPTIONS':
            return Response(status=204, headers={**no_store, 'Access-Control-Allow-Methods': 'GET, POST',
                                                 'Access-Control-Allow-Headers': 'Content-Type'})
        if request.method == 'GET':
            return jsonify(deviceId=device_id(), file=frozen_file()), 200, no_store
        if not _origin_allowed(request.headers.get('Origin', '')):
            return jsonify(error='Not allowed from this website.'), 403, no_store
        try:
            body = json.loads(request.get_data(cache=False, as_text=True) or '{}')
        except ValueError:
            body = None
        status, reply = freeze_request(body)
        return jsonify(reply), status, no_store

    @app.post('/lan-delete')
    def lan_delete():
        no_store = {'Cache-Control': 'no-store'}
        if not _origin_allowed(request.headers.get('Origin', '')):
            return jsonify(error='Not allowed from this website.'), 403, no_store
        try:
            body = json.loads(request.get_data(cache=False, as_text=True) or '{}')
        except ValueError:
            body = None
        status, reply = delete_request(body)
        return jsonify(reply), status, no_store

    @app.get('/lan-upload')
    def lan_upload_page():
        return Response(render(parts=bool(app.config.get('NSIGNAGE_STORE'))), mimetype='text/html', headers=HEADERS)
