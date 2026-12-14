'use strict';
/* WESAL phone verification (before account approval):
 * admin issues 6-digit code + WhatsApp link -> status pending -> wrong-code
 * attempts / lock -> correct verify -> already-verified 409, expiry 410,
 * phone code never confused with account activation code, resend notifies
 * admin without returning a code (rate-limited 3/hour). */
const { boot, makeHarness, PNG_1X1 } = require('./helper');

const wrongCode = (...avoid) => ['000000', '111111', '222222', '333333']
  .find((c) => !avoid.includes(c));

(async () => {
  const { server, base } = await boot();
  const { check, call, finish } = makeHarness(base);
  const { db } = require('../src/server'); // same process: expiry manipulation
  try {
    let r = await call('POST', '/api/admin/setup', { username: 'owner', fullName: 'المالك', password: 'OwnerPass1' });
    const admin = r.json.token;
    await call('POST', '/api/admin/change-password', { currentPassword: 'OwnerPass1', newPassword: 'OwnerPass2' }, admin);

    const uploadTokens = {};
    const register = async (name, mobile, username) => {
      const res = await call('POST', '/api/public/register',
        { fullName: name, mobile, username, password: 'UserPass1', confirmPassword: 'UserPass1' });
      if (res.status !== 201) throw new Error('register failed: ' + JSON.stringify(res.json));
      uploadTokens[res.json.requestId] = res.json.uploadToken;
      return res.json.requestId;
    };
    const issue = (id, token) => call('POST', `/api/admin/customers/${id}/phone-verification`, {}, token === undefined ? admin : token);
    const status = (id) => call('GET', `/api/public/register/${id}/status`);
    const verify = (id, code) => call('POST', `/api/public/register/${id}/phone-verification/verify`, { code });

    // ----- user 1: pending -> issue -> pending flag -> verify -----
    const u1 = await register('سارة علي', '777111222', 'sara1');
    r = await status(u1);
    check('status before issue: not verified, not pending, no expiry',
      r.json.phoneVerified === false && r.json.phoneVerificationPending === false &&
      r.json.phoneVerificationExpiresAt === null, r.json);

    r = await issue(u1, null);
    check('admin issue without auth 401', r.status === 401, r.status);
    r = await issue('no-such-customer');
    check('admin issue unknown customer 404', r.status === 404, r.status);

    const before = Date.now();
    r = await issue(u1);
    check('admin issue (pending) returns 6-digit code',
      r.status === 200 && r.json.ok === true && /^\d{6}$/.test(r.json.code) &&
      r.json.phoneVerified === false, r.json);
    const code1 = r.json.code;
    const wa = new URL(r.json.whatsappLink);
    check('whatsappLink: wa.me/<mobile digits> + exact message',
      wa.origin + wa.pathname === 'https://wa.me/967777111222' &&
      wa.searchParams.get('text') === `كود تفعيل تطبيق وصال: ${code1}`, r.json.whatsappLink);
    const ttlMs = Date.parse(r.json.expiresAt) - before;
    check('code expiry ~10 minutes', ttlMs > 9 * 60 * 1000 && ttlMs <= 10 * 60 * 1000 + 5000, ttlMs);
    const expiresAt1 = r.json.expiresAt;

    r = await status(u1);
    check('status after issue: pending flag + expiry',
      r.json.phoneVerified === false && r.json.phoneVerificationPending === true &&
      r.json.phoneVerificationExpiresAt === expiresAt1, r.json);
    r = await call('GET', '/api/admin/customers?search=sara1', undefined, admin);
    check('customerItem: phoneVerified/pending exposed',
      r.json.items.length === 1 && r.json.items[0].phoneVerified === false &&
      r.json.items[0].phoneVerificationPending === true, r.json.items);

    // resend: notifies admin, returns no code
    r = await call('POST', `/api/public/register/${u1}/phone-verification/resend`, {});
    check('resend ok, no code returned',
      r.status === 200 && r.json.ok === true && !('code' in r.json) && !!r.json.message, r.json);
    r = await call('GET', '/api/admin/notifications', undefined, admin);
    check('resend notifies admin «طلب إعادة إرسال كود التحقق»',
      r.json.items.some((n) => n.type === 'phone_verification_resend' &&
        (n.title + n.body).includes('طلب إعادة إرسال كود التحقق')), r.json.items.map((n) => n.title));

    // wrong code counts an attempt, correct code still works
    r = await verify(u1, wrongCode(code1));
    check('wrong code 401 + attemptsRemaining 4',
      r.status === 401 && r.json.attemptsRemaining === 4, r.json);
    r = await verify(u1, '12');
    check('malformed code 400', r.status === 400, r.json);
    r = await verify(u1, code1);
    check('correct verify: ok + exact message',
      r.status === 200 && r.json.ok === true && r.json.phoneVerified === true &&
      r.json.message === 'تم التحقق من رقمك، انتظر تفعيل حسابك', r.json);
    r = await status(u1);
    check('status after verify: verified, not pending',
      r.json.phoneVerified === true && r.json.phoneVerificationPending === false &&
      r.json.phoneVerificationExpiresAt === null, r.json);
    r = await call('GET', '/api/admin/notifications', undefined, admin);
    check('verify notifies admin', r.json.items.some((n) => n.type === 'phone_verified'),
      r.json.items.map((n) => n.type));
    r = await verify(u1, code1);
    check('code single-use: re-verify 409', r.status === 409 && r.json.phoneVerified === true, r.json);
    r = await issue(u1);
    check('re-issue for already-verified 409', r.status === 409 && r.json.phoneVerified === true, r.json);
    r = await call('POST', `/api/public/register/${u1}/phone-verification/resend`, {});
    check('resend for already-verified 409', r.status === 409, r.json);

    // ----- user 2: verifying -> 5 wrong attempts lock the code -----
    const u2 = await register('خالد عمر', '777333444', 'khaled1');
    r = await call('POST', `/api/public/register/${u2}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_card', 'x-upload-token': uploadTokens[u2], 'Content-Type': 'image/png' } });
    check('user2 id upload -> verifying', r.status === 200 && r.json.status === 'verifying', r.json);
    r = await issue(u2);
    check('admin issue (verifying) ok', r.status === 200 && /^\d{6}$/.test(r.json.code), r.json);
    const code2 = r.json.code;
    let lastWrong = null;
    for (let i = 0; i < 5; i++) lastWrong = await verify(u2, wrongCode(code2));
    check('5th wrong attempt 401 + attemptsRemaining 0',
      lastWrong.status === 401 && lastWrong.json.attemptsRemaining === 0, lastWrong.json);
    r = await verify(u2, code2);
    check('locked after 5 attempts: correct code 429', r.status === 429, r.json);
    r = await status(u2);
    check('locked user still unverified', r.json.phoneVerified === false, r.json);
    // a fresh code revokes the locked one and works
    r = await issue(u2);
    const code2b = r.json.code;
    check('re-issue after lock ok', r.status === 200 && /^\d{6}$/.test(code2b), r.json);
    if (code2b !== code2) {
      r = await verify(u2, code2);
      check('prior phone code revoked by new code', r.status === 401, r.json);
    }
    r = await verify(u2, code2b);
    check('new code verifies after lock', r.status === 200 && r.json.phoneVerified === true, r.json);

    // ----- user 3: phone code vs activation code never confused -----
    const u3 = await register('منى حسن', '777555666', 'mona1');
    await call('POST', `/api/public/register/${u3}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'x-doc-type': 'id_card', 'x-upload-token': uploadTokens[u3], 'Content-Type': 'image/png' } });
    r = await issue(u3);
    const phoneCodeOld = r.json.code;
    r = await call('POST', `/api/admin/customers/${u3}/approve`, {}, admin);
    check('approve issues activation code', r.status === 200 && /^\d{6}$/.test(r.json.activationCode), r.json);
    const activationCode = r.json.activationCode;
    // issuing a new phone code (approved) must not revoke the activation code,
    // and must revoke only the prior phone code
    let phoneCode = null;
    for (let i = 0; i < 10 && (!phoneCode || phoneCode === activationCode || phoneCode === phoneCodeOld); i++) {
      r = await issue(u3);
      phoneCode = r.json.code;
    }
    check('admin issue (approved) ok, distinct from activation code',
      r.status === 200 && phoneCode !== activationCode && phoneCode !== phoneCodeOld, r.json);
    r = await verify(u3, phoneCodeOld);
    check('old phone code revoked (activation issue did not revive it)', r.status === 401, r.json);
    r = await verify(u3, activationCode);
    check('activation code rejected at phone verify', r.status === 401, r.json);
    r = await call('POST', '/api/public/activate', { identifier: 'mona1', activationCode: phoneCode });
    check('phone code rejected at account activation', r.status === 401, r.json);
    r = await call('POST', '/api/public/activate', { identifier: 'mona1', activationCode });
    check('activation code still works after phone re-issue', r.status === 200, r.json);
    r = await verify(u3, phoneCode);
    check('phone code still works after account activation',
      r.status === 200 && r.json.phoneVerified === true, r.json);
    r = await call('GET', '/api/admin/customers?search=mona1', undefined, admin);
    check('customerItem after verify: phoneVerified true, pending false',
      r.json.items[0].phoneVerified === true && r.json.items[0].phoneVerificationPending === false,
      r.json.items);

    // ----- user 4: needs_data issue, expiry 410, resend rate limit -----
    const u4 = await register('عمر سالم', '777777888', 'omar1');
    r = await call('POST', `/api/admin/customers/${u4}/needs-data`, { reason: 'صورة أوضح' }, admin);
    check('user4 -> needs_data', r.status === 200 && r.json.status === 'needs_data', r.json);
    r = await issue(u4);
    check('admin issue (needs_data) ok', r.status === 200 && /^\d{6}$/.test(r.json.code), r.json);
    const code4 = r.json.code;
    db.prepare(`UPDATE activation_codes SET expires_at=?
                WHERE user_id=? AND purpose='phone_verification' AND used_at IS NULL`)
      .run(Date.now() - 1000, u4);
    r = await status(u4);
    check('status after expiry: not pending, no expiry',
      r.json.phoneVerified === false && r.json.phoneVerificationPending === false &&
      r.json.phoneVerificationExpiresAt === null, r.json);
    r = await verify(u4, code4);
    check('expired code verify 410', r.status === 410, r.json);

    let resendsOk = 0;
    for (let i = 0; i < 3; i++) {
      r = await call('POST', `/api/public/register/${u4}/phone-verification/resend`, {});
      if (r.status === 200 && !('code' in r.json)) resendsOk++;
    }
    check('resend 3/hour allowed', resendsOk === 3, resendsOk);
    r = await call('POST', `/api/public/register/${u4}/phone-verification/resend`, {});
    check('resend 4th within hour 429', r.status === 429, r.json);

    // unknown request ids
    r = await verify('no-such-request', '123456');
    check('verify unknown request 404', r.status === 404, r.status);
    r = await call('POST', '/api/public/register/no-such-request/phone-verification/resend', {});
    check('resend unknown request 404', r.status === 404, r.status);

    const failed = finish('PHONE-VERIFICATION');
    process.exitCode = failed ? 1 : 0;
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
