#!/usr/bin/env python3
"""N-Signage: YouTube links played on the display.

The website sends a YouTube link as a tiny ".yt" file (JSON: {"type":"youtube","v":1,"url":...})
through the normal upload paths (same Wi-Fi helper, remote WebRTC, relay). The link is kept ONLY
here, in the media folder; the cloud database never holds it.

  - Flask API (app.py):   register(app) checks every uploaded ".yt" file before it is saved.
  - Player (player.py):   Cache.resolve(<file>.yt) gives the downloaded video, or None while the
                          download runs in the background (one at a time, full video, H.264 MP4).
  - Delete the ".yt" file on the website's Media page: the player removes the downloaded video.

Downloads go to /home/ns/n-signage/data/youtube/<video id>.mp4 with yt-dlp (a current one is
needed: YouTube changes often; install-youtube.sh puts it in the venv). Status for each video is
written to data/youtube/status.json.

Must stay in line with the website (shared/youtube.js youTubeId / parseYouTubeLink).
"""
import json
import os
import re
import shutil
import subprocess
import threading
import time
from urllib.parse import parse_qs, urlsplit

YT_EXT = '.yt'
MAX_LINK_BYTES = 2048

BASE_DIR = '/home/ns/n-signage'
ID_RX = re.compile(r'^[A-Za-z0-9_-]{11}$')
HOSTS = {
    'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
    'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
}

MIN_FREE_BYTES = 1024 * 1024 * 1024        # keep 1 GB free on the SD card
MAX_FILESIZE = '4G'                        # yt-dlp --max-filesize
DOWNLOAD_TIMEOUT = 4 * 3600                # one video, seconds
RETRY_DELAYS = (120, 600, 1800, 3600, 3 * 3600, 6 * 3600)


# ---------------------------------------------------------------- links

def video_id(url):
    """11-character id of a single YouTube video link, or ''."""
    text = str(url or '').strip()
    if ID_RX.fullmatch(text):
        return text
    if not re.match(r'^[a-z]+://', text, re.I):
        text = 'https://' + text
    try:
        parts = urlsplit(text)
    except ValueError:
        return ''
    if parts.scheme.lower() not in ('http', 'https'):
        return ''
    host = (parts.hostname or '').lower()
    if host not in HOSTS:
        return ''
    path = [p for p in parts.path.split('/') if p]
    vid = ''
    if host.endswith('youtu.be'):
        vid = path[0] if path else ''
    elif path[:1] == ['watch']:
        vid = (parse_qs(parts.query).get('v') or [''])[0]
    elif path[:1] and path[0] in ('shorts', 'embed', 'live', 'v', 'e') and len(path) > 1:
        vid = path[1]
    return vid if ID_RX.fullmatch(vid or '') else ''


def canonical_url(vid):
    return 'https://www.youtube.com/watch?v=' + vid


def parse_link(data):
    """Video id inside ".yt" file content (bytes or str), or '' when it is not a valid link file."""
    if isinstance(data, (bytes, bytearray)):
        if len(data) > MAX_LINK_BYTES:
            return ''
        try:
            data = data.decode('utf-8')
        except UnicodeDecodeError:
            return ''
    try:
        obj = json.loads(data)
    except (TypeError, ValueError):
        return ''
    if not isinstance(obj, dict) or obj.get('type') != 'youtube':
        return ''
    return video_id(obj.get('url'))


def read_link(path):
    try:
        with open(path, 'rb') as fh:
            return parse_link(fh.read(MAX_LINK_BYTES + 1))
    except OSError:
        return ''


def is_link(name):
    return os.path.splitext(str(name))[1].lower() == YT_EXT


# ---------------------------------------------------------------- tools

def find_ytdlp(base_dir=BASE_DIR):
    env = os.environ.get('NSIGNAGE_YTDLP')
    if env:
        return env
    for cand in (os.path.join(base_dir, 'venv', 'bin', 'yt-dlp'), os.path.join(base_dir, 'bin', 'yt-dlp')):
        if os.access(cand, os.X_OK):
            return cand
    return shutil.which('yt-dlp') or ''


