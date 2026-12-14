'use strict';
/* WESAL smoke: register -> verify -> approve -> activate -> login ->
 * transfer lifecycle submitted..completed -> receipt, sessions, support. */
const { boot, makeHarness, PNG_1X1 } = require('./helper');

(async () => {
  const { server, base } = await boot();
  const { check, call, finish } = makeHarness(base);
  try {
    let r = await call('GET', '/api/health');
    check('health wesal minimal', r.status === 200 && r.json.service === 'wesal-server' && !('setupRequired' in r.json) && !('backup' in r.json) && !('push' in r.json), r.json);
    r = await call('GET', '/api/public/config');
    check('config: exactly 2 seeded banks', r.json.banks.length === 2, r.json.banks);
    check('config: القطيبي الإسلامي + الكريمي only',
      r.json.banks.map((b) => b.nameAr).sort().join('|') === ['الكريمي', 'القطيبي الإسلامي'].sort().join('|'), r.json.banks);
    check('config: YER only', r.json.currency === 'YER' && JSON.stringify(r.json.currencies) === '["YER"]', r.json);
    check('config: whatsapp exact', r.json.whatsappUrl === 'https://wa.me/967776343410', r.json.whatsappUrl);
    check('config: no wallet/balance fields', !('wallet' in r.json) && !('balance' in r.json), r.json);

    r = await call('POST', '/api/admin/setup', { username: 'owner', fullName: 'المالك', password: 'OwnerPass1' });
    check('admin setup super_admin', r.status === 201 && r.json.employee.role === 'super_admin' && r.json.mustChangePassword === true, r.json);
    const admin = r.json.token;
    r = await call('POST', '/api/admin/setup', { username: 'owner2', password: 'OwnerPass1' });
    check('second setup blocked', r.status === 409, r.status);
    r = await call('GET', '/api/admin/dashboard', undefined, admin);
    check('forced password change blocks dashboard', r.status === 403 && r.json.code === 'PASSWORD_CHANGE_REQUIRED', r.json);
    r = await call('POST', '/api/admin/change-password', { currentPassword: 'OwnerPass1', newPassword: 'OwnerPass2' }, admin);
    check('admin change password', r.status === 200, r.json);
    r = await call('GET', '/api/admin/dashboard', undefined, admin);
    check('dashboard after change', r.status === 200 && r.json.accountsByStatus && r.json.charts.last7Days.length === 7, r.json);

    r = await call('POST', '/api/public/register', { fullName: 'أحمد محمد', mobile: '777123456', username: 'ahmed1', password: 'weak' });
    check('weak password rejected', r.status === 400, r.json);
    r = await call('POST', '/api/public/register', { fullName: 'أحمد محمد', mobile: '777123456', username: 'ahmed1', password: 'AhmedPass1', confirmPassword: 'Nope1234' });
    check('confirm mismatch rejected', r.status === 400, r.json);
    r = await call('POST', '/api/public/register', { fullName: 'أحمد محمد', mobile: '777123456', username: 'ahmed1', password: 'AhmedPass1', confirmPassword: 'AhmedPass1' });
    check('register pending', r.status === 201 && r.json.status === 'pending' && r.json.requestId, r.json);
    const requestId = r.json.requestId;
    let uploadToken = r.json.uploadToken;
    r = await call('POST', '/api/public/register', { fullName: 'شخص آخر', mobile: '777999888', username: 'AHMED1', password: 'AhmedPass1' });
    check('duplicate username (case-insensitive) 409', r.status === 409, r.json);
    r = await call('POST', '/api/public/register', { fullName: 'شخص آخر', mobile: '+967777123456', username: 'other1', password: 'AhmedPass1' });
    check('duplicate mobile 409', r.status === 409, r.json);
    r = await call('POST', '/api/public/login', { identifier: 'ahmed1', password: 'AhmedPass1' });
    check('login pending -> 403 + accountStatus', r.status === 403 && r.json.accountStatus === 'pending' && r.json.whatsappUrl === 'https://wa.me/967776343410', r.json);
    uploadToken = r.json.uploadToken; // login 403 re-issues the upload token

    r = await call('POST', `/api/public/register/${requestId}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_card', 'x-upload-token': uploadToken, 'Content-Type': 'image/png' } });
    check('id upload -> verifying', r.status === 200 && r.json.status === 'verifying', r.json);
    r = await call('GET', `/api/public/register/${requestId}/status`);
    check('status verifying + hasDocument', r.json.status === 'verifying' && r.json.hasDocument === true, r.json);
    r = await call('POST', '/api/public/login', { identifier: '777123456', password: 'AhmedPass1' });
    check('login verifying -> 403', r.status === 403 && r.json.accountStatus === 'verifying', r.json);

    r = await call('GET', '/api/admin/customers?search=ahmed1', undefined, admin);
    check('customers search', r.status === 200 && r.json.items.length === 1 && r.json.items[0].hasDocument, r.json);
    r = await call('GET', `/api/admin/customers/${requestId}/document`, undefined, admin);
    check('admin document bytes', r.status === 200 && r.buf.equals(PNG_1X1), r.status);
    r = await call('POST', `/api/admin/customers/${requestId}/approve`, {}, admin);
    check('approve returns code+customerNumber+wa link',
      r.status === 200 && /^\d{6}$/.test(r.json.activationCode) && r.json.customerNumber.startsWith('WSL-') &&
      r.json.whatsappLink.startsWith('https://wa.me/967777123456'), r.json);
    const activationCode = r.json.activationCode;
    r = await call('POST', '/api/public/login', { identifier: 'ahmed1', password: 'AhmedPass1' });
    check('approved not activated -> needsActivation', r.status === 403 && r.json.needsActivation === true, r.json);
    r = await call('POST', '/api/public/activate', { identifier: 'ahmed1', activationCode: '000000' });
    check('wrong activation code 401', r.status === 401, r.json);
    r = await call('POST', '/api/public/activate', { identifier: 'ahmed1', activationCode });
    check('activate ok', r.status === 200, r.json);
    r = await call('POST', '/api/public/activate', { identifier: 'ahmed1', activationCode });
    check('activation single-use 409', r.status === 409, r.json);

    r = await call('POST', '/api/public/login', { identifier: 'ahmed1', password: 'AhmedPass1', deviceName: 'Redmi', platform: 'android' });
    check('login by username', r.status === 200 && r.json.token && r.json.user.status === 'approved', r.json);
    const user = r.json.token;
    const r2 = await call('POST', '/api/public/login', { identifier: '+967777123456', password: 'AhmedPass1', deviceName: 'Tablet' });
    check('login by mobile', r2.status === 200 && r2.json.token !== user, r2.json);
    r = await call('GET', '/api/user/sessions', undefined, user);
    check('sessions/devices listed', r.status === 200 && r.json.items.length === 2 && r.json.items.some((s) => s.current), r.json);
    r = await call('GET', '/api/user/me', undefined, user);
    check('me', r.status === 200 && r.json.user.username === 'ahmed1' && r.json.user.lastLoginAt, r.json);

    r = await call('POST', '/api/public/fee-quote', { fromBankId: 'alqutaibi', toBankId: 'alkuraimi', amount: 10000 });
    check('fee quote default', r.status === 200 && r.json.fee === 200 && r.json.total === 10200 && r.json.currency === 'YER', r.json);

    const payload = {
      fromBankId: 'alqutaibi', toBankId: 'alkuraimi', fromAccount: '123456789',
      toAccount: '987654321', beneficiaryName: 'سارة علي', amount: 10000, clientRequestId: 'req-abc-1',
    };
    r = await call('POST', '/api/user/transfers', payload, user);
    check('transfer submitted + fee snapshot', r.status === 201 && r.json.status === 'submitted' &&
      r.json.fee === 200 && r.json.total === 10200 && r.json.feeSnapshot && r.json.reference.startsWith('WSL-'), r.json);
    const transfer = r.json;
    const replay = await call('POST', '/api/user/transfers', payload, user);
    check('idempotent replay same reference', replay.status === 200 && replay.json.id === transfer.id &&
      replay.json.reference === transfer.reference && replay.json.idempotentReplay === true, replay.json);
    const conflict = await call('POST', '/api/user/transfers', { ...payload, amount: 5000 }, user);
    check('idempotency key + different payload 409', conflict.status === 409, conflict.json);
    r = await call('POST', '/api/user/transfers', { ...payload, clientRequestId: 'req-sar', currency: 'SAR' }, user);
    check('non-YER rejected', r.status === 400, r.json);
    r = await call('POST', '/api/user/transfers', { ...payload, clientRequestId: 'req-same', toBankId: 'alqutaibi' }, user);
    check('same bank rejected', r.status === 400, r.json);

    r = await call('GET', `/api/user/transfers/${transfer.id}/receipt`, undefined, user);
    check('receipt JSON 409 before completed', r.status === 409 && r.json.receiptAvailable === false, r.json);
    r = await call('GET', `/api/user/transfers/${transfer.id}/receipt.pdf`, undefined, user);
    check('receipt PDF 409 before completed', r.status === 409, r.status);

    r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: 'completed' }, admin);
    check('submitted->completed jump 409', r.status === 409 && Array.isArray(r.json.allowed), r.json);
    for (const next of ['under_review', 'approved', 'executing']) {
      r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: next }, admin);
      check(`lifecycle -> ${next}`, r.status === 200 && r.json.status === next, r.json);
      const gate = await call('GET', `/api/user/transfers/${transfer.id}/receipt.pdf`, undefined, user);
      check(`receipt still 409 at ${next}`, gate.status === 409, gate.status);
    }
    r = await call('POST', `/api/admin/transfers/${transfer.id}/assign`, { employeeId: 1 }, admin);
    check('assign employee', r.status === 200 && r.json.assignedTo === 1, r.json);
    r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: 'completed' }, admin);
    check('lifecycle -> completed', r.status === 200 && r.json.status === 'completed' && r.json.completedAt && r.json.receiptAvailable, r.json);
    check('status history rows', r.json.history.length === 5 &&
      r.json.history.map((h) => h.toStatus).join(',') === 'submitted,under_review,approved,executing,completed', r.json.history);
    r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: 'failed' }, admin);
    check('completed is terminal', r.status === 409, r.json);

    r = await call('GET', '/api/user/notifications', undefined, user);
    const stages = r.json.items.filter((n) => n.type === 'transfer_status').map((n) => n.data && n.data.status);
    check('notification each stage', ['submitted', 'under_review', 'approved', 'executing', 'completed']
      .every((s) => stages.includes(s)), stages);

    r = await call('GET', `/api/user/transfers/${transfer.id}/receipt`, undefined, user);
    const qr = JSON.parse(r.json.qrData);
    check('receipt QR data after completed', r.status === 200 && qr.type === 'wesal_receipt' &&
      qr.reference === transfer.reference && qr.total === 10200 && qr.verificationCode === r.json.verificationCode, r.json);
    r = await call('GET', `/api/user/transfers/${transfer.id}/receipt.pdf`, undefined, user);
    check('receipt PDF after completed', r.status === 200 && r.buf.subarray(0, 4).toString() === '%PDF' &&
      (r.headers.get('content-type') || '').includes('application/pdf'), r.status);

    r = await call('GET', `/api/user/transfers?status=completed&q=${transfer.reference}`, undefined, user);
    check('history filter status+search', r.json.items.length === 1, r.json);
    r = await call('GET', '/api/user/transfers?status=submitted', undefined, user);
    check('history filter empty', r.json.items.length === 0, r.json);

    r = await call('POST', '/api/user/transfers', { ...payload, clientRequestId: 'req-cancel', amount: 2000 }, user);
    const cancelId = r.json.id;
    r = await call('POST', `/api/user/transfers/${cancelId}/cancel`, {}, user);
    check('user cancel submitted', r.status === 200 && r.json.status === 'cancelled', r.json);

    r = await call('POST', '/api/user/device-tokens', { token: 'fcm-token-1234567890', platform: 'android' }, user);
    check('device token registration (FCM-ready, not configured)', r.status === 200 && r.json.pushConfigured === false, r.json);
    r = await call('POST', '/api/user/support/tickets', { subject: 'استفسار عن تحويل', body: 'متى يكتمل تحويلي؟' }, user);
    check('support ticket create', r.status === 201 && r.json.status === 'open' && r.json.messages.length === 1, r.json);
    const ticketId = r.json.id;
    r = await call('POST', `/api/admin/support/tickets/${ticketId}/messages`, { body: 'اكتمل تحويلك، الإيصال متاح.' }, admin);
    check('admin support reply', r.status === 201 && r.json.status === 'answered', r.json);
    r = await call('GET', `/api/user/support/tickets/${ticketId}`, undefined, user);
    check('user sees reply', r.json.messages.length === 2 && r.json.messages[1].senderType === 'employee', r.json);
    r = await call('GET', '/api/admin/support/tickets', undefined, admin);
    check('admin ticket list card data', r.json.items.length === 1 &&
      r.json.items[0].lastMessage.body === 'اكتمل تحويلك، الإيصال متاح.' &&
      r.json.items[0].lastMessage.senderType === 'employee' &&
      !!r.json.items[0].user.fullName, r.json);
    r = await call('GET', '/api/user/support/tickets', undefined, user);
    check('user ticket list lastMessage', r.json.items.length === 1 &&
      r.json.items[0].lastMessage.senderType === 'employee', r.json);
    r = await call('GET', '/api/public/faq');
    check('public FAQ seeded', r.json.items.length >= 3, r.json);

    r = await call('GET', '/api/admin/dashboard', undefined, admin);
    check('dashboard stats', r.json.transfersByStatus.completed === 1 && r.json.completedAmount === 10000 &&
      r.json.completedFees === 200 && r.json.accountsByStatus.approved === 1, r.json);

    r = await call('POST', '/api/user/change-password', { currentPassword: 'AhmedPass1', newPassword: 'AhmedPass2' }, user);
    check('user change password', r.status === 200 && r.json.revokedOtherSessions >= 1, r.json);
    r = await call('GET', '/api/user/me', undefined, r2.json.token);
    check('other session revoked after password change', r.status === 401, r.status);
    r = await call('POST', '/api/public/login', { identifier: 'ahmed1', password: 'AhmedPass1' });
    check('old password fails', r.status === 401, r.json);
    r = await call('POST', '/api/user/logout-all', {}, user);
    check('logout-all', r.status === 200, r.json);
    r = await call('GET', '/api/user/me', undefined, user);
    check('token dead after logout-all', r.status === 401, r.status);
    r = await call('POST', '/api/public/login', { identifier: 'ahmed1', password: 'AhmedPass2' });
    check('login with new password', r.status === 200, r.json);

    const failed = finish('SMOKE');
    process.exitCode = failed ? 1 : 0;
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
