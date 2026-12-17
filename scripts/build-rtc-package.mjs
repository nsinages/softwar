#!/usr/bin/env node
// =============================================
// N Signage — build the REV5 Pi package (remote uploads over WebRTC)
//
//   node scripts/build-rtc-package.mjs            tests + build → N-Signage/rtc-service/dist/
//   node scripts/build-rtc-package.mjs --no-test
//
// Output: n-signage-rtc-rev5-<version>.tar.gz containing
//   n-signage-rtc-rev5/
//     install-rtc-service.sh          (0755)  sudo ./install-rtc-service.sh
//     n-signage-rtc-linux-arm64       (0755)  64-bit Raspberry Pi OS / Debian (Pi 3B+, 4, 5)
//     n-signage-rtc-linux-armv6       (0755)  32-bit Raspberry Pi OS
//     n-signage-rtc-linux-amd64       (0755)  x86 test machines
//     n-signage-rtc.service                   systemd unit template
//     cloud_agent.py                          REV5 cloud agent (2.1-ns4)
//     SHA256SUMS                              checked by the installer
// Static Go binaries (CGO off), reproducible (-trimpath, no build id). The tar is written here so
// file modes are right even when built on Windows.
// =============================================
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const SRC = path.join(ROOT, 'N-Signage', 'rtc-service');
const DIST = path.join(SRC, 'dist');
const GO = process.env.GO || ['go', 'C:/Program Files/Go/bin/go.exe'].find((g) => spawnSync(g, ['version']).status === 0);
if (!GO) { console.error('Go is not installed (set GO=path/to/go)'); process.exit(1); }

const version = /version\s+=\s+"([^"]+)"/.exec(fs.readFileSync(path.join(SRC, 'main.go'), 'utf8'))[1];
const run = (args, env = {}) => {
  const r = spawnSync(GO, args, { cwd: SRC, stdio: 'inherit', env: { ...process.env, ...env } });
  if (r.status !== 0) process.exit(r.status || 1);
};

if (!process.argv.includes('--no-test')) {
  console.log('go test (real WebRTC between two Pion peers on this machine)…');
  run(['test', '-count=1', './...']);
}
fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

const targets = [
  ['n-signage-rtc-linux-arm64', { GOOS: 'linux', GOARCH: 'arm64' }],
  ['n-signage-rtc-linux-armv6', { GOOS: 'linux', GOARCH: 'arm', GOARM: '6' }],
  ['n-signage-rtc-linux-amd64', { GOOS: 'linux', GOARCH: 'amd64' }],
];
for (const [name, env] of targets) {
  run(['build', '-trimpath', '-ldflags=-s -w -buildid=', '-o', path.join(DIST, name), '.'], { CGO_ENABLED: '0', ...env });
}

// files of the package: [name in archive, absolute source, mode]
const files = [
  ['install-rtc-service.sh', path.join(SRC, 'install-rtc-service.sh'), 0o755],
  ...targets.map(([n]) => [n, path.join(DIST, n), 0o755]),
  ['n-signage-rtc.service', path.join(SRC, 'n-signage-rtc.service'), 0o644],
  ['cloud_agent.py', path.join(ROOT, 'N-Signage', 'mpv-agent', 'cloud_agent_v2.1.py'), 0o644],
];
const lf = (name, buf) => (/\.(sh|service|py)$/.test(name) ? Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n')) : buf);
const contents = files.map(([n, p, mode]) => [n, lf(n, fs.readFileSync(p)), mode]);
const sums = contents.map(([n, b]) => `${crypto.createHash('sha256').update(b).digest('hex')}  ${n}`).join('\n') + '\n';
contents.push(['SHA256SUMS', Buffer.from(sums), 0o644]);

// ---- minimal ustar writer ----
function tarHeader(name, size, mode, type = '0') {
  const h = Buffer.alloc(512);
  const put = (s, off, len) => h.write(s, off, len, 'ascii');
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8); put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12); put(oct(Math.floor(Date.UTC(2026, 11, 1) / 1000), 12), 136, 12);
  put('        ', 148, 8); put(type, 156, 1); put('ustar\0', 257, 6); put('00', 263, 2);
  put('root', 265, 32); put('root', 297, 32);
  let sum = 0; for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}
const dir = 'n-signage-rtc-rev5/';
const parts = [tarHeader(dir, 0, 0o755, '5')];
for (const [n, b, mode] of contents) {
  parts.push(tarHeader(dir + n, b.length, mode), b, Buffer.alloc((512 - (b.length % 512)) % 512));
}
parts.push(Buffer.alloc(1024));
const out = path.join(DIST, `n-signage-rtc-rev5-${version}.tar.gz`);
fs.writeFileSync(out, zlib.gzipSync(Buffer.concat(parts), { level: 9 }));
const pkgSha = crypto.createHash('sha256').update(fs.readFileSync(out)).digest('hex');
console.log(`\n${sums}\nPackage: ${out}\n  ${(fs.statSync(out).size / 1e6).toFixed(1)} MB, sha256 ${pkgSha}`);
