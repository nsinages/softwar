#!/usr/bin/env python3
"""N-Signage cloud agent v2.1 (2.1-ns6), adapted for the existing MPV-based Pi installation.

2.1-ns2 adds (additive only): the per-display orientation chosen on the website is saved to
data/display.json for the player, and storage reports include the filesystem's own usedBytes.
2.1-ns3 adds: per-image display time chosen on the website, saved to data/durations.json
({"<image file>": seconds}); the player shows each image that long (others: default 10 s).
2.1-ns4 (REV5) adds: remote uploads from any network over WebRTC. When the local WebRTC service
n-signage-rtc (N-Signage/rtc-service) runs, every sync reports it (`rtc`, docs/WEBRTC-REV4-CONTRACT.md
§3.1), and when the website says the owner opened the Upload page or an offer waits, the agent wakes
the service on 127.0.0.1. The agent never handles SDP, keys or media for it. Without the service
the sync is exactly as before.
2.1-ns5 adds: YouTube links. The website sends a link as a small ".yt" file; it is listed in the
media report (so the Media page shows it and can delete it) like any media file. The player
(youtube.py) downloads and plays the video. The link itself never goes to the cloud.
2.1-ns6 adds: when media files disappear (deleted straight on the Pi: /lan-delete), the next sync
runs within seconds, so the website's file list follows. Otherwise the rhythm is unchanged.
"""
import hashlib, http.client, json, logging, os, pwd, re, secrets, shutil, socket, ssl, threading, time, urllib.parse, urllib.request
from pathlib import Path

BASE = Path('/home/ns/n-signage')
DATA = BASE / 'data'
MEDIA = BASE / 'media'
IDENTITY = DATA / 'device_identity.json'
SECRET = DATA / 'cloud_secret'
# Display layout chosen on the website ('landscape' | 'portrait'). Read by the player at playback
# time; kept on the SD card so it survives reboots and offline periods.
DISPLAY = DATA / 'display.json'
ORIENTATIONS = ('landscape', 'portrait')
# Per-image display time chosen on the website. Read by the player; kept across reboots/offline.
DURATIONS = DATA / 'durations.json'
DURATION_MIN, DURATION_MAX, MAX_DURATIONS = 1, 3600, 1000
CLOUD_URL = os.environ.get('NSIGNAGE_CLOUD_URL', 'https://software.nsinages.in').rstrip('/')
AGENT_VERSION = '2.1-ns6'
CAPABILITIES = ['sha256', 'range-resume', 'progress', 'storage', 'orientation', 'image-durations', 'youtube']
# REV5 WebRTC upload service: loopback health / wake endpoint (never another host)
RTC_LOCAL = os.environ.get('NSIGNAGE_RTC_LOCAL', 'http://127.0.0.1:5081').rstrip('/')
RTC_VERSION_RX = re.compile(r'^[A-Za-z0-9._+-]{1,20}$')
MAX_BYTES = 500 * 1024 * 1024
STORAGE_MARGIN = 200 * 1024 * 1024
POLL = 5
MAX_BACKOFF = 60
EXTENSIONS = {'mp4','webm','mov','avi','mkv','m4v','jpg','jpeg','png','gif','bmp','webp','yt'}
VIDEO = {'mp4','webm','mov','avi','mkv','m4v'}
SAFE_NAME = re.compile(r'[^A-Za-z0-9._ ()-]')
PUBLIC_HOST = re.compile(r'^[a-z0-9-]+\.public\.blob\.vercel-storage\.com$', re.I)
TRANSFER_ID_RX = re.compile(r'^[A-Za-z0-9_-]{22}$')
COMMAND_ID_RX = re.compile(r'^[0-9a-f-]{36}$', re.I)
PRIVATE_HOST = re.compile(r'^[a-z0-9-]+\.private\.blob\.vercel-storage\.com$', re.I)
logging.basicConfig(level=logging.INFO, format='%(asctime)s [%(levelname)s] %(message)s')
log = logging.getLogger('n-signage-cloud')


