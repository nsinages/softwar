#!/usr/bin/env node
// =============================================
// N Signage — local end-to-end test of remote uploads over WebRTC (REV5), all real parts:
//
//   real Chrome (headless) ── the real website UI (cloud build) + real /api handlers + PGlite Postgres
//        │  SDP offer/answer only ▲
//        ▼                       │ rtc-poll / rtc-answer / rtc-report (device secret)
//   real ICE + DTLS + SCTP ═══ N-Signage/rtc-service (Go, the binary that runs on the Pi)
//                                   └─ POST /api/upload ─► the Pi's real REV4 app.py (Flask)
//
// What it cannot show: NAT traversal between two different networks (both peers run on this PC).
// That is the field test in docs/WEBRTC-REV5-PI.md.
//
//   node scripts/e2e-webrtc-local.mjs
// Needs: Chrome or Edge, Go 1.22+, Python 3 with Flask. Optional env: CHROME, GO, PYTHON,
// REV4_APP_DIR (folder with the Pi's app.py + lan_upload.py; default: the REV4 guide files),
// E2E_EXTERNAL=1 with E2E_DEVICE_ID + E2E_SECRET + E2E_SERVICE (host:port of its /health): use a
// WebRTC service started elsewhere (a real Pi through SSH tunnels) instead of building one here;
// the saved files are then checked on that Pi by whoever started it.
// E2E_PREVIEWS=1: afterwards open the Media page, where the display's address is unreachable, and wait
// until every file shows the display's picture, sent over the WebRTC connection (service 1.0.4+).
// E2E_PREVIEW_MEDIA: JSON list of {name,size,type} already on that display to show as well.
// E2E_FILES (extra files to send, separated by ";", e.g. real videos). Without ffprobe on this PC a
// stand-in that reports H.264 is put on the media API's PATH (the Pi's real ffprobe is not tested here).
// =============================================
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const SITE = 'http://localhost:5180';
const EXTERNAL = process.env.E2E_EXTERNAL === '1';
const SERVICE_LOCAL = (EXTERNAL && process.env.E2E_SERVICE) || '127.0.0.1:5081';
const API_PORT = 5090;
const CDP_PORT = 9333;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-rtc-e2e-'));
const children = [];
const log = (...a) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...a);

function findExe(envName, candidates) {
  if (process.env[envName]) return process.env[envName];
  return candidates.find((c) => c && (fs.existsSync(c) || spawnSync(c, ['--version']).status === 0));
}
const CHROME = findExe('CHROME', ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium']);
const GO = findExe('GO', ['go', 'C:/Program Files/Go/bin/go.exe']);
const PYTHON = findExe('PYTHON', ['python3', 'python']);
const REV4_APP_DIR = process.env.REV4_APP_DIR || 'D:/N-sinages/Document/REV4-files/home/ns/n-signage/app';

function start(name, cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: ROOT, ...opts, env: { ...process.env, ...(opts.env || {}) } });
  const out = fs.createWriteStream(path.join(tmp, `${name}.log`));
  p.stdout.pipe(out);
  p.stderr.pipe(out);
  children.push(p);
  return p;
}

function cleanup() {
  for (const c of children) { try { c.kill(); } catch { /* gone */ } }
}
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 60000, every = 300) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(every);
  }
  throw new Error(`timed out: ${what}${last ? ` (${last.message})` : ''}`);
}

