'use strict';
/* Regression: re-approving an already-activated account must say so
 * explicitly (activated/activationIssued) and must NOT return a code/link,
 * so the admin app never composes a WhatsApp message with an empty code. */
const { boot, makeHarness, PNG_1X1 } = require('./helper');

(async () => {
  const { server, base } = await boot();
  const { check, call, finish } = makeHarness(base);
  try {
    let r = await call('POST', '/api/admin/setup',
      { username: 'owner', fullName: 'المالك', password: 'OwnerPass1' });
    const admin = r.json.token;
    await call('POST', '/api/admin/change-password',
      { currentPassword: 'OwnerPass1', newPassword: 'OwnerPass2' }, admin);

    r = await call('POST', '/api/public/register',
      { fullName: 'عميل تجريبي', mobile: '777123456', username: 'cust1', password: 'CustPass1' });
    const id = r.json.requestId;
    const uploadToken = r.json.uploadToken;
    for (const side of ['id_front', 'id_back']) {
      r = await call('POST', `/api/public/register/${id}/id-document`, PNG_1X1, null,
        { raw: true, headers: { 'x-doc-type': side, 'x-upload-token': uploadToken, 'Content-Type': 'image/png' } });
    }
    check('id upload ok', r.status === 200, r.json);

    r = await call('POST', `/api/admin/customers/${id}/status`, { status: 'approved' }, admin);
    check('first approve issues code+link',
      r.status === 200 && /^\d{6}$/.test(r.json.activationCode) &&
      r.json.whatsappLink.includes(encodeURIComponent(r.json.activationCode)), r.json);
    check('first approve flags: activated=false, activationIssued=true',
      r.json.activated === false && r.json.activationIssued === true, r.json);
    const customerNumber = r.json.customerNumber;
    let code = r.json.activationCode;

    // Reissue by UUID id only (no mobile): the lookup must match users.id.
    r = await call('POST', '/api/admin/activation-codes/reissue',
      { customerId: id, userId: id }, admin);
    check('reissue by UUID id returns code+link',
      r.status === 201 && /^\d{6}$/.test(r.json.activationCode) &&
      r.json.whatsappLink.includes(encodeURIComponent(r.json.activationCode)), r.json);
    code = r.json.activationCode;

    r = await call('POST', '/api/public/activate', { identifier: 'cust1', activationCode: code });
    check('activate ok', r.status === 200, r.json);

    // Admin later asks for more data, then re-approves (the live sequence:
    // customerNumber already existed while status was needs_data).
    r = await call('POST', `/api/admin/customers/${id}/status`, { status: 'needs_data' }, admin);
    check('needs_data keeps customerNumber, no code',
      r.status === 200 && r.json.customerNumber === customerNumber && !r.json.activationCode, r.json);

    r = await call('POST', `/api/admin/customers/${id}/status`, { status: 'approved' }, admin);
    check('re-approve activated: 200 + same customerNumber',
      r.status === 200 && r.json.customerNumber === customerNumber, r.json);
    check('re-approve activated: NO code, NO whatsappLink',
      !r.json.activationCode && !r.json.whatsappLink, r.json);
    check('re-approve activated flags: activated=true, activationIssued=false',
      r.json.activated === true && r.json.activationIssued === false, r.json);

    r = await call('POST', '/api/admin/activation-codes/reissue',
      { customerId: id, userId: id }, admin);
    check('reissue on activated account -> 409 already activated',
      r.status === 409 && /مفعّل مسبقًا/.test(r.json.error || ''), r.json);

    r = await call('POST', '/api/public/login', { identifier: 'cust1', password: 'CustPass1' });
    check('login works without any new code', r.status === 200 && !!r.json.token, r.json);
  } finally {
    server.close();
  }
  process.exit(finish('activation-approve-response') ? 1 : 0);
})();