def device_id():
    with IDENTITY.open() as f: value = json.load(f).get('device_id', '')
    if not re.fullmatch(r'[0-9a-f]{16}', value): raise RuntimeError('Existing device_identity.json has an invalid device_id')
    return value


def secret():
    DATA.mkdir(parents=True, exist_ok=True)
    try:
        value = SECRET.read_text().strip()
        if len(value) >= 32: return value
    except OSError: pass
    value = secrets.token_urlsafe(48)
    fd = os.open(SECRET, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w') as f: f.write(value)
    return value


def linux_username():
    try: return pwd.getpwuid(os.geteuid()).pw_name
    except KeyError: return str(os.geteuid())


def local_ip():
    s=socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try: s.connect(('8.8.8.8',53)); return s.getsockname()[0]
    except OSError: return None
    finally: s.close()


def allowed(name): return '.' in name and name.rsplit('.',1)[-1].lower() in EXTENSIONS

def media_list():
    out=[]
    for p in sorted(MEDIA.iterdir()):
        if p.is_file() and not p.name.startswith('.') and allowed(p.name):
            ext=p.suffix[1:].lower(); out.append({'name':p.name,'size':p.stat().st_size,'type':'video' if ext in VIDEO else 'image'})
    return out


def read_orientation():
    """Orientation saved on this Pi; 'landscape' when nothing (valid) was saved yet."""
    try:
        with DISPLAY.open() as f: value = json.load(f).get('orientation')
        return value if value in ORIENTATIONS else 'landscape'
    except (OSError, ValueError, AttributeError):
        return 'landscape'


def save_orientation(value):
    """Atomically replace display.json (the player never sees a half-written file)."""
    if value not in ORIENTATIONS: return False
    if DISPLAY.exists() and read_orientation() == value: return False
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = DATA / '.display.json.tmp'
    with tmp.open('w') as f:
        json.dump({'orientation': value, 'updatedAt': int(time.time())}, f)
        f.flush(); os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, DISPLAY)
    return True


def clean_durations(raw):
    """Only plain file names with whole seconds 1-3600; anything else is dropped."""
    out = {}
    if not isinstance(raw, dict): return out
    for name, secs in list(raw.items())[:MAX_DURATIONS]:
        if (isinstance(name, str) and name and '/' not in name and '\\' not in name and name not in ('.', '..')
                and isinstance(secs, int) and not isinstance(secs, bool) and DURATION_MIN <= secs <= DURATION_MAX):
            out[name] = secs
    return out


def read_durations():
    try:
        with DURATIONS.open() as f: return clean_durations(json.load(f))
    except (OSError, ValueError):
        return {}


def save_durations(raw):
    """Atomically replace durations.json when the website's choice changed. None = not sent (old server)."""
    if raw is None: return False
    value = clean_durations(raw)
    if DURATIONS.exists() and read_durations() == value: return False
    if not DURATIONS.exists() and not value: return False
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = DATA / '.durations.json.tmp'
    with tmp.open('w') as f:
        json.dump(value, f)
        f.flush(); os.fsync(f.fileno())
    os.chmod(tmp, 0o644)
    os.replace(tmp, DURATIONS)
    return True


def storage_report():
    """Filesystem holding the media folder (statvfs, like df): used, free for this user, total."""
    usage = shutil.disk_usage(MEDIA)
    return {'freeBytes': usage.free, 'totalBytes': usage.total, 'usedBytes': usage.used}


def post_json(url, payload, bearer):
    u=urllib.parse.urlsplit(url)
    if u.scheme != 'https' or not u.hostname: raise ValueError('Cloud URL must use HTTPS')
    body=json.dumps(payload,separators=(',',':')).encode()
    conn=http.client.HTTPSConnection(u.hostname,u.port or 443,timeout=20,context=ssl.create_default_context())
    try:
        conn.request('POST',u.path or '/',body,{'Content-Type':'application/json','Authorization':'Bearer '+bearer,'User-Agent':'n-signage-cloud-agent/'+AGENT_VERSION})
        r=conn.getresponse(); raw=r.read(1024*1024)
        try: data=json.loads(raw.decode() or '{}')
        except ValueError: data={}
        return r.status,data
    finally: conn.close()


