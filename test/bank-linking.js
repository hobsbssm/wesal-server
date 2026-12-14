'use strict';
/* WESAL bank linking: adapter layer, demo link flow, PIN/OTP/password
 * rejection, masking, dedupe, admin actions, webhook HMAC, transfer from a
 * linked account + demo receipt fields, unlink token revoke. */
const crypto = require('node:crypto');
const { boot, makeHarness, PNG_1X1 } = require('./helper');
const bank = require('../src/bank-integration');

(async () => {
  const { server, base } = await boot();
  const { check, call, finish } = makeHarness(base);
  const { db } = require('../src/server');
  try {
    // ---------- adapter unit checks ----------
    check('registry has alkuraimi + alqutaibi',
      bank.listRegisteredBanks().sort().join(',') === 'alkuraimi,alqutaibi', bank.listRegisteredBanks());
    check('alqatibi alias normalizes to alqutaibi', bank.normalizeBankId('alqatibi') === 'alqutaibi');
    const demo = bank.getBankAdapter('alqatibi', { mode: 'demo' });
    check('demo adapter per-bank class', demo instanceof bank.AlQatibiAdapter && demo.bankId === 'alqutaibi');
    const auth = await demo.pinAuthorize({});
    check('pinAuthorize demo authorization (no PIN)', auth.authorized === true && auth.demo === true &&
      auth.authorizationId.startsWith('DEMO-AUTH-'), auth);
    let pinThrew = false;
    try { await demo.pinAuthorize({ pin: '1234' }); } catch (e) { pinThrew = e.code === 'SECRET_FIELD_REJECTED' && e.status === 400; }
    check('pinAuthorize rejects any pin field', pinThrew);
    const issued = await demo.issueToken();
    check('token issue: hash only stored, ~90d expiry',
      issued.tokenHash === bank.sha256Hex(issued.token) &&
      Math.abs(new Date(issued.expiresAt) - Date.now() - 90 * 864e5) < 60e3, issued.expiresAt);
    check('token expiry check', demo.tokenStatus(issued.expiresAt, issued.tokenHash).expired === false &&
      demo.tokenStatus(new Date(Date.now() - 1000).toISOString(), issued.tokenHash).expired === true);
    check('revoke token', (await demo.revokeToken()).revoked === true);
    const initiated = await demo.initiateTransfer({ amount: 500, currency: 'YER' });
    check('demo initiateTransfer DEMO reference + watermark',
      /^DEMO-[A-Z0-9]+$/.test(initiated.bankReference) && initiated.watermark === bank.DEMO_WATERMARK, initiated);
    check('track/verify reference', (await demo.trackTransfer(initiated.bankReference)).status === 'completed' &&
      (await demo.verifyReference(initiated.bankReference)).valid === true &&
      (await demo.verifyReference('REAL-123')).valid === false);
    const live = bank.getBankAdapter('alkuraimi', { mode: 'live' });
    let liveErr = null;
    try { await live.linkAccount({ accountNumber: '123456789', holderName: 'x y' }); } catch (e) { liveErr = e; }
    check('live stub throws bank integration not configured',
      liveErr && liveErr.message === 'bank integration not configured' && liveErr.code === 'BANK_NOT_CONFIGURED', liveErr && liveErr.message);
    check('error mapping retryable timeout', bank.mapBankError({ code: 'BANK_TIMEOUT' }).retryable === true &&
      bank.mapBankError({ code: 'INVALID_ACCOUNT' }).status === 400);
    let attempts = 0;
    const retried = await bank.withRetry(async () => {
      attempts++;
      if (attempts < 3) { const e = new Error('t'); e.code = 'BANK_TIMEOUT'; throw e; }
      return 'ok';
    }, { baseDelayMs: 1 });
    check('retry helper retries retryable errors', retried === 'ok' && attempts === 3, attempts);
    const { key } = bank.getDataKey({ WESAL_DATA_KEY: crypto.randomBytes(32).toString('base64') });
    const enc = bank.encryptText('123456789', key);
    check('AES-256-GCM roundtrip, ciphertext hides number',
      bank.decryptText(enc, key) === '123456789' && !enc.includes('123456789'), enc);
    const sig = bank.signWebhook('s3cret-s3cret-s3cret', '{"a":1}');
    check('webhook HMAC verify timing-safe path',
      bank.verifyWebhookSignature('s3cret-s3cret-s3cret', '{"a":1}', sig) === true &&
      bank.verifyWebhookSignature('s3cret-s3cret-s3cret', '{"a":2}', sig) === false &&
      bank.verifyWebhookSignature('s3cret-s3cret-s3cret', '{"a":1}', 'sha256=' + sig) === true);

    // ---------- setup: admin + two approved users ----------
    let r = await call('POST', '/api/admin/setup', { username: 'owner', password: 'OwnerPass1' });
    const admin = r.json.token;
    await call('POST', '/api/admin/change-password', { currentPassword: 'OwnerPass1', newPassword: 'OwnerPass2' }, admin);
    async function makeUser(username, mobile) {
      const reg = await call('POST', '/api/public/register',
        { fullName: 'عميل ' + username, mobile, username, password: 'UserPass1' });
      const id = reg.json.requestId;
      await call('POST', `/api/public/register/${id}/id-document`, PNG_1X1, null,
        { raw: true, headers: { 'x-doc-type': 'id_card', 'x-upload-token': reg.json.uploadToken, 'Content-Type': 'image/png' } });
      const ap = await call('POST', `/api/admin/customers/${id}/approve`, {}, admin);
      await call('POST', '/api/public/activate', { identifier: username, activationCode: ap.json.activationCode });
      const l = await call('POST', '/api/public/login', { identifier: username, password: 'UserPass1' });
      return { id, token: l.json.token, username };
    }
    const user = await makeUser('bankcust1', '772222333');
    const other = await makeUser('bankcust2', '773333444');

    r = await call('GET', '/api/bank-accounts');
    check('bank-accounts requires auth', r.status === 401, r.status);
    r = await call('GET', '/api/bank-accounts', undefined, user.token);
    check('GET bank-accounts: empty + banks demo/not_linked',
      r.status === 200 && r.json.accounts.length === 0 && r.json.banks.length === 2 &&
      r.json.banks.every((b) => b.linkStatus === 'not_linked' && b.integration.mode === 'demo'), r.json);

    // ---------- secret fields rejected ----------
    for (const [label, extra] of [['pin', { pin: '1234' }], ['otp', { otp: '999999' }],
      ['password', { password: 'x' }], ['nested bankPin', { auth: { bankPin: '1' } }]]) {
      r = await call('POST', '/api/bank-accounts',
        { bankId: 'alkuraimi', accountNumber: '123456789012', holderName: 'عميل بنك', ...extra }, user.token);
      check(`link with ${label} field -> 400 Arabic`, r.status === 400 && /الرقم السري/.test(r.json.error), r.json);
    }
    r = await call('GET', '/api/admin/bank-events?eventType=link_failed_attempt', undefined, admin);
    check('failed attempts monitored as security events',
      r.status === 200 && r.json.items.length >= 4 &&
      r.json.items.every((e) => !JSON.stringify(e).includes('1234')), r.json.items.length);

    // ---------- link flow (alqatibi alias) ----------
    r = await call('POST', '/api/bank-accounts',
      { bankId: 'alqatibi', accountNumber: '1234 5678 9012', customerNumber: 'CUST-998877', holderName: 'عميل بنك أول' },
      user.token);
    check('link created verifying (demo)', r.status === 201 && r.json.status === 'verifying' &&
      r.json.bankId === 'alqutaibi' && r.json.mode === 'demo' && r.json.demo === true, r.json);
    const acct = r.json.account;
    check('account masked, full number never returned',
      acct.accountMasked.endsWith('9012') && acct.accountMasked.includes('*') &&
      !JSON.stringify(r.json).includes('123456789012') &&
      acct.customerNumberMasked.endsWith('8877') && !JSON.stringify(r.json).includes('CUST998877'), acct);
    const stored = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(acct.id);
    check('stored encrypted + sha256 hash, no plaintext',
      stored.account_enc.startsWith('v1:') && !stored.account_enc.includes('123456789012') &&
      stored.account_hash === bank.accountHash('alqutaibi', '123456789012'), stored.account_masked);

    r = await call('POST', '/api/bank-accounts',
      { bankId: 'alqutaibi', accountNumber: '123456789012', holderName: 'عميل بنك أول' }, user.token);
    check('duplicate account per user+bank -> 409', r.status === 409, r.json);

    // transfer from a not-yet-linked account is refused
    r = await call('POST', '/api/user/transfers', {
      sourceAccountId: acct.id, toBankId: 'alkuraimi', toAccount: '987654321',
      beneficiaryName: 'سارة علي', amount: 5000,
    }, user.token);
    check('transfer with verifying source -> 400', r.status === 400 && r.json.bankAccountStatus === 'verifying', r.json);

    r = await call('POST', `/api/bank-accounts/${acct.id}/confirm-demo`, { pin: '1234' }, user.token);
    check('confirm-demo with pin -> 400', r.status === 400, r.json);
    r = await call('POST', `/api/bank-accounts/${acct.id}/confirm-demo`, {}, user.token);
    check('confirm-demo -> linked + 90d auth + demo authorization',
      r.status === 200 && r.json.status === 'linked' && r.json.demoAuthorization.demo === true &&
      Math.abs(new Date(r.json.authExpiresAt) - Date.now() - 90 * 864e5) < 120e3, r.json);
    r = await call('GET', '/api/user/notifications', undefined, user.token);
    const linkNotes = r.json.items.filter((n) => n.type === 'bank_link').map((n) => n.data && n.data.eventType);
    check('notifications: requested/verifying/linked',
      ['link_requested', 'verifying', 'linked'].every((e) => linkNotes.includes(e)), linkNotes);
    r = await call('GET', '/api/bank-accounts', undefined, user.token);
    check('GET shows linked + bank linkStatus linked',
      r.json.accounts[0].status === 'linked' &&
      r.json.banks.find((b) => b.id === 'alqutaibi').linkStatus === 'linked', r.json.banks);

    // ---------- transfer from linked account ----------
    r = await call('POST', '/api/user/transfers', {
      sourceAccountId: acct.id, toBankId: 'alkuraimi', toAccount: '987654321',
      beneficiaryName: 'سارة علي', amount: 10000, clientRequestId: 'bank-link-1',
    }, user.token);
    check('transfer with linked source (derived from bank/account)',
      r.status === 201 && r.json.sourceAccountId === acct.id && r.json.fromBankId === 'alqutaibi' &&
      r.json.fromAccountMasked.endsWith('9012') && r.json.bankMode === 'demo' && r.json.demo === true, r.json);
    const transfer = r.json;
    r = await call('GET', `/api/user/transfers/${transfer.id}/receipt`, undefined, user.token);
    check('receipt still 409 before completion', r.status === 409 && r.json.receiptAvailable === false, r.json);
    r = await call('POST', '/api/user/transfers', {
      sourceAccountId: acct.id, toBankId: 'alkuraimi', toAccount: '987654321',
      beneficiaryName: 'سارة علي', amount: 1000,
    }, other.token);
    check('transfer with another user source -> 400', r.status === 400, r.json);
    r = await call('POST', '/api/user/transfers', {
      sourceAccountId: 999999, toBankId: 'alkuraimi', toAccount: '987654321',
      beneficiaryName: 'سارة علي', amount: 1000,
    }, user.token);
    check('transfer with unknown source -> 400', r.status === 400, r.json);

    for (const next of ['under_review', 'approved', 'executing', 'completed']) {
      r = await call('POST', `/api/admin/transfers/${transfer.id}/status`, { status: next }, admin);
    }
    check('completed generates DEMO bank reference',
      r.status === 200 && r.json.status === 'completed' && /^DEMO-[A-Z0-9]+$/.test(r.json.bankReference), r.json);
    r = await call('GET', `/api/user/transfers/${transfer.id}/receipt`, undefined, user.token);
    const qr = JSON.parse(r.json.qrData);
    check('receipt demo fields: bankReference/demo/watermark',
      r.status === 200 && /^DEMO-/.test(r.json.bankReference) && r.json.demo === true &&
      r.json.watermark === 'DEMO — NOT A REAL BANK TRANSFER' &&
      qr.bankReference === r.json.bankReference && qr.demo === true, r.json);
    r = await call('GET', `/api/user/transfers/${transfer.id}/receipt.pdf`, undefined, user.token);
    check('receipt PDF carries DEMO watermark + bank reference',
      r.status === 200 && r.text.includes('NOT A REAL BANK TRANSFER') && r.text.includes('Bank Reference: DEMO-'), r.status);

    // ---------- admin: list, RBAC, actions ----------
    r = await call('GET', '/api/admin/bank-accounts?status=linked&q=9012', undefined, admin);
    check('admin list masked only + filter',
      r.status === 200 && r.json.items.length === 1 && r.json.items[0].accountMasked.endsWith('9012') &&
      !JSON.stringify(r.json).includes('123456789012') && r.json.counts.linked >= 1, r.json.items);
    const empCreate = await call('POST', '/api/admin/employees',
      { username: 'viewerbank', fullName: 'viewerbank', role: 'viewer', password: 'TempPass1' }, admin);
    const empLogin = await call('POST', '/api/admin/login', { username: 'viewerbank', password: 'TempPass1' });
    await call('POST', '/api/admin/change-password',
      { currentPassword: 'TempPass1', newPassword: 'TempPass2' }, empLogin.json.token);
    r = await call('GET', '/api/admin/bank-accounts', undefined, empLogin.json.token);
    check('RBAC: viewer lacks bank_accounts', r.status === 403 && r.json.permission === 'bank_accounts', r.json);

    r = await call('POST', `/api/admin/bank-accounts/${acct.id}/suspend`, { reason: 'مراجعة' }, admin);
    check('admin suspend', r.status === 200 && r.json.status === 'suspended', r.json);
    r = await call('POST', '/api/user/transfers', {
      sourceAccountId: acct.id, toBankId: 'alkuraimi', toAccount: '987654321',
      beneficiaryName: 'سارة علي', amount: 1000,
    }, user.token);
    check('transfer with suspended source -> 400', r.status === 400, r.json);
    r = await call('POST', `/api/admin/bank-accounts/${acct.id}/reactivate`, {}, admin);
    check('admin reactivate -> linked again', r.status === 200 && r.json.status === 'linked' && r.json.authExpiresAt, r.json);
    r = await call('POST', `/api/admin/bank-accounts/${acct.id}/reverify`, {}, admin);
    check('admin reverify -> needs_reverify', r.status === 200 && r.json.status === 'needs_reverify', r.json);
    r = await call('POST', `/api/bank-accounts/${acct.id}/reverify`, {}, user.token);
    check('customer reverify -> verifying', r.status === 200 && r.json.status === 'verifying', r.json);
    r = await call('POST', `/api/bank-accounts/${acct.id}/confirm-demo`, {}, user.token);
    check('re-confirm -> linked', r.status === 200 && r.json.status === 'linked', r.json);

    // second account: admin reject path
    r = await call('POST', '/api/bank-accounts',
      { bankId: 'alkuraimi', accountNumber: '555566667777', holderName: 'عميل بنك أول' }, user.token);
    const acct2 = r.json.account;
    r = await call('POST', `/api/admin/bank-accounts/${acct2.id}/reject`, { reason: 'بيانات غير مطابقة' }, admin);
    check('admin reject with reason', r.status === 200 && r.json.status === 'rejected' &&
      r.json.rejectReason === 'بيانات غير مطابقة', r.json);
    // third: admin approve path
    r = await call('POST', '/api/bank-accounts',
      { bankId: 'alkuraimi', accountNumber: '555566667777', holderName: 'عميل بنك أول' }, user.token);
    check('re-link after reject allowed', r.status === 201 && r.json.status === 'verifying', r.json);
    const acct3 = r.json.account;
    r = await call('POST', `/api/admin/bank-accounts/${acct3.id}/approve`, {}, admin);
    check('admin approve -> linked', r.status === 200 && r.json.status === 'linked', r.json);
    r = await call('GET', '/api/user/notifications', undefined, user.token);
    const events = r.json.items.filter((n) => n.type === 'bank_link').map((n) => n.data && n.data.eventType);
    check('notifications: suspended/reactivated/needs_reverify/rejected',
      ['suspended', 'reactivated', 'needs_reverify', 'rejected'].every((e) => events.includes(e)), events);

    // ---------- integration settings + webhook ----------
    r = await call('GET', '/api/admin/bank-integration', undefined, admin);
    check('integration settings GET (demo, secret unset)',
      r.status === 200 && r.json.items.length === 2 &&
      r.json.items.every((i) => i.mode === 'demo' && i.webhookSecretSet === false), r.json.items);
    const webhookSecret = 'webhook-secret-0123456789';
    r = await call('PUT', '/api/admin/bank-integration',
      { bankId: 'alkuraimi', webhookSecret, limits: { perTransactionMax: 20000 } }, admin);
    check('integration PUT: secret write-only/masked',
      r.status === 200 && r.json.webhookSecretSet === true &&
      !JSON.stringify(r.json).includes(webhookSecret), r.json);
    r = await call('GET', '/api/admin/bank-integration', undefined, admin);
    check('integration GET never returns secret',
      !JSON.stringify(r.json).includes(webhookSecret) &&
      r.json.items.find((i) => i.bankId === 'alkuraimi').webhookSecretMasked === '••••••••', r.json.items);

    const payload = JSON.stringify({ type: 'account.status', bankAccountId: acct3.id, status: 'needs_reverify' });
    r = await call('POST', '/api/webhooks/bank/alkuraimi', payload, null,
      { raw: true, headers: { 'Content-Type': 'application/json', 'x-wesal-signature': 'deadbeef' } });
    check('webhook bad signature -> 401', r.status === 401, r.json);
    const goodSig = crypto.createHmac('sha256', webhookSecret).update(payload).digest('hex');
    r = await call('POST', '/api/webhooks/bank/alkuraimi', payload, null,
      { raw: true, headers: { 'Content-Type': 'application/json', 'x-wesal-signature': goodSig } });
    check('webhook valid signature accepted', r.status === 200 && r.json.ok === true, r.json);
    r = await call('GET', '/api/admin/bank-accounts?status=needs_reverify', undefined, admin);
    check('webhook applied account status', r.json.items.some((i) => i.id === acct3.id), r.json.items);
    r = await call('GET', '/api/admin/bank-events?eventType=webhook_signature_invalid', undefined, admin);
    check('invalid webhook recorded as security event', r.json.items.length >= 1, r.json.items.length);

    // limits enforced through adapter validation
    r = await call('POST', `/api/bank-accounts/${acct3.id}/reverify`, {}, user.token);
    await call('POST', `/api/bank-accounts/${acct3.id}/confirm-demo`, {}, user.token);
    r = await call('POST', '/api/user/transfers', {
      sourceAccountId: acct3.id, toBankId: 'alqutaibi', toAccount: '111222333',
      beneficiaryName: 'سارة علي', amount: 30000,
    }, user.token);
    check('per-transaction limit enforced -> 400', r.status === 400, r.json);

    // ---------- unlink revokes token ----------
    const before = db.prepare('SELECT auth_token_hash FROM bank_accounts WHERE id=?').get(acct.id);
    check('token hash present while linked', !!before.auth_token_hash);
    r = await call('DELETE', `/api/bank-accounts/${acct.id}`, undefined, user.token);
    check('unlink -> unlinked + tokenRevoked', r.status === 200 && r.json.status === 'unlinked' &&
      r.json.tokenRevoked === true, r.json);
    const after = db.prepare('SELECT auth_token_hash, auth_expires_at, status FROM bank_accounts WHERE id=?').get(acct.id);
    check('unlink clears stored token hash/expiry',
      after.auth_token_hash === null && after.auth_expires_at === null && after.status === 'unlinked', after);
    r = await call('POST', '/api/user/transfers', {
      sourceAccountId: acct.id, toBankId: 'alkuraimi', toAccount: '987654321',
      beneficiaryName: 'سارة علي', amount: 1000,
    }, user.token);
    check('transfer with unlinked source -> 400', r.status === 400, r.json);
    r = await call('POST', '/api/bank-accounts',
      { bankId: 'alqutaibi', accountNumber: '123456789012', holderName: 'عميل بنك أول' }, user.token);
    check('re-link after unlink allowed', r.status === 201 && r.json.status === 'verifying', r.json);

    // ---------- live mode not configured ----------
    r = await call('PUT', '/api/admin/bank-integration', { bankId: 'alqutaibi', mode: 'live' }, admin);
    check('set live mode: connection not_configured',
      r.status === 200 && r.json.mode === 'live' && r.json.connectionStatus === 'not_configured', r.json);
    r = await call('POST', '/api/bank-accounts',
      { bankId: 'alqutaibi', accountNumber: '999988887777', holderName: 'عميل بنك أول' }, user.token);
    check('live link without credentials -> 503 + link_failed',
      r.status === 503 && r.json.code === 'BANK_NOT_CONFIGURED' && r.json.account.status === 'link_failed', r.json);
    await call('PUT', '/api/admin/bank-integration', { bankId: 'alqutaibi', mode: 'demo' }, admin);

    const failed = finish('BANK-LINKING');
    process.exitCode = failed ? 1 : 0;
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