// ---- a minimal valid PNG (noise, so it does not compress) -----------------------------
function png(width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  crypto.randomFillSync(raw);
  for (let y = 0; y < height; y++) raw[y * (width * 3 + 1)] = 0; // filter byte: none
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---- tiny HTTP client with a cookie (the "owner" outside the browser) -----------------
async function call(pathname, { method = 'GET', body, headers = {}, cookie } = {}) {
  const res = await fetch(SITE + pathname, {
    method, headers: { 'content-type': 'application/json', origin: SITE, ...(cookie && { cookie }), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, body: json, setCookie: res.headers.get('set-cookie') };
}

// ---- minimal Chrome DevTools Protocol client --------------------------------------------
class CDP {
  static async open(wsUrl) {
    const c = new CDP();
    c.ws = new WebSocket(wsUrl);
    c.id = 0; c.pending = new Map(); c.events = [];
    c.ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && c.pending.has(msg.id)) {
        const { resolve, reject } = c.pending.get(msg.id);
        c.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      } else if (msg.method) c.events.push(msg);
    };
    await new Promise((r, j) => { c.ws.onopen = r; c.ws.onerror = j; });
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}

async function main() {
  if (!CHROME || !GO || !PYTHON) throw new Error(`missing tools: chrome=${CHROME} go=${GO} python=${PYTHON}`);
  if (!fs.existsSync(path.join(REV4_APP_DIR, 'app.py'))) throw new Error(`REV4 app.py not found in ${REV4_APP_DIR} (set REV4_APP_DIR)`);
  log('temp folder', tmp);

  // 1. Website: real API + built cloud UI on PGlite, remote uploads ON
  start('site', process.execPath, ['scripts/cloud-dev-server.mjs', '--pglite'], {
    env: { NSIGNAGE_P2P_ENABLED: 'true', NSIGNAGE_P2P_DEVICES: '', NSIGNAGE_DEV_PUBLIC_IP: '203.0.113.10', PORT: '5180' },
  });
  await until('website up', async () => (await fetch(`${SITE}/api/health`)).ok, 240000, 1000);
  log('website up (real API handlers, PGlite with every migration)');

  // 2. Pi files: identity + secret, media folder, the REV4 media API (Flask) on 127.0.0.1
  const home = path.join(tmp, 'pi');
  for (const d of ['data', 'media', 'app']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const deviceId = EXTERNAL ? process.env.E2E_DEVICE_ID : crypto.randomBytes(8).toString('hex');
  const secret = EXTERNAL ? process.env.E2E_SECRET : crypto.randomBytes(36).toString('base64url');
  fs.writeFileSync(path.join(home, 'data', 'device_identity.json'), JSON.stringify({ device_id: deviceId }));
  fs.writeFileSync(path.join(home, 'data', 'cloud_secret'), secret);
  for (const f of ['app.py', 'lan_upload.py', 'youtube.py']) {
    if (fs.existsSync(path.join(REV4_APP_DIR, f))) fs.copyFileSync(path.join(REV4_APP_DIR, f), path.join(home, 'app', f));
  }
  if (!EXTERNAL) {
  // app.py runs ffprobe on every video; give it a stand-in when this PC has none
  const apiEnv = {};
  if (spawnSync('ffprobe', ['-version']).status !== 0) {
    const stub = path.join(tmp, 'ffprobe-stub');
    fs.mkdirSync(stub, { recursive: true });
    fs.writeFileSync(path.join(stub, 'main.go'), 'package main\nimport "fmt"\nfunc main() { fmt.Println("h264") }\n');
    fs.writeFileSync(path.join(stub, 'go.mod'), 'module ffprobe\ngo 1.22\n');
    const sb = spawnSync(GO, ['build', '-o', path.join(stub, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'), '.'], { cwd: stub, encoding: 'utf8' });
    if (sb.status !== 0) throw new Error(`ffprobe stand-in: ${sb.stderr}`);
    apiEnv.PATH = stub + path.delimiter + process.env.PATH;
    log('no ffprobe on this PC: videos are reported as H.264 by a stand-in');
  }
  start('media-api', PYTHON, ['-c', `import sys; sys.path.insert(0, r'${path.join(home, 'app')}'); import app; app.app.run(host='127.0.0.1', port=${API_PORT}, threaded=True)`], { env: apiEnv });
  await until('media API up', async () => (await fetch(`http://127.0.0.1:${API_PORT}/api/media`)).ok, 30000);
  log('Pi media API (REV4 app.py) up');
  }

  // 3. Owner account + the Pi registered and claimed (Find IP), exactly like production
  const pi = (body) => call('/api/pi/sync', { method: 'POST', headers: { authorization: `Bearer ${secret}`, origin: '' }, body });
  let reportedMedia = [];
  const piBody = (rtc) => ({ deviceId, username: 'ns', hostname: 'ns', localIp: '192.168.50.20', port: 5000, media: reportedMedia, agentVersion: '2.1-ns4', protocol: 2, capabilities: ['storage'], storage: { freeBytes: 8e9, totalBytes: 16e9 }, ...(rtc && { rtc }) });
  if ((await pi(piBody())).status !== 200) throw new Error('Pi registration failed');
  const username = `e2e${crypto.randomBytes(3).toString('hex')}`;
  const password = 'correct horse battery staple';
  const reg = await call('/api/auth?action=register', { method: 'POST', body: { username, password } });
  if (reg.status !== 200) throw new Error(`register: ${JSON.stringify(reg.body)}`);
  const cookie = reg.setCookie.split(';')[0];
  const found = await call('/api/find', { cookie });
  const nonce = found.body.devices?.find((d) => d.deviceId === deviceId)?.claimNonce;
  if (!nonce) throw new Error(`Find IP did not see the Pi: ${JSON.stringify(found.body)}`);
  const claim = await call('/api/devices', { method: 'POST', cookie, body: { claimNonce: nonce, name: 'E2E display' } });
  if (claim.status !== 200) throw new Error(`claim: ${JSON.stringify(claim.body)}`);
  log(`owner ${username} claimed display ${deviceId}`);

  // 4. The REV5 WebRTC service (the Pi binary, built for this PC)
  if (!EXTERNAL) {
  const exe = path.join(tmp, process.platform === 'win32' ? 'n-signage-rtc.exe' : 'n-signage-rtc');
  const b = spawnSync(GO, ['build', '-o', exe, '.'], { cwd: path.join(ROOT, 'N-Signage', 'rtc-service'), encoding: 'utf8' });
  if (b.status !== 0) throw new Error(`go build: ${b.stderr}`);
  start('rtc-service', exe, [], {
    env: {
      NSIGNAGE_HOME: home, NSIGNAGE_CLOUD_URL: SITE, NSIGNAGE_RTC_ALLOW_HTTP_CLOUD: '1',
      NSIGNAGE_RTC_API: `http://127.0.0.1:${API_PORT}`, NSIGNAGE_RTC_LISTEN: SERVICE_LOCAL,
      // E2E_SRFLX_ONLY=1: only public (STUN) candidates on both sides → real hole punching through
      // this network's NAT (needs a router that supports hairpinning)
      ...(process.env.E2E_SRFLX_ONLY === '1' && { NSIGNAGE_RTC_TEST_SRFLX_ONLY: '1' }),
    },
  });
  }
  await until('rtc service up', async () => (await fetch(`http://${SERVICE_LOCAL}/health`)).ok, 20000);
  log(`REV5 WebRTC service up${EXTERNAL ? ` (external, ${SERVICE_LOCAL})` : ''}`);

  // 5. The cloud agent's REV5 behaviour (cloud_agent_v2.1.py 2.1-ns4): report the service, wake when armed
  let agentStop = false; let wakes = 0;
  (async () => {
    while (!agentStop) {
      try {
        const h = await (await fetch(`http://${SERVICE_LOCAL}/health`)).json();
        const rtc = { protocol: 1, state: h.ok && h.state === 'ready' ? 'ready' : 'unavailable', version: h.version, deliverOffers: false };
        const r = await pi(piBody(rtc));
        if (process.env.E2E_DEBUG) log('agent loop:', JSON.stringify(h).slice(0, 160), '->', r.status, JSON.stringify(r.body?.rtc || {}).slice(0, 160));
        const x = r.body.rtc;
        if (x?.enabled && (x.armed === true || x.pending > 0)) {
          wakes += 1;
          await fetch(`http://${SERVICE_LOCAL}/wake`, { method: 'POST', headers: { 'X-NS-Agent': '1' } });
        }
      } catch (e) { if (process.env.E2E_DEBUG) log('agent loop:', e.message, e.cause?.message || ''); /* keep syncing */ }
      await sleep(3000);
    }
  })();
  await sleep(1500);

  // 6. Real Chrome on the real Upload page
  const profile = path.join(tmp, 'chrome');
  start('chrome', CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${CDP_PORT}`, 'about:blank']);
  const target = await until('chrome', async () => (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === 'page'), 30000);
  const cdp = await CDP.open(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('DOM.enable');
  await cdp.send('Page.navigate', { url: `${SITE}/login` });
  await until('login page', () => cdp.eval(`document.readyState === 'complete'`), 30000);
  const login = await cdp.eval(`fetch('/api/auth?action=login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(${JSON.stringify({ username, password })}) }).then(r => r.status)`);
  if (login !== 200) throw new Error(`browser login ${login}`);
  await cdp.send('Page.navigate', { url: `${SITE}/upload` });
  const ready = await until('display ready for remote upload', () => cdp.eval(`document.body.innerText.includes('Ready: direct upload from any network')`), 25000, 500).catch(async (e) => { throw new Error(e.message + ' page: ' + (await cdp.eval('document.body.innerText')).slice(0, 700)); });
  log('Upload page shows:', ready && '"Ready: direct upload from any network"');

  // two files: small + ~8 MB (many flow-control windows)
  const files = [['e2e-small.png', png(320, 200)], ['e2e-large.png', png(1900, 1400)]];
  const filePaths = files.map(([n, d]) => { const p = path.join(tmp, n); fs.writeFileSync(p, d); return p; });
  for (const extra of (process.env.E2E_FILES || '').split(';').filter(Boolean)) {
    files.push([path.basename(extra), fs.readFileSync(extra)]);
    filePaths.push(extra);
  }
  const doc = await cdp.send('DOM.getDocument');
  const input = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: 'input[type=file]' });
  await cdp.send('DOM.setFileInputFiles', { nodeId: input.nodeId, files: filePaths });
  await cdp.eval(`(() => { const c = document.querySelector('label input[type=checkbox]'); if (!c.checked) c.click(); return true; })()`);
  await sleep(500);
  const started = Date.now();
  const clicked = await cdp.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => /^\\s*Upload .*Device/.test(x.innerText)); if (!b || b.disabled) return b ? 'disabled' : 'missing'; b.click(); return 'ok'; })()`);
  if (clicked !== 'ok') throw new Error(`Upload button ${clicked}`);
  log(`Upload pressed; waiting for the display to confirm ${files.length} files`);
  const outcome = await until('upload result', () => cdp.eval(`(() => { const t = document.body.innerText;
      if (/Unable to establish|failed|did not answer|refused|damaged|could not|not a valid/i.test(t) && !/Uploading|Sending/.test(t)) return 'FAIL: ' + t.slice(0, 1500);
      return (t.match(/Checksum verified by the display/g) || []).length >= ${files.length} ? 'OK' : ''; })()`), 600000, 500);
  const seconds = (Date.now() - started) / 1000;
  if (outcome !== 'OK') { agentStop = true; throw new Error(outcome); }

  // 6b. Media page from "another network": pictures over the same WebRTC connection
  if (process.env.E2E_PREVIEWS === '1') {
    const isVideo = (n) => /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(n);
    reportedMedia = [...files.map(([n, d]) => ({ name: n, size: d.length, type: isVideo(n) ? 'video' : 'image' })),
      ...JSON.parse(process.env.E2E_PREVIEW_MEDIA || '[]')];
    await sleep(3500); // the agent's next sync reports the list
    await cdp.send('Page.navigate', { url: `${SITE}/media` });
    await until('media page', () => cdp.eval(`[...document.querySelectorAll('select')].some(s => /Select a Raspberry Pi/.test(s.innerText))`), 30000);
    await cdp.eval(`(() => { const s = [...document.querySelectorAll('select')].find(x => /Select a Raspberry Pi/.test(x.innerText));
      const o = [...s.options].find(x => x.value); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, o.value);
      s.dispatchEvent(new Event('change', { bubbles: true })); return o.value; })()`);
    const pStart = Date.now();
    const want = reportedMedia.length;
    const got = await until('previews over WebRTC', () => cdp.eval(`(() => {
      const n = [...document.querySelectorAll('img')].filter(i => i.src.startsWith('blob:') && i.naturalWidth > 0).length;
      if (n >= ${want}) return n;
      return /could not be loaded|need the newer|have no preview/.test(document.body.innerText) ? 'FAIL: ' + document.body.innerText.slice(0, 1200) : 0; })()`), 240000, 1000);
    if (typeof got === 'string') { agentStop = true; throw new Error(got); }
    log(`Media page: ${got}/${want} pictures from the display over WebRTC in ${((Date.now() - pStart) / 1000).toFixed(1)} s (display address unreachable from the browser)`);
    // preview window: the display's picture at once, then the FULL file over the internet
    const big = files.find(([n]) => n === 'e2e-large.png');
    const fStart = Date.now();
    await cdp.eval(`(() => { const card = [...document.querySelectorAll('.card')].find(c => c.innerText.includes('e2e-large.png'));
      card.querySelector('[title]').click(); return true; })()`);
    const full = await until('full file in the preview window', () => cdp.eval(`(() => {
      const t = document.body.innerText;
      if (/could not reach the display|did not work over the internet|too big to open/.test(t)) return 'FAIL: ' + t.slice(0, 800);
      const img = [...document.querySelectorAll('img')].find(i => i.alt === 'Full Preview' && i.naturalWidth >= 1900);
      return img ? img.naturalWidth + 'x' + img.naturalHeight : ''; })()`), 240000, 500);
    if (full.startsWith('FAIL')) { agentStop = true; throw new Error(full); }
    log(`Preview window: full file ${full} (${(big[1].length / 1e6).toFixed(1)} MB) over WebRTC in ${((Date.now() - fStart) / 1000).toFixed(1)} s`);
    // Freeze over the internet: the display's own /lan-freeze answers (on a real Pi this test's made-up
    // device id is refused as "a different display", which still proves the round trip)
    await cdp.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => /Freeze on display/.test(x.innerText)); b.click(); return true; })()`);
    const fz = await until('freeze answer', () => cdp.eval(`(() => { const t = document.body.innerText;
      if (/different display than the one chosen/.test(t)) return 'refused-other-display';
      if (/Frozen|Unfreeze/.test(t)) return 'frozen';
      if (/Freeze could not reach|did not work over the internet/.test(t)) return 'FAIL: ' + t.slice(0, 800);
      return ''; })()`), 25000, 500).catch(async (e) => { throw new Error(e.message + ' page: ' + (await cdp.eval('document.body.innerText')).slice(0, 700)); });
    if (fz.startsWith('FAIL')) { agentStop = true; throw new Error(fz); }
    log(`Freeze over WebRTC: display answered (${fz})`);
  }
  agentStop = true;

  if (EXTERNAL) {
    log(`PASS (external service): ${files.length} files confirmed by the display in ${seconds.toFixed(1)} s`);
    for (const [name, data] of files) log(`  sent ${name} ${data.length} ${crypto.createHash('sha256').update(data).digest('hex')}`);
    return;
  }
  // 7. Independent checks on the "Pi"
  for (const [name, data] of files) {
    const saved = path.join(home, 'media', name);
    if (!fs.existsSync(saved)) throw new Error(`${name} is not in the media folder`);
    const same = crypto.createHash('sha256').update(fs.readFileSync(saved)).digest('hex') === crypto.createHash('sha256').update(data).digest('hex');
    if (!same) throw new Error(`${name}: saved bytes differ`);
  }
  const leftovers = fs.readdirSync(path.join(home, 'data', 'rtc-tmp'));
  if (leftovers.length) throw new Error(`temp files left: ${leftovers}`);
  const svcLog = fs.readFileSync(path.join(tmp, 'rtc-service.log'), 'utf8');
  if (/sdp|proofNonce|v=0/i.test(svcLog.replace(/candidates?:/g, ''))) throw new Error('service log contains SDP or the session proof');
  const total = files.reduce((n, [, d]) => n + d.length, 0);
  log(`PASS: ${files.length} files, ${(total / 1e6).toFixed(1)} MB, browser → display over WebRTC in ${seconds.toFixed(1)} s; bytes identical (SHA-256); no temp files; agent wakes: ${wakes}`);
  log('service log:\n' + svcLog.trim().split('\n').map((l) => '    ' + l).join('\n'));
}

main().then(() => { cleanup(); process.exit(0); }, (err) => {
  console.error(`[e2e] FAIL: ${err.message}\n  logs: ${tmp}`);
  cleanup();
  process.exit(1);
});
