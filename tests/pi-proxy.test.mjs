// LAN Pi proxy (server/piProxy.js): request checks that run before any connection to a Pi.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { piProxyHandler } from '../server/piProxy.js';

function call({ method = 'POST', url = '/192.168.1.50/5000/api/upload', headers = {} } = {}) {
  const req = Object.assign(new PassThrough(), { method, url, headers: { host: '192.168.1.10:8080', ...headers } });
  const res = {
    statusCode: 200, headers: {}, body: '', headersSent: false, writableFinished: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(b) { this.body = b; this.writableFinished = true; },
    on() {},
  };
  piProxyHandler(req, res);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : null };
}

test('a page on another website cannot upload to or delete from a Pi through the proxy (CSRF)', () => {
  for (const method of ['POST', 'DELETE']) {
    const r = call({ method, headers: { origin: 'https://evil.example' } });
    assert.equal(r.status, 403, method);
    assert.match(r.body.error, /origin/i);
  }
  assert.equal(call({ headers: { origin: 'null' } }).status, 403, 'opaque origin (sandboxed iframe, file://) refused');
});

test('proxy still refuses non-LAN targets and bad paths before the origin matters', () => {
  assert.equal(call({ url: '/8.8.8.8/80/api/status', method: 'GET' }).status, 403);
  assert.equal(call({ url: '/127.0.0.1/5000/api/status', method: 'GET' }).status, 403);
  assert.equal(call({ url: '/192.168.1.50/5000/etc/passwd', method: 'GET' }).status, 400);
  assert.equal(call({ url: '/192.168.1.50/5000/api/../x', method: 'GET' }).status, 400);
});
