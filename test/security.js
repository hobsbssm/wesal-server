'use strict';
/* WESAL security/RBAC/fees/ads/reports/audit:
 * 8-role RBAC denial, fee tiers + per-pair + snapshot, idempotency header,
 * receipt gating (admin), activation reissue, needs_data/suspended states,
 * ads schedule/placement, broadcast, banks CRUD, reports CSV/XLSX/PDF,
 * maintenance + app version, hash-chained audit verify + tamper detection. */
const { boot, makeHarness, PNG_1X1 } = require('./helper');

(async () => {
  const { server, base } = await boot();
  const { check, call, finish } = makeHarness(base);
  const { db, verifyAuditChain } = require('../src/server');
  try {
    let r = await call('GET', '/api/admin/dashboard');
    check('unauth admin 401', r.status === 401, r.status);
    r = await call('GET', '/api/user/me');
    check('unauth user 401', r.status === 401, r.status);

    r = await call('POST', '/api/admin/setup', { username: 'owner', password: 'OwnerPass1' });
    const admin = r.json.token;
    await call('POST', '/api/admin/change-password', { currentPassword: 'OwnerPass1', newPassword: 'OwnerPass2' }, admin);

    // create one employee per role, log in + forced change
    async function makeEmployee(username, role) {
      const c = await call('POST', '/api/admin/employees',
        { username, fullName: username, role, password: 'TempPass1' }, admin);
      if (c.status !== 201) throw new Error('employee create failed ' + JSON.stringify(c.json));
      const l = await call('POST', '/api/admin/login', { username, password: 'TempPass1' });
      const blocked = await call('GET', '/api/admin/dashboard', undefined, l.json.token);
      check(`${role}: forced password change`, l.json.mustChangePassword === true && blocked.status === 403, blocked.json);
      await call('POST', '/api/admin/change-password',
        { currentPassword: 'TempPass1', newPassword: 'TempPass2' }, l.json.token);
      return { id: c.json.id, token: l.json.token, role };
    }
    const viewer = await makeEmployee('viewer1', 'viewer');
    const reviewer = await makeEmployee('reviewer1', 'reviewer');
    const executor = await makeEmployee('executor1', 'executor');
    const adsMgr = await makeEmployee('ads1', 'ads_manager');
    const accountant = await makeEmployee('acct1', 'accountant');
    const support = await makeEmployee('support1', 'support');
    const admin2 = await makeEmployee('admin2', 'admin');
    r = await call('GET', '/api/admin/roles', undefined, admin);
    check('8 roles listed', r.json.items.length === 8 &&
      r.json.items.map((x) => x.role).join(',') ===
      'super_admin,admin,reviewer,executor,support,ads_manager,accountant,viewer', r.json);

    // approved user + transfer for RBAC checks
    async function makeUser(username, mobile) {
      const reg = await call('POST', '/api/public/register',
        { fullName: 'عميل ' + username, mobile, username, password: 'UserPass1' });
      const id = reg.json.requestId;
      await call('POST', `/api/public/register/${id}/id-document`, PNG_1X1, null,
        { raw: true, headers: { 'x-doc-type': 'passport', 'x-upload-token': reg.json.uploadToken, 'Content-Type': 'image/png' } });
      const ap = await call('POST', `/api/admin/customers/${id}/approve`, {}, admin);
      await call('POST', '/api/public/activate', { identifier: username, activationCode: ap.json.activationCode });
      const l = await call('POST', '/api/public/login', { identifier: username, password: 'UserPass1' });
      return { id, token: l.json.token, username };
    }
    const user = await makeUser('cust1', '771111222');
    r = await call('GET', '/api/admin/dashboard', undefined, user.token);
    check('user token cannot access admin', r.status === 401, r.status);
    r = await call('POST', '/api/user/transfers', {
      fromBankId: 'alqutaibi', toBankId: 'alkuraimi', fromAccount: '111222333',
      toAccount: '444555666', beneficiaryName: 'مستفيد', amount: 3000,
    }, user.token, { headers: { 'Idempotency-Key': 'hdr-key-1' } });
    check('transfer via Idempotency-Key header', r.status === 201 && r.json.idempotencyKey === 'hdr-key-1', r.json);
    const transfer = r.json;
    const replay = await call('POST', '/api/user/transfers', {
      fromBankId: 'alqutaibi', toBankId: 'alkuraimi', fromAccount: '111222333',
      toAccount: '444555666', beneficiaryName: 'مستفيد', amount: 3000,
    }, user.token, { headers: { 'Idempotency-Key': 'hdr-key-1' } });
    check('header idempotent replay', replay.status === 200 && replay.json.id === transfer.id, replay.json);
    r = await call('GET', '/api/user/transfers', undefined, user.token);
    check('only one transfer after replay', r.json.items.length === 1, r.json.items.length);

    // RBAC denials
    r = await call('POST', '/api/admin/fee-rules', { name: 'x', fixedFee: 1 }, viewer.token);
    check('RBAC: viewer cannot manage fees', r.status === 403 && r.json.code === 'FORBIDDEN' && r.json.permission === 'fees.manage', r.json);
    r = await call('POST', `/api/admin/customers/${user.id}/suspend`, {}, viewer.token);
    check('RBAC: viewer cannot review customers', r.status === 403 && r.json.permission === 'customers.review', r.json);
    r = await call('GET', '/api/admin/customers', undefined, adsMgr.token);
    check('RBAC: ads_manager cannot view customers', r.status === 403, r.json);
    r = await call('GET', '/api/admin/reports/transfers.csv', undefined, viewer.token);
    check('RBAC: viewer cannot export reports', r.status === 403 && r.json.permission === 'reports.view', r.json);
    r = await call('POST', '/api/admin/employees', { username: 'x1user', role: 'viewer', password: 'TempPass1' }, admin2.token);
    check('RBAC: admin cannot manage employees', r.status === 403 && r.json.permission === 'employees.manage', r.json);
    r = await call('GET', '/api/admin/audit', undefined, reviewer.token);
    check('RBAC: reviewer cannot view audit', r.status === 403, r.json);
    // reviewer can review but not execute; executor can execute but not review
    r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: 'under_review' }, executor.token);
    check('RBAC: executor cannot review transfer', r.status === 403 && r.json.permission === 'transfers.review', r.json);
    r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: 'under_review' }, reviewer.token);
    check('reviewer under_review ok', r.status === 200, r.json);
    r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: 'approved' }, reviewer.token);
    check('reviewer approve ok', r.status === 200, r.json);
    r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: 'executing' }, reviewer.token);
    check('RBAC: reviewer cannot execute', r.status === 403 && r.json.permission === 'transfers.execute', r.json);
    r = await call('GET', `/api/admin/transfers/${transfer.id}/receipt.pdf`, undefined, executor.token);
    check('admin receipt 409 before completed', r.status === 409, r.status);
    r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: 'executing' }, executor.token);
    check('executor executing ok', r.status === 200, r.json);
    r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: 'completed' }, executor.token);
    check('executor completed ok', r.status === 200 && r.json.status === 'completed', r.json);
    r = await call('GET', `/api/admin/transfers/${transfer.id}/receipt`, undefined, accountant.token);
    check('accountant receipt after completed', r.status === 200 && r.json.qrData.includes(transfer.reference), r.json);

    // fee tiers + per-pair + snapshot
    r = await call('POST', '/api/admin/fee-rules', {
      name: 'قطيبي->كريمي صغير', fromBankId: 'alqutaibi', toBankId: 'alkuraimi',
      amountMin: 0, amountMax: 5000, fixedFee: 50, percent: 0, minFee: 50,
    }, accountant.token);
    check('accountant creates pair tier rule', r.status === 201, r.json);
    const tierRuleId = r.json.id;
    r = await call('POST', '/api/admin/fee-rules', {
      name: 'قطيبي->كريمي كبير', fromBankId: 'alqutaibi', toBankId: 'alkuraimi',
      amountMin: 5000.01, amountMax: null, fixedFee: 0, percent: 2, minFee: 200, maxFee: 3000,
    }, admin);
    check('large tier rule', r.status === 201, r.json);
    r = await call('POST', '/api/public/fee-quote', { fromBankId: 'alqutaibi', toBankId: 'alkuraimi', amount: 3000 });
    check('fee tier small = fixed 50', r.json.fee === 50 && r.json.feeRuleId === tierRuleId, r.json);
    r = await call('POST', '/api/public/fee-quote', { fromBankId: 'alqutaibi', toBankId: 'alkuraimi', amount: 100000 });
    check('fee tier large = 2% capped 3000', r.json.fee === 2000, r.json);
    r = await call('POST', '/api/public/fee-quote', { fromBankId: 'alqutaibi', toBankId: 'alkuraimi', amount: 1000000 });
    check('fee max cap', r.json.fee === 3000, r.json);
    r = await call('POST', '/api/public/fee-quote', { fromBankId: 'alkuraimi', toBankId: 'alqutaibi', amount: 3000 });
    check('reverse pair uses global rule (1%+100)', r.json.fee === 130, r.json);
    r = await call('POST', '/api/user/transfers', {
      fromBankId: 'alqutaibi', toBankId: 'alkuraimi', fromAccount: '111222333',
      toAccount: '444555666', beneficiaryName: 'مستفيد', amount: 3000, clientRequestId: 'snap-1',
    }, user.token);
    check('transfer snapshots tier fee 50', r.status === 201 && r.json.fee === 50 && r.json.feeSnapshot.fixedFee === 50, r.json);
    const snapTransfer = r.json;
    await call('PUT', `/api/admin/fee-rules/${tierRuleId}`, { fixedFee: 999, minFee: 999 }, admin);
    r = await call('GET', `/api/user/transfers/${snapTransfer.id}`, undefined, user.token);
    check('snapshot unchanged after rule edit', r.json.fee === 50 && r.json.feeSnapshot.fixedFee === 50, r.json);
    r = await call('POST', '/api/public/fee-quote', { fromBankId: 'alqutaibi', toBankId: 'alkuraimi', amount: 3000 });
    check('new orders use new fee', r.json.fee === 999, r.json);

    // banks CRUD
    r = await call('POST', '/api/admin/banks', { id: 'test-bank', nameAr: 'بنك اختبار', initials: 'خ' }, admin);
    check('admin adds bank', r.status === 201, r.json);
    r = await call('GET', '/api/public/banks');
    check('public banks now 3', r.json.items.length === 3, r.json.items);
    r = await call('DELETE', '/api/admin/banks/test-bank', undefined, admin);
    check('bank deactivate (soft)', r.status === 200, r.json);
    r = await call('GET', '/api/public/banks');
    check('public banks back to 2', r.json.items.length === 2, r.json.items);
    r = await call('POST', '/api/admin/banks', { nameAr: 'بنك ممنوع' }, viewer.token);
    check('RBAC: viewer cannot add bank', r.status === 403, r.json);

    // ads: placement + schedule
    const past = new Date(Date.now() - 86400000).toISOString();
    const future = new Date(Date.now() + 86400000).toISOString();
    r = await call('POST', '/api/admin/ads', { title: 'إعلان رئيسي', body: 'نص', mediaType: 'text', placement: 'home' }, adsMgr.token);
    check('ads_manager creates ad', r.status === 201, r.json);
    await call('POST', '/api/admin/ads', { title: 'إعلان مستقبلي', placement: 'home', startsAt: future }, admin);
    await call('POST', '/api/admin/ads', { title: 'إعلان منتهي', placement: 'home', endsAt: past }, admin);
    await call('POST', '/api/admin/ads', { title: 'إعلان نجاح', placement: 'transfer_success' }, admin);
    r = await call('POST', '/api/admin/ads', { title: 'إعلان دخول', placement: 'login' }, admin);
    check('ad placement login forbidden', r.status === 400, r.json);
    r = await call('GET', '/api/public/ads?placement=home');
    check('public ads: only active in-schedule home', r.json.items.length === 1 && r.json.items[0].title === 'إعلان رئيسي', r.json.items);
    r = await call('GET', '/api/public/ads?placement=transfer_success');
    check('public ads transfer_success', r.json.items.length === 1, r.json.items);

    // broadcast
    r = await call('POST', '/api/admin/broadcasts', { title: 'تنبيه عام', body: 'صيانة مجدولة', audience: 'approved' }, support.token);
    check('RBAC: support cannot broadcast', r.status === 403, r.json);
    r = await call('POST', '/api/admin/broadcasts', { title: 'تنبيه عام', body: 'صيانة مجدولة', audience: 'approved' }, admin);
    check('broadcast to approved', r.status === 201 && r.json.recipientCount >= 1, r.json);
    r = await call('GET', '/api/user/notifications', undefined, user.token);
    check('broadcast notification received', r.json.items.some((n) => n.type === 'broadcast' && n.title === 'تنبيه عام'), r.json.items.length);

    // reports
    r = await call('GET', '/api/admin/reports/transfers.csv', undefined, accountant.token);
    check('report CSV', r.status === 200 && r.text.includes(transfer.reference) &&
      (r.headers.get('content-type') || '').includes('text/csv'), r.status);
    r = await call('GET', '/api/admin/reports/transfers.xlsx', undefined, accountant.token);
    check('report XLSX (zip + sheet contains reference)', r.status === 200 &&
      r.buf.subarray(0, 2).toString() === 'PK' && r.buf.includes(Buffer.from(transfer.reference)), r.status);
    r = await call('GET', '/api/admin/reports/transfers.pdf', undefined, accountant.token);
    check('report PDF', r.status === 200 && r.buf.subarray(0, 4).toString() === '%PDF', r.status);
    r = await call('GET', '/api/admin/reports/summary?status=completed', undefined, accountant.token);
    check('report summary totals', r.json.totals.count === 1 && r.json.totals.amount === 3000, r.json);

    // activation codes center: reissue revokes old, list hides hash
    const reg2 = await call('POST', '/api/public/register',
      { fullName: 'عميل ثانٍ', mobile: '772222333', username: 'cust2', password: 'UserPass1' });
    await call('POST', `/api/public/register/${reg2.json.requestId}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_card', 'x-upload-token': reg2.json.uploadToken, 'Content-Type': 'image/png' } });
    const ap2 = await call('POST', `/api/admin/customers/${reg2.json.requestId}/approve`, {}, reviewer.token);
    check('reviewer approves customer', ap2.status === 200 && ap2.json.activationCode, ap2.json);
    r = await call('POST', '/api/admin/activation-codes', { userId: reg2.json.requestId }, admin);
    check('activation reissue', r.status === 201 && r.json.activationCode !== ap2.json.activationCode, r.json);
    const newCode = r.json.activationCode;
    r = await call('POST', '/api/public/activate', { identifier: 'cust2', activationCode: ap2.json.activationCode });
    check('old activation code revoked', r.status === 401, r.json);
    r = await call('GET', '/api/admin/activation-codes', undefined, admin);
    check('activation list has no hash/code', r.json.items.length >= 2 &&
      r.json.items.every((a) => !('codeHash' in a) && !('code_hash' in a) && !('activationCode' in a)), r.json.items[0]);
    r = await call('POST', '/api/public/activate', { identifier: 'cust2', activationCode: newCode });
    check('new activation code works', r.status === 200, r.json);

    // needs_data -> re-upload -> verifying; suspended blocks login + kills sessions
    const reg3 = await call('POST', '/api/public/register',
      { fullName: 'عميل ثالث', mobile: '773333444', username: 'cust3', password: 'UserPass1' });
    await call('POST', `/api/public/register/${reg3.json.requestId}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_card', 'x-upload-token': reg3.json.uploadToken, 'Content-Type': 'image/png' } });
    r = await call('POST', `/api/admin/customers/${reg3.json.requestId}/needs-data`, { reason: 'الصورة غير واضحة' }, admin);
    check('needs_data state', r.status === 200 && r.json.status === 'needs_data', r.json);
    r = await call('POST', '/api/public/login', { identifier: 'cust3', password: 'UserPass1' });
    check('login needs_data 403', r.status === 403 && r.json.accountStatus === 'needs_data' && r.json.statusReason === 'الصورة غير واضحة', r.json);
    reg3.json.uploadToken = r.json.uploadToken; // login 403 re-issues the upload token
    r = await call('POST', `/api/public/register/${reg3.json.requestId}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'passport', 'x-upload-token': reg3.json.uploadToken, 'Content-Type': 'image/png' } });
    check('re-upload after needs_data -> verifying', r.status === 200 && r.json.status === 'verifying', r.json);
    r = await call('POST', `/api/admin/customers/${reg3.json.requestId}/reject`, { reason: 'وثيقة غير صالحة' }, admin);
    check('rejected state', r.status === 200 && r.json.status === 'rejected', r.json);
    r = await call('POST', '/api/public/login', { identifier: 'cust3', password: 'UserPass1' });
    check('login rejected 403', r.status === 403 && r.json.accountStatus === 'rejected', r.json);

    r = await call('POST', `/api/admin/customers/${user.id}/suspend`, { reason: 'مراجعة أمنية' }, admin);
    check('suspend approved user', r.status === 200 && r.json.status === 'suspended', r.json);
    r = await call('GET', '/api/user/me', undefined, user.token);
    check('suspended: sessions revoked', r.status === 401, r.status);
    r = await call('POST', '/api/public/login', { identifier: 'cust1', password: 'UserPass1' });
    check('login suspended 403', r.status === 403 && r.json.accountStatus === 'suspended', r.json);
    r = await call('POST', `/api/admin/customers/${user.id}/reactivate`, {}, admin);
    check('reactivate', r.status === 200 && r.json.status === 'approved', r.json);
    r = await call('POST', '/api/public/login', { identifier: 'cust1', password: 'UserPass1' });
    check('login after reactivate (no new activation needed)', r.status === 200, r.json);
    const userToken2 = r.json.token;

    // maintenance + app version
    r = await call('PUT', '/api/admin/settings', {
      maintenance: { enabled: true, message: 'صيانة الليلة' },
      appVersion: { latestVersion: '1.1.0', minVersion: '1.0.0', forceUpdate: true, updateUrl: 'https://muse.ai/files/x/wesal.apk', message: 'حدّث التطبيق' },
    }, admin);
    check('settings update', r.status === 200 && r.json.maintenance.enabled === true && r.json.appVersion.forceUpdate === true, r.json);
    r = await call('GET', '/api/public/config');
    check('config exposes maintenance+version', r.json.maintenance.enabled === true && r.json.appVersion.latestVersion === '1.1.0', r.json);
    r = await call('POST', '/api/user/transfers', {
      fromBankId: 'alqutaibi', toBankId: 'alkuraimi', fromAccount: '111222333',
      toAccount: '444555666', beneficiaryName: 'مستفيد', amount: 1000, clientRequestId: 'maint-1',
    }, userToken2);
    check('maintenance blocks transfers 503', r.status === 503 && r.json.maintenance === true, r.json);
    await call('PUT', '/api/admin/settings', { maintenance: { enabled: false, message: '' } }, admin);
    r = await call('POST', '/api/user/transfers', {
      fromBankId: 'alqutaibi', toBankId: 'alkuraimi', fromAccount: '111222333',
      toAccount: '444555666', beneficiaryName: 'مستفيد', amount: 1000, clientRequestId: 'maint-1',
    }, userToken2);
    check('transfer works after maintenance off', r.status === 201, r.json);

    // lockout
    for (let i = 0; i < 5; i++) {
      await call('POST', '/api/public/login', { identifier: 'cust1', password: 'WrongPass9' });
    }
    r = await call('POST', '/api/public/login', { identifier: 'cust1', password: 'UserPass1' });
    check('lockout after 5 fails', r.status === 429 && r.json.retryAfterSeconds > 0, r.json);

    // audit hash chain: verify ok, append-only triggers, tamper detected
    r = await call('GET', '/api/admin/audit/verify', undefined, admin);
    check('audit chain verifies', r.status === 200 && r.json.ok === true && r.json.count > 20, r.json);
    r = await call('GET', '/api/admin/audit', undefined, admin);
    check('audit rows carry hash+prevHash', r.json.items.length > 0 && r.json.items[0].hash && r.json.items[0].prevHash, r.json.items[0]);
    let appendOnly = false;
    try { db.prepare("UPDATE audit_log SET action='tampered' WHERE id=1").run(); } catch { appendOnly = true; }
    check('audit append-only trigger blocks UPDATE', appendOnly);
    db.exec('DROP TRIGGER audit_no_update');
    db.prepare("UPDATE audit_log SET action='tampered' WHERE id=2").run();
    const verdict = verifyAuditChain();
    check('audit tamper detected by chain verify', verdict.ok === false && verdict.brokenAt === 2, verdict);

    const failed = finish('SECURITY');
    process.exitCode = failed ? 1 : 0;
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
