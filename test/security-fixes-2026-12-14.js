'use strict';
/* Regression tests for the 2026-12-14 critical/high security fixes:
 * setup atomicity+token+fail-closed, minimal health, encrypted snapshots
 * (tamper/legacy/https), data-key derivation, reviewer reset/delete perms,
 * update-URL allowlist + super_admin gate, session absolute caps + refresh
 * reuse revocation, ID upload token + approved 409, document/report perms,
 * transfer account masking + CAS, push-token cleanup. Local only. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { boot, makeHarness, PNG_1X1 } = require('./helper');
const persistence = require('../src/persistence');
const bank = require('../src/bank-integration');

(async () => {
  const { server, base, tmp } = await boot();
  const { check, call, finish } = makeHarness(base);
  const { db, validUpdateUrl, changeTransferStatus } = require('../src/server');
  try {
    // ---------- minimal public health ----------
    let r = await call('GET', '/api/health');
    check('health minimal: no setupRequired/backup/push', r.status === 200 &&
      r.json.status === 'ok' && !('setupRequired' in r.json) &&
      !('backup' in r.json) && !('push' in r.json), r.json);

    // ---------- setup token + atomic race ----------
    process.env.WESAL_SETUP_TOKEN = 'setup-secret-123';
    r = await call('POST', '/api/admin/setup', { username: 'owner', password: 'OwnerPass1' });
    check('setup without token 403', r.status === 403, r.json);
    r = await call('POST', '/api/admin/setup',
      { username: 'owner', password: 'OwnerPass1', setupToken: 'wrong' });
    check('setup wrong token 403', r.status === 403, r.json);
    const race = await Promise.all([
      call('POST', '/api/admin/setup',
        { username: 'owner', fullName: 'المالك', password: 'OwnerPass1' }, null,
        { headers: { 'x-setup-token': 'setup-secret-123' } }),
      call('POST', '/api/admin/setup',
        { username: 'attacker', fullName: 'مهاجم', password: 'AttackPass1' }, null,
        { headers: { 'x-setup-token': 'setup-secret-123' } }),
    ]);
    const statuses = race.map((x) => x.status).sort();
    check('setup race: exactly one wins (201+409)',
      statuses[0] === 201 && statuses[1] === 409, statuses);
    check('setup race: one employee only',
      db.prepare('SELECT COUNT(*) n FROM employees').get().n === 1);
    delete process.env.WESAL_SETUP_TOKEN;
    const admin = race.find((x) => x.status === 201).json.token;
    const adminPw = race[0].status === 201 ? 'OwnerPass1' : 'AttackPass1';
    await call('POST', '/api/admin/change-password',
      { currentPassword: adminPw, newPassword: 'OwnerPass2' }, admin);

    async function makeEmployee(username, role) {
      const c = await call('POST', '/api/admin/employees',
        { username, fullName: username, role, password: 'TempPass1' }, admin);
      if (c.status !== 201) throw new Error('employee create failed ' + JSON.stringify(c.json));
      const l = await call('POST', '/api/admin/login', { username, password: 'TempPass1' });
      await call('POST', '/api/admin/change-password',
        { currentPassword: 'TempPass1', newPassword: 'TempPass2' }, l.json.token);
      return { id: c.json.id, token: l.json.token, refreshToken: l.json.refreshToken, role };
    }
    const reviewer = await makeEmployee('rev1', 'reviewer');
    const viewer = await makeEmployee('view1', 'viewer');
    const support = await makeEmployee('sup1', 'support');
    const admin2 = await makeEmployee('adm2', 'admin');
    const accountant = await makeEmployee('acct1', 'accountant');
    const executor = await makeEmployee('exec1', 'executor');

    // ---------- ID upload token + approved 409 + status shape ----------
    r = await call('POST', '/api/public/register',
      { fullName: 'عميل أ', mobile: '777111000', username: 'custA', password: 'UserPass1' });
    const custA = r.json.requestId;
    const upTokA = r.json.uploadToken;
    check('register returns uploadToken', r.status === 201 && !!upTokA, r.json);
    check('upload token hashed at rest',
      db.prepare('SELECT upload_token_hash h FROM users WHERE id=?').get(custA).h !== upTokA);
    r = await call('POST', `/api/public/register/${custA}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_front', 'Content-Type': 'image/png' } });
    check('id upload without token 401', r.status === 401, r.json);
    r = await call('POST', `/api/public/register/${custA}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_front', 'x-upload-token': 'nope', 'Content-Type': 'image/png' } });
    check('id upload wrong token 401', r.status === 401, r.json);
    for (const side of ['id_front', 'id_back']) {
      r = await call('POST', `/api/public/register/${custA}/id-document`, PNG_1X1, null,
        { raw: true, headers: { 'x-doc-type': side, 'x-upload-token': upTokA, 'Content-Type': 'image/png' } });
    }
    check('id upload with token ok -> verifying', r.status === 200 && r.json.status === 'verifying', r.json);
    r = await call('POST', `/api/admin/customers/${custA}/approve`, {}, reviewer.token);
    check('reviewer approve intact', r.status === 200 && !!r.json.activationCode, r.json);
    const activationA = r.json.activationCode;
    r = await call('GET', `/api/public/register/${custA}/status`);
    check('status endpoint: no customerNumber', r.status === 200 && !('customerNumber' in r.json), r.json);
    r = await call('POST', `/api/public/register/${custA}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_front', 'x-upload-token': upTokA, 'Content-Type': 'image/png' } });
    check('approved id upload 409', r.status === 409, r.json);

    // legacy account (no upload token hash): migration path still uploads
    const legacyId = 'legacy-cust-1';
    db.prepare(`INSERT INTO users(id,full_name,mobile,username,password_hash,status,created_at,updated_at)
                VALUES(?,?,?,?,?,'pending',?,?)`)
      .run(legacyId, 'عميل قديم', '+967777222000', 'legacy1', 'x',
        new Date().toISOString(), new Date().toISOString());
    r = await call('POST', `/api/public/register/${legacyId}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_card', 'Content-Type': 'image/png' } });
    check('legacy no-token-hash upload allowed (pending)', r.status === 200, r.json);

    // login 403 re-issues upload token; old token dies
    r = await call('POST', '/api/public/register',
      { fullName: 'عميل ب', mobile: '777333000', username: 'custB', password: 'UserPass1' });
    const custB = r.json.requestId;
    const oldTokB = r.json.uploadToken;
    r = await call('POST', '/api/public/login', { identifier: 'custB', password: 'UserPass1' });
    check('login 403 pending returns uploadToken',
      r.status === 403 && !!r.json.uploadToken && r.json.uploadToken !== oldTokB, r.json);
    const newTokB = r.json.uploadToken;
    r = await call('POST', `/api/public/register/${custB}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_front', 'x-upload-token': oldTokB, 'Content-Type': 'image/png' } });
    check('old upload token dead after re-issue', r.status === 401, r.json);
    r = await call('POST', `/api/public/register/${custB}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_front', 'x-upload-token': newTokB, 'Content-Type': 'image/png' } });
    check('re-issued upload token works', r.status === 200, r.json);

    // ---------- reviewer takeover/delete perms ----------
    r = await call('POST', `/api/admin/customers/${custA}/password-reset-code`, {}, reviewer.token);
    check('reviewer reset-code 403 customers.reset_code',
      r.status === 403 && r.json.permission === 'customers.reset_code', r.json);
    r = await call('POST', `/api/admin/customers/${custA}/password-reset-code`, {}, admin2.token);
    check('admin reset-code without customer request 409', r.status === 409, r.json);
    await call('POST', '/api/public/forgot-password', { identifier: 'custA' });
    r = await call('POST', `/api/admin/customers/${custA}/password-reset-code`, {}, reviewer.token);
    check('reviewer reset-code still 403 after request', r.status === 403, r.json);
    r = await call('POST', `/api/admin/customers/${custA}/password-reset-code`, {}, admin2.token);
    check('admin reset-code after request ok', r.status === 200 && /^\d{6}$/.test(r.json.code || ''), r.json);
    r = await call('DELETE', `/api/admin/customers/${custB}`, undefined, reviewer.token);
    check('reviewer delete customer 403 customers.delete',
      r.status === 403 && r.json.permission === 'customers.delete', r.json);

    // ---------- document bytes perm ----------
    r = await call('GET', `/api/admin/customers/${custA}/document`, undefined, viewer.token);
    check('viewer document bytes 403', r.status === 403 && r.json.permission === 'customers.documents', r.json);
    r = await call('GET', `/api/admin/customers/${custA}/document`, undefined, support.token);
    check('support document bytes 403', r.status === 403, r.json);
    r = await call('GET', `/api/admin/customers/${custA}/document`, undefined, reviewer.token);
    check('reviewer document bytes ok', r.status === 200 && r.buf.equals(PNG_1X1), r.status);

    // ---------- report per-type perms ----------
    r = await call('GET', '/api/admin/reports?type=customers&format=csv', undefined, accountant.token);
    check('accountant customers report 403 customers.view',
      r.status === 403 && r.json.permission === 'customers.view', r.json);
    r = await call('GET', '/api/admin/reports?type=audit&format=csv', undefined, accountant.token);
    check('accountant audit report 403 audit.view',
      r.status === 403 && r.json.permission === 'audit.view', r.json);
    r = await call('GET', '/api/admin/reports?type=transfers&format=csv', undefined, accountant.token);
    check('accountant transfers report ok', r.status === 200, r.status);
    // CSV formula guard
    db.prepare(`INSERT INTO users(id,full_name,mobile,username,password_hash,status,created_at,updated_at)
                VALUES(?,?,?,?,?,'pending',?,?)`)
      .run('formula-1', '=2+5', '+967777444000', 'formula1', 'x',
        new Date().toISOString(), new Date().toISOString());
    r = await call('GET', '/api/admin/reports?type=customers&format=csv', undefined, admin);
    check('csv formula cell prefixed', r.status === 200 && r.text.includes("'=2+5"), r.text.slice(0, 200));

    // ---------- update URL allowlist + super_admin gate ----------
    check('validUpdateUrl muse.ai', validUpdateUrl('https://muse.ai/files/x/wesal-1.0.11.apk') === true);
    check('validUpdateUrl githubusercontent subdomain',
      validUpdateUrl('https://objects.githubusercontent.com/x/wesal.apk') === true &&
      validUpdateUrl('https://release-assets.githubusercontent.com/x') === true);
    check('validUpdateUrl rejects javascript/http/evil/creds',
      validUpdateUrl('javascript:alert(1)') === false &&
      validUpdateUrl('http://muse.ai/x.apk') === false &&
      validUpdateUrl('https://evil.com/wesal.apk') === false &&
      validUpdateUrl('https://muse.ai@evil.com/x') === false &&
      validUpdateUrl('https://githubusercontent.com/x') === false);
    r = await call('PUT', '/api/admin/app-version', { updateUrl: 'javascript:alert(1)' }, admin);
    check('app-version javascript: 400', r.status === 400, r.json);
    r = await call('PUT', '/api/admin/app-version', { updateUrl: 'http://muse.ai/wesal-1.0.11.apk' }, admin);
    check('app-version http 400', r.status === 400, r.json);
    r = await call('PUT', '/api/admin/app-version', { updateUrl: 'https://evil.example/wesal-1.0.11.apk' }, admin);
    check('app-version bad host 400', r.status === 400, r.json);
    r = await call('PUT', '/api/admin/app-version',
      { updateUrl: 'https://muse.ai/files/x/wesal-1.0.11.apk' }, admin);
    check('app-version muse.ai link-only ok, code derived 12',
      r.status === 200 && r.json.appVersion.latestVersionCode === 12 &&
      r.json.appVersion.latestVersion === '1.0.11', r.json);
    r = await call('PUT', '/api/admin/app-version',
      { updateUrl: 'https://muse.ai/files/y/wesal-1.0.12.apk' }, admin2.token);
    check('admin (non-super) changing updateUrl 403', r.status === 403, r.json);
    r = await call('PUT', '/api/admin/settings',
      { appVersion: { updateUrl: 'https://muse.ai/files/y/wesal-1.0.12.apk' } }, admin2.token);
    check('admin settings changing updateUrl 403', r.status === 403, r.json);
    r = await call('GET', '/api/public/config');
    check('public config still forced 1.0.11 muse.ai',
      r.json.appVersion.updateUrl.includes('muse.ai') &&
      r.json.appVersion.latestVersionCode === 12, r.json.appVersion);
    await call('PUT', '/api/admin/app-version', { updateUrl: '', forced: false }, admin);

    // ---------- fee-quote caps ----------
    r = await call('POST', '/api/public/fee-quote',
      { fromBankId: 'alqutaibi', toBankId: 'alkuraimi', amount: 0.001 });
    check('fee-quote amount rounding to 0 rejected', r.status === 400, r.json);
    r = await call('POST', '/api/public/fee-quote',
      { fromBankId: 'alqutaibi', toBankId: 'alkuraimi', amount: 100000001 });
    check('fee-quote over cap rejected', r.status === 400, r.json);

    // ---------- sessions: user TTL 24h, refresh reuse, absolute caps ----------
    await call('POST', '/api/public/activate', { identifier: 'custA', activationCode: activationA });
    r = await call('POST', '/api/public/login', { identifier: 'custA', password: 'UserPass1' });
    check('custA login ok', r.status === 200 && !!r.json.token, r.json);
    const payload = JSON.parse(Buffer.from(r.json.token.split('.')[1], 'base64url').toString());
    check('user access token TTL 24h', payload.exp - payload.iat === 86400, payload);
    const userRefresh1 = r.json.refreshToken;
    const userToken1 = r.json.token;
    r = await call('POST', '/api/user/auth/refresh', { refreshToken: userRefresh1 });
    check('user refresh rotates', r.status === 200 && r.json.refreshToken !== userRefresh1, r.json);
    const userRefresh2 = r.json.refreshToken;
    const userToken2 = r.json.token;
    r = await call('POST', '/api/user/auth/refresh', { refreshToken: userRefresh1 });
    check('refresh reuse 401', r.status === 401, r.json);
    r = await call('GET', '/api/user/me', undefined, userToken2);
    check('refresh reuse revokes session (access dead)', r.status === 401, r.json);
    r = await call('POST', '/api/user/auth/refresh', { refreshToken: userRefresh2 });
    check('refresh reuse revokes session (current refresh dead)', r.status === 401, r.json);
    void userToken1;
    // absolute cap: backdate a fresh user session past 90d
    r = await call('POST', '/api/public/login', { identifier: 'custA', password: 'UserPass1' });
    const capRefresh = r.json.refreshToken;
    db.prepare(`UPDATE sessions SET created_at=? WHERE principal_type='user' AND principal_id=? AND revoked_at IS NULL`)
      .run(new Date(Date.now() - 91 * 864e5).toISOString(), custA);
    r = await call('POST', '/api/user/auth/refresh', { refreshToken: capRefresh });
    check('user session absolute cap 90d: refresh 401', r.status === 401, r.json);
    // employee absolute cap 30d
    const empLogin = await call('POST', '/api/admin/login', { username: 'adm2', password: 'TempPass2' });
    db.prepare(`UPDATE sessions SET created_at=? WHERE id=?`)
      .run(new Date(Date.now() - 31 * 864e5).toISOString(), empLogin.json.sessionId);
    r = await call('POST', '/api/admin/auth/refresh', { refreshToken: empLogin.json.refreshToken });
    check('employee session absolute cap 30d: refresh 401', r.status === 401, r.json);
    r = await call('GET', '/api/admin/me', undefined, empLogin.json.token);
    check('employee absolute cap: access token dead too', r.status === 401, r.json);

    // ---------- transfer masking + CAS ----------
    r = await call('POST', '/api/public/login', { identifier: 'custA', password: 'UserPass1' });
    const userToken = r.json.token;
    r = await call('POST', '/api/user/transfers', {
      fromBankId: 'alqutaibi', toBankId: 'alkuraimi', fromAccount: '111222333444',
      toAccount: '999888777666', beneficiaryName: 'مستفيد', amount: 5000,
    }, userToken);
    check('transfer created (own view full accounts)',
      r.status === 201 && r.json.fromAccount === '111222333444', r.json);
    const tid = r.json.id;
    r = await call('GET', '/api/admin/transfers', undefined, admin);
    const listed = r.json.items.find((t) => t.id === tid);
    check('admin transfer list masked',
      !!listed && listed.fromAccount !== '111222333444' &&
      listed.fromAccount.endsWith('3444') && listed.toAccount.endsWith('7666'), listed);
    r = await call('GET', `/api/admin/transfers/${tid}`, undefined, reviewer.token);
    check('reviewer transfer detail masked', r.status === 200 && r.json.fromAccount !== '111222333444', r.json);
    r = await call('GET', `/api/admin/transfers/${tid}`, undefined, executor.token);
    check('executor transfer detail full', r.status === 200 && r.json.fromAccount === '111222333444', r.json);
    r = await call('GET', `/api/admin/transfers/${tid}`, undefined, admin);
    check('super transfer detail full', r.status === 200 && r.json.fromAccount === '111222333444', r.json);
    // CAS: stale row must lose against a concurrent status change
    const stale = db.prepare('SELECT * FROM transfers WHERE id=?').get(tid);
    db.prepare("UPDATE transfers SET status='under_review' WHERE id=?").run(tid);
    let casThrew = null;
    try {
      await changeTransferStatus(stale, 'approved', 'employee', 1, 'tester', null, '127.0.0.1');
    } catch (e) { casThrew = e; }
    check('transfer CAS race -> 409, status untouched',
      !!casThrew && casThrew.status === 409 &&
      db.prepare('SELECT status FROM transfers WHERE id=?').get(tid).status === 'under_review',
      casThrew && casThrew.message);

    // ---------- push token cleanup ----------
    const nowIso = new Date().toISOString();
    db.prepare(`INSERT INTO device_tokens(user_id,token,created_at,updated_at) VALUES(?,?,?,?)`)
      .run(custA, 'u'.repeat(60), nowIso, nowIso);
    r = await call('POST', '/api/user/logout', {}, userToken);
    check('user logout ok', r.status === 200, r.json);
    check('user logout deletes device tokens',
      db.prepare('SELECT COUNT(*) n FROM device_tokens WHERE user_id=?').get(custA).n === 0);
    const pushEmp = await makeEmployee('push1', 'viewer');
    db.prepare(`INSERT INTO employee_device_tokens(employee_id,token,created_at,updated_at) VALUES(?,?,?,?)`)
      .run(pushEmp.id, 'e'.repeat(60), nowIso, nowIso);
    await call('POST', '/api/admin/logout', {}, pushEmp.token);
    check('employee logout deletes device tokens',
      db.prepare('SELECT COUNT(*) n FROM employee_device_tokens WHERE employee_id=?').get(pushEmp.id).n === 0);
    const pushEmp2 = await makeEmployee('push2', 'viewer');
    db.prepare(`INSERT INTO employee_device_tokens(employee_id,token,created_at,updated_at) VALUES(?,?,?,?)`)
      .run(pushEmp2.id, 'f'.repeat(60), nowIso, nowIso);
    await call('DELETE', `/api/admin/employees/${pushEmp2.id}`, undefined, admin);
    check('employee deactivation deletes device tokens',
      db.prepare('SELECT COUNT(*) n FROM employee_device_tokens WHERE employee_id=?').get(pushEmp2.id).n === 0);
    const pushEmp3 = await makeEmployee('push3', 'viewer');
    db.prepare(`INSERT INTO employee_device_tokens(employee_id,token,created_at,updated_at) VALUES(?,?,?,?)`)
      .run(pushEmp3.id, 'g'.repeat(60), nowIso, nowIso);
    await call('POST', `/api/admin/employees/${pushEmp3.id}/reset-password`,
      { newPassword: 'ResetPass1' }, admin);
    check('employee password reset deletes device tokens',
      db.prepare('SELECT COUNT(*) n FROM employee_device_tokens WHERE employee_id=?').get(pushEmp3.id).n === 0);

    // ---------- setup fail-closed when restore failed ----------
    persistence.markRestoreFailed('test simulated restore failure');
    r = await call('POST', '/api/admin/setup', { username: 'takeover', password: 'TakePass1' });
    check('setup refused 503 when restore failed', r.status === 503, r.json);
    await persistence.restoreIfNeeded(tmp, {}); // reset lineage: not-configured
    check('lineage reset after not-configured restore', persistence.isRestoreFailed() === false);

    // ---------- snapshot encryption unit ----------
    const env = { JWT_SECRET: 'unit-jwt-secret' };
    const plain = Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(500, 7)]);
    const enc = persistence.encryptSnapshot(plain, env);
    check('snapshot encrypted (magic, no plaintext)',
      enc.subarray(0, 8).toString() === 'WESALBK1' && !enc.includes(plain.subarray(100, 140)));
    check('snapshot decrypt roundtrip', persistence.decryptSnapshot(enc, env).equals(plain));
    const tampered = Buffer.from(enc);
    tampered[tampered.length - 1] ^= 0xff;
    let tamperThrew = false;
    try { persistence.decryptSnapshot(tampered, env); } catch { tamperThrew = true; }
    check('tampered snapshot fails decrypt', tamperThrew);
    check('legacy plaintext snapshot accepted for migration',
      persistence.decryptSnapshot(plain, env).equals(plain));
    let wrongKeyThrew = false;
    try { persistence.decryptSnapshot(enc, { JWT_SECRET: 'other' }); } catch { wrongKeyThrew = true; }
    check('snapshot wrong key fails', wrongKeyThrew);
    const httpCfg = persistence.backupConfig({
      BACKUP_S3_ENDPOINT: 'http://s3.us-east-005.backblazeb2.com',
      BACKUP_S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's',
    });
    check('http backup endpoint flagged insecure', !!httpCfg && httpCfg.insecure === true, httpCfg);
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wesal-failclosed-'));
    const httpRestore = await persistence.restoreIfNeeded(freshDir, {
      BACKUP_S3_ENDPOINT: 'http://s3.us-east-005.backblazeb2.com',
      BACKUP_S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's',
      JWT_SECRET: 'unit-jwt-secret',
    }, async () => { throw new Error('must not fetch http'); });
    check('http endpoint restore fails closed',
      httpRestore === false && persistence.isRestoreFailed() === true);
    // tampered remote snapshot -> restore failed lineage, no DB file written
    const tamperFetch = async () => ({
      ok: true, status: 200, arrayBuffer: async () => tampered,
      text: async () => '', headers: { get: () => null },
    });
    const freshDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wesal-tamper-'));
    const tamperRestore = await persistence.restoreIfNeeded(freshDir2, {
      BACKUP_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
      BACKUP_S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's',
      JWT_SECRET: 'unit-jwt-secret',
    }, tamperFetch);
    check('tampered remote snapshot: restore fails, no fresh DB',
      tamperRestore === false && persistence.isRestoreFailed() === true &&
      !fs.existsSync(path.join(freshDir2, 'wesal.db')));
    // legacy plaintext remote snapshot restores (migration)
    const legacyFetch = async () => ({
      ok: true, status: 200, arrayBuffer: async () => plain,
      text: async () => '', headers: { get: () => null },
    });
    const freshDir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'wesal-legacy-snap-'));
    const legacyRestore = await persistence.restoreIfNeeded(freshDir3, {
      BACKUP_S3_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
      BACKUP_S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's',
      JWT_SECRET: 'unit-jwt-secret',
    }, legacyFetch);
    check('legacy plaintext snapshot restores once (migration)',
      legacyRestore === true && persistence.isRestoreFailed() === false &&
      fs.existsSync(path.join(freshDir3, 'wesal.db')));
    await persistence.restoreIfNeeded(tmp, {}); // reset lineage

    // ---------- data key unit ----------
    const jwtKey = bank.getDataKey({ JWT_SECRET: 'unit-jwt' });
    check('data key derived from JWT_SECRET (not dev)', jwtKey.dev === false);
    const devKey = bank.getDataKey({});
    check('dev key only outside production', devKey.dev === true &&
      !devKey.key.equals(jwtKey.key));
    const legacyEnc = bank.encryptText('123456789', devKey.key);
    check('legacy dev-key ciphertext decrypts with current key (fallback)',
      bank.decryptText(legacyEnc, jwtKey.key, { JWT_SECRET: 'unit-jwt' }) === '123456789');
    let prodThrew = false;
    try { bank.getDataKey({ RENDER: 'true' }); } catch { prodThrew = true; }
    check('production without key env refuses dev key', prodThrew);
    check('WESAL_DATA_KEY still honoured',
      bank.getDataKey({ WESAL_DATA_KEY: 'a'.repeat(64), RENDER: 'true' }).dev === false);
  } finally {
    server.close();
  }
  process.exit(finish('security-fixes-2026-12-14') ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