def local_rtc(method, path, timeout=1.5):
    """Call the local WebRTC service. None = not installed / not running; {} = it answered an error."""
    u = urllib.parse.urlsplit(RTC_LOCAL)
    if u.scheme != 'http' or u.hostname not in ('127.0.0.1', 'localhost', '::1') or not u.port: return None
    conn = http.client.HTTPConnection(u.hostname, u.port, timeout=timeout)
    try:
        headers = {'X-NS-Agent': '1', 'Content-Length': '0'} if method == 'POST' else {}
        conn.request(method, path, b'' if method == 'POST' else None, headers)
        r = conn.getresponse(); raw = r.read(64 * 1024)
        if r.status != 200: return {}
        try: data = json.loads(raw.decode() or '{}')
        except ValueError: return {}
        return data if isinstance(data, dict) else {}
    except OSError: return None
    finally: conn.close()


def rtc_report():
    """`rtc` for the sync (contract §3.1), or None when no WebRTC service runs (REV4: field absent)."""
    h = local_rtc('GET', '/health')
    if h is None: return None
    healthy = (h.get('ok') is True and h.get('service') == 'n-signage-rtc' and h.get('protocol') == 1
               and h.get('state') == 'ready')
    rep = {'protocol': 1, 'state': 'ready' if healthy else 'unavailable', 'deliverOffers': False}
    if isinstance(h.get('version'), str) and RTC_VERSION_RX.fullmatch(h['version']): rep['version'] = h['version']
    return rep


def rtc_wake_needed(data):
    """Sync response says: the owner is on the Upload page, or a connection request is waiting."""
    r = data.get('rtc') if isinstance(data, dict) else None
    if not isinstance(r, dict) or r.get('enabled') is not True: return False
    pending = r.get('pending')
    return r.get('armed') is True or (isinstance(pending, int) and not isinstance(pending, bool) and pending > 0)


