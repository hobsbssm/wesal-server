'use strict';
/* Shared test harness: boots server on temp DATA_DIR + ephemeral port. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function boot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wesal-test-'));
  process.env.DATA_DIR = tmp;
  process.env.PORT = '0';
  delete process.env.JWT_SECRET;
  const { server } = require('../src/server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, tmp };
}

function makeHarness(base) {
  let passed = 0, failed = 0;
  function check(name, cond, extra) {
    if (cond) { passed++; console.log('PASS', name); }
    else { failed++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra).slice(0, 400)); }
  }
  async function call(method, p, body, token, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (!opts.raw && body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    const r = await fetch(base + p, {
      method, headers,
      body: body === undefined ? undefined : (opts.raw ? body : JSON.stringify(body)),
    });
    const buf = Buffer.from(await r.arrayBuffer());
    let json = null;
    try { json = JSON.parse(buf.toString('utf8')); } catch {}
    return { status: r.status, json, buf, text: buf.toString('utf8'), headers: r.headers };
  }
  function finish(label) {
    console.log(`\n${label}: ${passed} passed, ${failed} failed`);
    return failed;
  }
  return { check, call, finish };
}

// 1x1 transparent PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64');

module.exports = { boot, makeHarness, PNG_1X1 };