def default_max_height():
    env = os.environ.get('NSIGNAGE_YT_MAX_HEIGHT', '')
    if env.isdigit() and 144 <= int(env) <= 2160:
        return int(env)
    try:
        with open('/proc/device-tree/model', 'rb') as fh:
            model = fh.read().decode(errors='replace')
    except OSError:
        model = ''
    # Pi 3 / Zero / 2 decode in software (player uses --hwdec=no): 720p plays smoothly, 1080p does not
    if re.search(r'Raspberry Pi (Zero|2|3)\b', model):
        return 720
    return 1080


def format_selector(h):
    """H.264 video (the only codec the player plays) up to h lines, 30 fps preferred, AAC audio."""
    return '/'.join([
        f'bv*[vcodec^=avc1][height<={h}][fps<=30]+ba[acodec^=mp4a]',
        f'bv*[vcodec^=avc1][height<={h}]+ba[acodec^=mp4a]',
        f'b[vcodec^=avc1][height<={h}]',
        f'bv*[vcodec^=avc1][height<={h}]+ba',
        f'bv*[height<={h}]+ba',      # no H.264 offered: converted below
        f'b[height<={h}]',
        'b',
    ])


def video_codec(path):
    try:
        r = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                            'stream=codec_name', '-of', 'default=noprint_wrappers=1:nokey=1', path],
                           capture_output=True, text=True, timeout=30)
        return r.stdout.strip().lower()
    except (OSError, subprocess.SubprocessError):
        return ''


def _nice():
    return ['nice', '-n', '15'] if shutil.which('nice') else []


# ---------------------------------------------------------------- cache + downloader