class SafeBlobRedirect(urllib.request.HTTPRedirectHandler):
    """Do not let a trusted Blob URL redirect downloads to an untrusted host."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        u = urllib.parse.urlsplit(newurl)
        if (u.scheme != 'https' or not PUBLIC_HOST.fullmatch(u.hostname or '')
                or u.username or u.password or u.fragment or u.port not in (None, 443)):
            raise TransferError('Refusing redirect to an untrusted address', 'untrusted-url')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def open_blob(req):
    opener = urllib.request.build_opener(SafeBlobRedirect())
    return opener.open(req, timeout=60)


def safe_filename(value):
    name=os.path.basename(str(value or ''))
    name=SAFE_NAME.sub('_',name).lstrip('._- ')[:180]
    return name if allowed(name) else ''


def reserve_name(filename):
    base,ext=os.path.splitext(filename)
    for i in range(10000):
        name=f'{base}_{i}{ext}' if i else filename
        target=MEDIA/name
        try:
            fd=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o644); os.close(fd); return name,target
        except FileExistsError: continue
    raise RuntimeError('Too many files with this name')


def do_download(cmd, progress_callback):
    url=str(cmd.get('url') or '')
    u=urllib.parse.urlsplit(url)
    if (u.scheme!='https' or not PUBLIC_HOST.fullmatch(u.hostname or '') or u.username or u.password
            or u.fragment or u.port not in (None, 443)):
        raise TransferError('Refusing untrusted download URL','untrusted-url')
    filename=safe_filename(cmd.get('filename'))
    if not filename: raise TransferError('Unsupported file type','unsupported-type')
    expected_size=cmd.get('size'); expected_hash=str(cmd.get('sha256') or '').lower()
    if not isinstance(expected_size,int) or expected_size<0 or expected_size>MAX_BYTES or not re.fullmatch(r'[0-9a-f]{64}',expected_hash):
        raise TransferError('Invalid transfer size or checksum','download-failed')
    MEDIA.mkdir(parents=True,exist_ok=True)
    free=shutil.disk_usage(MEDIA).free
    transfer_id=str(cmd.get('transferId') or '')
    command_id=str(cmd.get('id') or '')
    if transfer_id and not TRANSFER_ID_RX.fullmatch(transfer_id):
        raise TransferError('Invalid transfer identifier','download-failed')
    if not transfer_id and not COMMAND_ID_RX.fullmatch(command_id):
        raise TransferError('Invalid command identifier','download-failed')
    part=MEDIA/('.transfer-'+(transfer_id or command_id)+'.part')
    if expected_size > max(0,free-STORAGE_MARGIN) + (part.stat().st_size if part.exists() else 0):
        raise TransferError('Not enough free space on the SD card','insufficient-storage')
    offset=part.stat().st_size if part.exists() else 0
    if offset>expected_size: part.unlink(); offset=0
    digest=hashlib.sha256()
    if offset:
        with part.open('rb') as f:
            for chunk in iter(lambda:f.read(1024*1024),b''): digest.update(chunk)
    if offset == expected_size:
        actual_hash=digest.hexdigest()
        if actual_hash != expected_hash:
            part.unlink(missing_ok=True)
            raise TransferError('SHA-256 checksum does not match','checksum-mismatch')
        name,target=reserve_name(filename)
        try:
            os.replace(part,target); os.chmod(target,0o644)
        except Exception:
            target.unlink(missing_ok=True)
            raise
        return {'filename':name,'sha256':actual_hash,'size':expected_size}
    headers={'User-Agent':'n-signage-cloud-agent/'+AGENT_VERSION}
    if offset: headers['Range']=f'bytes={offset}-'
    req=urllib.request.Request(url,headers=headers)
    try:
        with open_blob(req) as resp:
            if offset and resp.status==206:
                content_range = resp.headers.get('Content-Range', '')
                match = re.fullmatch(r'bytes (\d+)-(\d+)/(\d+)', content_range)
                if not match or int(match.group(1)) != offset or int(match.group(2)) >= expected_size or int(match.group(3)) != expected_size:
                    part.unlink(missing_ok=True)
                    raise TransferError('Server returned an invalid resume range','download-failed')
                mode='ab'
            else:
                offset=0; digest=hashlib.sha256(); mode='wb'
            received=offset
            with part.open(mode) as out:
                while True:
                    chunk=resp.read(1024*1024)
                    if not chunk: break
                    received+=len(chunk)
                    if received>expected_size or received>MAX_BYTES: raise TransferError('Downloaded file exceeds expected size','size-mismatch')
                    out.write(chunk); digest.update(chunk); progress_callback(received)
                out.flush(); os.fsync(out.fileno())
    except TransferError: raise
    except Exception as e: raise TransferError(str(e)[:250],'download-failed')
    actual_hash=digest.hexdigest()
    if received!=expected_size:
        try: part.unlink()
        except OSError: pass
        raise TransferError(f'Expected {expected_size} bytes but received {received}','size-mismatch')
    if actual_hash!=expected_hash:
        try: part.unlink()
        except OSError: pass
        raise TransferError('SHA-256 checksum does not match','checksum-mismatch')
    name,target=reserve_name(filename)
    try:
        os.replace(part,target); os.chmod(target,0o644)
    except Exception:
        try: target.unlink()
        except OSError: pass
        raise
    return {'filename':name,'sha256':actual_hash,'size':received}


class TransferError(Exception):
    def __init__(self,message,reason): super().__init__(message); self.reason=reason


class Agent:
    def __init__(self):
        self.id=device_id(); self.secret=secret(); self.results=[]; self.running=set(); self.finished=set(); self.progress={}; self.lock=threading.Lock(); self.sync_count=0; self.reported=set()
        self.cleanup_parts(); self.last_cleanup=time.monotonic()

    def cleanup_parts(self):
        now=time.time()
        for p in MEDIA.glob('.transfer-*.part'):
            try:
                if now-p.stat().st_mtime>72*3600: p.unlink()
            except OSError: pass

    def run_command(self,cmd):
        cid=cmd.get('id')
        try:
            if cmd.get('type')=='download':
                tid=str(cmd.get('transferId') or cid)
                def report(n):
                    with self.lock: self.progress[tid]=n
                result=do_download(cmd,report)
                item={'id':cid,'ok':True,**result}
            elif cmd.get('type')=='delete':
                name=str(cmd.get('filename') or '')
                if '/' in name or '\\' in name or name.startswith('.') or not allowed(name): raise TransferError('Invalid filename','unsupported-type')
                target=MEDIA/name
                if target.is_file(): target.unlink()
                item={'id':cid,'ok':True,'filename':name}
            else: raise TransferError('Unknown command type','download-failed')
        except Exception as e:
            item={'id':cid,'ok':False,'error':str(e)[:300]}
            if isinstance(e,TransferError): item['reason']=e.reason
            log.error('Command failed (%s): %s',cid,e)
        with self.lock:
            self.running.discard(cid); self.finished.add(cid); self.results.append(item)
            self.progress.pop(str(cmd.get('transferId') or cid),None)

    def sync(self):
        with self.lock: results=list(self.results); progress=[{'transferId':k,'receivedBytes':v} for k,v in self.progress.items()]
        media=media_list()
        payload={'deviceId':self.id,'username':linux_username(),'hostname':socket.gethostname(),'localIp':local_ip(),'port':5000,'media':media,'agentVersion':AGENT_VERSION,'results':results,'protocol':2,'capabilities':CAPABILITIES,'storage':storage_report(),'display':{'orientation':read_orientation()},'progress':progress}
        rtc=rtc_report()
        if rtc is not None: payload['rtc']=rtc
        status,data=post_json(CLOUD_URL+'/api/pi/sync',payload,self.secret)
        if status!=200: raise RuntimeError(f'Cloud sync failed (HTTP {status}): {data.get("error","unknown error")}')
        self.reported={m['name'] for m in media}
        with self.lock:
            sent={r['id'] for r in results}; self.results=[r for r in self.results if r['id'] not in sent]
        wanted=(data.get('display') or {}).get('orientation') if isinstance(data.get('display'),dict) else None
        try:
            if save_orientation(wanted): log.info('Display orientation set to %s',wanted)
        except OSError as e: log.warning('Could not save display orientation: %s',e)
        durations=(data.get('display') or {}).get('imageDurations') if isinstance(data.get('display'),dict) else None
        try:
            if save_durations(durations): log.info('Image display times updated (%d custom)',len(clean_durations(durations)))
        except OSError as e: log.warning('Could not save image display times: %s',e)
        if rtc is not None and rtc_wake_needed(data) and local_rtc('POST','/wake') is None:
            log.warning('Could not wake the WebRTC upload service (n-signage-rtc)')
        commands=data.get('commands') or []; live={c.get('id') for c in commands}
        with self.lock: self.finished &= live
        for cmd in commands:
            cid=cmd.get('id')
            with self.lock:
                if not isinstance(cid,str) or cid in self.running or cid in self.finished: continue
                self.running.add(cid)
            threading.Thread(target=self.run_command,args=(cmd,),daemon=True).start()
        return int(data.get('pollSeconds') or POLL)

    def wait(self,seconds):
        """Sleep until the next sync; end early when a file the website still lists was deleted."""
        end=time.monotonic()+seconds; seen=None
        while (left:=end-time.monotonic())>0:
            time.sleep(min(1,left))
            try:
                stamp=MEDIA.stat().st_mtime_ns
                if stamp==seen: continue
                seen=stamp
                if self.reported-set(os.listdir(MEDIA)): return
            except OSError: pass

    def loop(self):
        log.info('N-Signage cloud agent %s started for existing device identity',AGENT_VERSION)
        backoff=POLL
        while True:
            ok=True
            try: wait=self.sync(); backoff=POLL
            except Exception as e:
                log.warning('%s; retrying',e); ok=False; wait=backoff; backoff=min(backoff*2,MAX_BACKOFF)
            if time.monotonic()-self.last_cleanup >= 3600:
                self.cleanup_parts(); self.last_cleanup=time.monotonic()
            wait=max(1,min(wait,MAX_BACKOFF))
            if ok: self.wait(wait)
            else: time.sleep(wait)   # website unreachable: keep the backoff

if __name__=='__main__':
    if os.environ.get('NSIGNAGE_CLOUD','1').strip()=='0': raise SystemExit(0)
    Agent().loop()
