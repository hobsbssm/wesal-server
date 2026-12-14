'use strict';
/* Refresh-token persistence + B2 backup unit/integration checks. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { boot, makeHarness, PNG_1X1 } = require('./helper');
const persistence = require('../src/persistence');

(async () => {
  const { server, base, tmp } = await boot();
  const h = makeHarness(base);
  try {
    // --- admin setup returns refresh token; refresh rotates ---
    const setup = await h.call('POST', '/api/admin/setup',
      { username: 'owner1', fullName: 'Owner', password: 'Str0ng!Passw0rd' });
    h.check('setup 201 + refreshToken', setup.status === 201 && !!setup.json.refreshToken, setup.json);
    const rt1 = setup.json.refreshToken;
    const r1 = await h.call('POST', '/api/admin/auth/refresh', { refreshToken: rt1 });
    h.check('refresh ok + new pair', r1.status === 200 && !!r1.json.token &&
      !!r1.json.refreshToken && r1.json.refreshToken !== rt1, r1.json);
    const me = await h.call('GET', '/api/admin/me', undefined, r1.json.token);
    h.check('refreshed access token works', me.status === 200, me.json);
    const bad = await h.call('POST', '/api/admin/auth/refresh', { refreshToken: 'x'.repeat(40) });
    h.check('garbage refresh 401', bad.status === 401, bad.json);
    const wrongType = await h.call('POST', '/api/auth/refresh', { refreshToken: r1.json.refreshToken });
    h.check('employee refresh not usable as user', wrongType.status === 401, wrongType.json);
    // Replay of the rotated-out token revokes the whole session.
    const reuse = await h.call('POST', '/api/admin/auth/refresh', { refreshToken: rt1 });
    h.check('old refresh token rejected after rotation', reuse.status === 401, reuse.json);
    const meAfter = await h.call('GET', '/api/admin/me', undefined, r1.json.token);
    h.check('refresh reuse revokes session (access token dead)', meAfter.status === 401, meAfter.json);
    const refreshAfter = await h.call('POST', '/api/admin/auth/refresh',
      { refreshToken: r1.json.refreshToken });
    h.check('refresh reuse revokes session (current refresh dead)', refreshAfter.status === 401, refreshAfter.json);
    const relogin = await h.call('POST', '/api/admin/login',
      { username: 'owner1', password: 'Str0ng!Passw0rd' });
    h.check('re-login after reuse revocation', relogin.status === 200 && !!relogin.json.token, relogin.json);
    r1.json.token = relogin.json.token;

    // public health is minimal; detailed health is admin-only
    const health = await h.call('GET', '/api/health');
    h.check('public health minimal (no setup/backup/push)', health.status === 200 &&
      health.json.status === 'ok' && !('setupRequired' in health.json) &&
      !('backup' in health.json) && !('push' in health.json), health.json);

    // pending request status 404 shape (customer resync relies on it)
    const missing = await h.call('GET', '/api/public/register/nope-id/status');
    h.check('missing register status 404', missing.status === 404, missing.json);

    // --- ID front/back both required ---
    const reg = await h.call('POST', '/api/public/register', {
      fullName: 'Test User', mobile: '777123456', username: 'testuser1',
      password: 'Str0ng!Passw0rd', confirmPassword: 'Str0ng!Passw0rd' });
    h.check('register ok', reg.status === 201, reg.json);
    const rid = reg.json.requestId;
    const upFront = await h.call('POST', `/api/public/register/${rid}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_front', 'x-upload-token': reg.json.uploadToken, 'Content-Type': 'image/png' } });
    h.check('front only: hasFront, not complete, still pending',
      upFront.status === 200 && upFront.json.hasFront === true && upFront.json.hasBack === false &&
      upFront.json.hasDocument === false && upFront.json.status === 'pending', upFront.json);
    const st1 = await h.call('GET', `/api/public/register/${rid}/status`);
    h.check('status exposes sides', st1.json.hasFront === true && st1.json.hasBack === false, st1.json);
    const upBack = await h.call('POST', `/api/public/register/${rid}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_back', 'x-upload-token': reg.json.uploadToken, 'Content-Type': 'image/png' } });
    h.check('back completes -> verifying', upBack.status === 200 &&
      upBack.json.hasDocument === true && upBack.json.status === 'verifying', upBack.json);
    const chg = await h.call('POST', '/api/admin/change-password',
      { currentPassword: 'Str0ng!Passw0rd', newPassword: 'Str0ng!Passw0rd2', confirmPassword: 'Str0ng!Passw0rd2' },
      r1.json.token);
    h.check('forced password change keeps current session', chg.status === 200, chg.json);
    const detail = await h.call('GET', `/api/admin/customers/${rid}`, undefined, r1.json.token);
    const types = (detail.json.documents || []).map((d) => d.docType).sort();
    h.check('admin detail lists both sides', JSON.stringify(types) === '["id_back","id_front"]', detail.json);
    const frontDoc = detail.json.documents.find((d) => d.docType === 'id_front');
    const view = await h.call('GET', `/api/admin/customers/${rid}/documents/${frontDoc.id}`,
      undefined, r1.json.token);
    h.check('admin can view front image', view.status === 200 && view.buf.length > 0);

    // --- transfer lifecycle: every admin action must be allowed ---
    const { TRANSFER_TRANSITIONS, db: dbx } = require('../src/server');
    const uiPairs = [['submitted','under_review'],['submitted','approved'],['submitted','rejected'],
      ['under_review','approved'],['under_review','rejected'],['approved','executing'],
      ['approved','failed'],['approved','rejected'],['executing','completed'],['executing','failed'],
      ['failed','executing'],['failed','cancelled']];
    h.check('transition map covers all admin UI actions',
      uiPairs.every(([a,b]) => (TRANSFER_TRANSITIONS[a]||[]).includes(b)));
    const nowIso = new Date().toISOString();
    const mkTransfer = (ref) => dbx.prepare(`INSERT INTO transfers(reference,user_id,from_bank_id,to_bank_id,
      from_account,from_holder_name,to_account,beneficiary_name,amount,fee,total,currency,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(ref, rid, 'alqutaibi', 'alkuraimi', '123', 'A', '456', 'B', 1000, 10, 1010, 'YER',
        'submitted', nowIso, nowIso).lastInsertRowid;
    const tid = mkTransfer('TEST-LIFECYCLE-1');
    for (const next of ['approved', 'executing', 'failed', 'executing', 'completed']) {
      const r = await h.call('POST', `/api/admin/transfers/${tid}/status`, { status: next }, r1.json.token);
      h.check(`transfer -> ${next}`, r.status === 200 && r.json.status === next, r.json);
    }
    const tid2 = mkTransfer('TEST-LIFECYCLE-2');
    for (const next of ['under_review', 'approved', 'executing', 'completed']) {
      const r = await h.call('POST', `/api/admin/transfers/${tid2}/status`, { status: next }, r1.json.token);
      h.check(`transfer2 -> ${next}`, r.status === 200 && r.json.status === next, r.json);
    }
    const backwards = await h.call('POST', `/api/admin/transfers/${tid2}/status`,
      { status: 'executing' }, r1.json.token);
    h.check('completed is terminal (409)', backwards.status === 409, backwards.json);

    // --- FCM sender (mock Google endpoints) ---
    const { createFcm } = require('../src/fcm');
    const crypto2 = require('node:crypto');
    const { privateKey } = crypto2.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const sa = { client_email: 'test@wesal.iam.gserviceaccount.com', project_id: 'wesal-test',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
    let sentBody = null;
    const mockGoogle = async (url, opts) => {
      if (String(url).includes('oauth2')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'tok', expires_in: 3600 }) };
      }
      sentBody = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({ name: 'x' }) };
    };
    const fcmTest = createFcm({ env: { FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(sa) }, fetchImpl: mockGoogle });
    h.check('fcm configured with service account', fcmTest.configured() === true);
    const pushRes = await fcmTest.sendToTokens(['f'.repeat(100)],
      { title: 't', body: 'b', data: { type: 'test' } });
    h.check('fcm send ok + wesal_alerts channel + sound',
      pushRes.sent === 1 && sentBody.message.android.notification.channel_id === 'wesal_alerts' &&
      sentBody.message.android.notification.sound === 'default' &&
      sentBody.message.android.priority === 'HIGH', pushRes);
    const fcmOff = createFcm({ env: {}, fetchImpl: mockGoogle });
    const offRes = await fcmOff.sendToTokens(['f'.repeat(100)], { title: 't', body: 'b' });
    h.check('fcm inert without credentials', offRes.configured === false && offRes.skipped === 'no-credentials');
    const health2 = await h.call('GET', '/api/admin/health', undefined, r1.json.token);
    h.check('admin health push+backup status', health2.status === 200 &&
      health2.json.push && health2.json.push.configured === false &&
      health2.json.backup && health2.json.backup.configured === false, health2.json);
    const testPush = await h.call('POST', '/api/admin/notifications/test-push', {}, r1.json.token);
    h.check('admin test-push endpoint responds honestly',
      testPush.status === 200 && testPush.json.configured === false, testPush.json);

    // --- persistence: config + empty-DB guard + upload/restore round-trip with mock S3 ---
    const cfg = persistence.backupConfig({
      BACKUP_S3_ENDPOINT: 's3.us-east-005.backblazeb2.com',
      BACKUP_S3_BUCKET: 'wesal-backup', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's',
    });
    h.check('backupConfig wesal defaults', !!cfg && cfg.bucket === 'wesal-backup' &&
      cfg.key === 'wesal-backup/wesal.db' && cfg.region === 'us-east-005', cfg);
    h.check('backupConfig inert when unset', persistence.backupConfig({}) === null);

    const store = new Map();
    const mockFetch = async (url, opts = {}) => {
      const key = String(url);
      if (opts.method === 'PUT') { store.set(key, Buffer.from(opts.body)); return { ok: true, status: 200, text: async () => '', headers: { get: () => null } }; }
      if (opts.method === 'HEAD') {
        const b = store.get(key);
        return b
          ? { ok: true, status: 200, text: async () => '', headers: { get: (n) => n === 'content-length' ? String(b.length) : null } }
          : { ok: false, status: 404, text: async () => '<Code>NoSuchKey</Code>', headers: { get: () => null } };
      }
      const b = store.get(key);
      return b
        ? { ok: true, status: 200, arrayBuffer: async () => b, text: async () => '', headers: { get: () => null } }
        : { ok: false, status: 404, text: async () => '<Code>NoSuchKey</Code>', headers: { get: () => null } };
    };
    const env = {
      BACKUP_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
      BACKUP_S3_BUCKET: 'wesal-backup', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's',
      JWT_SECRET: 'test-jwt-secret-for-backup-encryption',
    };
    const { db } = require('../src/server');
    const handle = persistence.startBackups(db, tmp, env, mockFetch);
    const up = await handle.snapshot('test');
    h.check('snapshot uploaded to mock B2', up === true && store.size === 1, [...store.keys()]);
    h.check('snapshot is encrypted (not plaintext SQLite)',
      ![...store.values()][0].subarray(0, 15).toString().startsWith('SQLite'), [...store.values()][0].length);
    handle.stop();

    // restore into a fresh dir
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'wesal-restore-'));
    const restored = await persistence.restoreIfNeeded(fresh, env, mockFetch);
    h.check('restore downloads snapshot', restored === true &&
      fs.existsSync(path.join(fresh, 'wesal.db')), fs.readdirSync(fresh));
    const again = await persistence.restoreIfNeeded(fresh, env, mockFetch);
    h.check('restore skipped when local DB exists', again === false);

    // empty-DB guard: DB with no employees must not overwrite remote snapshot
    const { DatabaseSync } = require('node:sqlite');
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wesal-empty-'));
    const emptyDb = new DatabaseSync(path.join(emptyDir, 'wesal.db'));
    emptyDb.exec('CREATE TABLE employees(id INTEGER PRIMARY KEY)');
    const guard = persistence.startBackups(emptyDb, emptyDir, env, mockFetch);
    const before = [...store.values()][0].length;
    const skipped = await guard.snapshot('test-guard');
    h.check('empty DB does not overwrite remote snapshot',
      skipped === false && [...store.values()][0].length === before);
    guard.stop(); emptyDb.close();
  } finally {
    server.close();
  }
  process.exit(h.finish('refresh-backup') ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