class Cache:
    """Downloaded YouTube videos for the player. Thread-safe; one download at a time."""

    def __init__(self, cache_dir, log=print, ytdlp=None, max_height=None):
        self.dir = cache_dir
        self.log = log
        self.ytdlp = ytdlp if ytdlp is not None else find_ytdlp()
        self.max_height = max_height or default_max_height()
        self.lock = threading.Lock()
        self.wanted = []                   # ids waiting, in order
        self.state = {}                    # id -> {"state": ..., "error": ..., "retry_at": ..., "tries": n}
        self.active = None                 # id being downloaded
        self.link_ids = {}                 # link path -> (mtime_ns, size, id)
        self.wake = threading.Event()
        self.proc = None
        os.makedirs(self.dir, exist_ok=True)
        self.worker = threading.Thread(target=self._run, name='youtube-download', daemon=True)
        self.worker.start()

    def video_path(self, vid):
        return os.path.join(self.dir, vid + '.mp4')

    def link_id(self, link_path):
        try:
            st = os.stat(link_path)
        except OSError:
            return ''
        sig = (st.st_mtime_ns, st.st_size)
        hit = self.link_ids.get(link_path)
        if hit and hit[:2] == sig:
            return hit[2]
        vid = read_link(link_path)
        self.link_ids[link_path] = (*sig, vid)
        return vid

    def resolve(self, link_path):
        """Downloaded video for this ".yt" file, or None (download queued / failed / bad link)."""
        vid = self.link_id(link_path)
        if not vid:
            return None
        path = self.video_path(vid)
        if os.path.isfile(path):
            return path
        with self.lock:
            st = self.state.get(vid) or {}
            if vid != self.active and vid not in self.wanted and time.time() >= st.get('retry_at', 0):
                self.wanted.append(vid)
                self.state[vid] = {**st, 'state': 'queued'}
                self.wake.set()
        return None

    def prune(self, link_paths):
        """Remove downloads (and partial files) no ".yt" file refers to any more."""
        keep = {self.link_id(p) for p in link_paths} - {''}
        for known in list(self.link_ids):
            if known not in link_paths:
                self.link_ids.pop(known, None)
        changed = False
        with self.lock:
            self.wanted = [v for v in self.wanted if v in keep]
            for vid in list(self.state):
                if vid not in keep and vid != self.active:
                    self.state.pop(vid, None)
                    changed = True
            if self.active and self.active not in keep and self.proc:
                self.log(f'YouTube {self.active}: link deleted, stopping its download')
                try:
                    self.proc.kill()
                except OSError:
                    pass
        try:
            names = os.listdir(self.dir)
        except OSError:
            return
        for name in names:
            if name == 'status.json':
                continue
            m = re.match(r'^\.?(?:dl-|conv-)?([A-Za-z0-9_-]{11})[.]', name)
            if m and m.group(1) not in keep and m.group(1) != self.active:
                try:
                    os.remove(os.path.join(self.dir, name))
                    self.log(f'YouTube: removed {name} (its link was deleted)')
                    changed = True
                except OSError:
                    pass
        if changed:
            self._write_status()

    # -- worker
    def _run(self):
        while True:
            self.wake.wait(30)
            self.wake.clear()
            while True:
                with self.lock:
                    if not self.wanted:
                        break
                    vid = self.wanted.pop(0)
                    self.active = vid
                    self.state[vid] = {**self.state.get(vid, {}), 'state': 'downloading', 'error': ''}
                self._write_status()
                ok, err = False, ''
                try:
                    ok, err = self._download(vid)
                except Exception as exc:   # never let the worker die
                    err = f'unexpected error: {exc}'
                with self.lock:
                    st = self.state.get(vid)
                    if st is not None:
                        if ok:
                            self.state[vid] = {'state': 'ready', 'error': '', 'tries': 0}
                        else:
                            tries = st.get('tries', 0) + 1
                            delay = RETRY_DELAYS[min(tries - 1, len(RETRY_DELAYS) - 1)]
                            self.state[vid] = {'state': 'failed', 'error': err[-300:], 'tries': tries,
                                               'retry_at': time.time() + delay}
                            self.log(f'YouTube {vid}: download failed ({err[-300:]}); next try in {delay // 60} min')
                    self.active = None
                    self.proc = None
                self._write_status()

    def _download(self, vid):
        if not self.ytdlp:
            return False, 'yt-dlp is not installed (run install-youtube.sh)'
        free = shutil.disk_usage(self.dir).free
        if free < MIN_FREE_BYTES:
            return False, f'not enough free storage ({free // 1048576} MB free, 1024 MB needed)'
        h = self.max_height
        tmpl = os.path.join(self.dir, f'.dl-{vid}.%(ext)s')
        exe = list(self.ytdlp) if isinstance(self.ytdlp, (list, tuple)) else [self.ytdlp]
        cmd = _nice() + exe + [
            '--no-playlist', '--no-progress', '--no-mtime', '--continue',
            '--match-filter', '!is_live', '--max-filesize', MAX_FILESIZE,
            '--socket-timeout', '30', '--retries', '10', '--fragment-retries', '10',
            '-f', format_selector(h), '--merge-output-format', 'mp4',
            '-o', tmpl, '--', canonical_url(vid),
        ]
        self.log(f'YouTube {vid}: downloading (H.264 up to {h}p)')
        started = time.time()
        with self.lock:
            self.proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                         errors='replace')
            proc = self.proc
        tail = []
        timer = threading.Timer(DOWNLOAD_TIMEOUT, proc.kill)
        timer.start()
        try:
            for line in proc.stdout:
                line = line.rstrip()
                if line:
                    tail = (tail + [line])[-8:]
            proc.wait()
        finally:
            timer.cancel()
            proc.stdout.close()
        if proc.returncode != 0:
            errs = [ln for ln in tail if 'ERROR' in ln] or tail
            return False, (errs[-1] if errs else f'yt-dlp exited with {proc.returncode}')
        got = os.path.join(self.dir, f'.dl-{vid}.mp4')
        if not os.path.isfile(got):
            found = [n for n in os.listdir(self.dir) if n.startswith(f'.dl-{vid}.') and not n.endswith('.part')]
            if not found:   # yt-dlp skips live streams (--match-filter) and files over 4 GB with exit 0
                return False, 'no video file (live streams and videos over 4 GB are not played)'
            got = os.path.join(self.dir, found[0])
        if video_codec(got) != 'h264':
            ok, err = self._convert(vid, got)
            if not ok:
                return False, err
            got = os.path.join(self.dir, f'.conv-{vid}.mp4')
        os.replace(got, self.video_path(vid))
        for n in os.listdir(self.dir):          # leftovers (.part, other formats)
            if n.startswith(f'.dl-{vid}.') or n.startswith(f'.conv-{vid}.'):
                try:
                    os.remove(os.path.join(self.dir, n))
                except OSError:
                    pass
        mb = os.path.getsize(self.video_path(vid)) / 1048576
        self.log(f'YouTube {vid}: ready ({mb:.0f} MB, {int(time.time() - started)} s)')
        return True, ''

    def _convert(self, vid, src):
        """No H.264 version on YouTube: convert (slow on a Pi; only as a last resort)."""
        out = os.path.join(self.dir, f'.conv-{vid}.mp4')
        h = self.max_height
        self.log(f'YouTube {vid}: no H.264 version, converting (this takes a while)')
        cmd = _nice() + ['ffmpeg', '-nostdin', '-y', '-v', 'error', '-i', src, '-map', '0:v:0', '-map', '0:a?',
                         '-vf', f"scale=-2:'min({h},ih)'", '-c:v', 'libx264', '-preset', 'ultrafast',
                         '-b:v', '3M', '-maxrate', '4M', '-bufsize', '8M', '-pix_fmt', 'yuv420p', '-r', '30',
                         '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out]
        try:
            subprocess.run(cmd, capture_output=True, text=True, timeout=DOWNLOAD_TIMEOUT, check=True)
        except (OSError, subprocess.SubprocessError) as exc:
            return False, f'conversion to H.264 failed: {exc}'
        finally:
            try:
                os.remove(src)
            except OSError:
                pass
        return (True, '') if video_codec(out) == 'h264' else (False, 'conversion to H.264 failed')

    def _write_status(self):
        with self.lock:
            data = {vid: {k: v for k, v in st.items() if k != 'retry_at'} for vid, st in self.state.items()}
        for vid in list(data):
            if os.path.isfile(self.video_path(vid)):
                data[vid]['state'] = 'ready'
        tmp = os.path.join(self.dir, '.status.json.tmp')
        try:
            with open(tmp, 'w') as fh:
                json.dump(data, fh)
            os.replace(tmp, os.path.join(self.dir, 'status.json'))
        except OSError:
            pass


# ---------------------------------------------------------------- Flask API (app.py)

def register(app, media_dir=None):
    """Check ".yt" uploads before app.py's /api/upload saves them (app.py must list ".yt" in MEDIA_EXT)."""
    from flask import jsonify, request
    from werkzeug.utils import secure_filename

    media_dir = media_dir or os.path.join(BASE_DIR, 'media')

    @app.before_request
    def youtube_link_upload():
        if request.method != 'POST' or request.path not in ('/api/upload', '/api/media'):
            return None
        up = request.files.get('file')
        if not up or not is_link(up.filename or ''):
            return None
        name = secure_filename(up.filename)
        if not name or not is_link(name):
            return jsonify(error='invalid filename'), 400
        data = up.read(MAX_LINK_BYTES + 1)
        if not parse_link(data):
            return jsonify(error='not a valid YouTube video link'), 400
        os.makedirs(media_dir, exist_ok=True)
        tmp = os.path.join(media_dir, '.upload_' + name + '.part')
        with open(tmp, 'wb') as fh:
            fh.write(data)
        os.replace(tmp, os.path.join(media_dir, name))
        return jsonify(saved=name, converted=False), 201
