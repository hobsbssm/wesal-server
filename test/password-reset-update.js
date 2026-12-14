'use strict';
/* WESAL password recovery + forced update E2E:
 * customer requests reset -> admin sees flag + notification immediately ->
 * admin issues code (WhatsApp link, ~10min) -> customer resets (Arabic
 * digits accepted) -> login with new password. Then: admin adds ONLY an
 * update link -> public config forces update with bumped version code ->
 * clearing the link unlocks. */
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

    // register + ID + approve + activate a throwaway customer
    r = await call('POST', '/api/public/register', {
      fullName: 'عميل تجريبي', mobile: '777999000', username: 'resettest1',
      password: 'UserPass1', confirmPassword: 'UserPass1',
    });
    const uid = r.json.requestId;
    const uploadToken = r.json.uploadToken;
    check('register ok', r.status === 201 && !!uid, r.json);
    await call('POST', `/api/public/register/${uid}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'Content-Type': 'image/png', 'X-Doc-Type': 'id_front', 'x-upload-token': uploadToken } });
    await call('POST', `/api/public/register/${uid}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'Content-Type': 'image/png', 'X-Doc-Type': 'id_back', 'x-upload-token': uploadToken } });
    r = await call('POST', `/api/admin/customers/${uid}/approve`, {}, admin);
    check('approve ok', r.status === 200 && /^\d{6}$/.test(r.json.activationCode || ''), r.json);
    r = await call('POST', '/api/public/activate',
      { identifier: 'resettest1', activationCode: r.json.activationCode });
    check('activate ok', r.status === 200, r.json);

    // customer requests password reset (Arabic-Indic mobile digits)
    r = await call('POST', '/api/public/forgot-password', { identifier: '٧٧٧٩٩٩٠٠٠' });
    check('forgot request ok (arabic digits)', r.status === 200 && r.json.ok === true, r.json);

    // admin sees it immediately: flag in customers list + notification
    r = await call('GET', '/api/admin/customers', undefined, admin);
    const cust = (r.json.customers || r.json.items || []).find((c) => c.id === uid);
    check('admin list: passwordResetRequested=true', !!cust && cust.passwordResetRequested === true, cust);
    r = await call('GET', '/api/admin/notifications', undefined, admin);
    check('admin notification: password_reset_request',
      (r.json.items || r.json.notifications || []).some((n) => n.type === 'password_reset_request'),
      (r.json.items || []).map((n) => n.type));

    // reset before admin issues code -> the exact reported error
    r = await call('POST', '/api/public/forgot-password/reset',
      { identifier: 'resettest1', code: '123456', newPassword: 'NewPass123' });
    check('reset before issue: no active code error',
      r.status === 400 && /لا يوجد كود تأكيد فعّال/.test(r.json.error || r.json.message || ''), r.json);

    // admin issues code -> WhatsApp link + ~10min expiry
    const before = Date.now();
    r = await call('POST', `/api/admin/customers/${uid}/password-reset-code`, {}, admin);
    check('admin issue code ok', r.status === 200 && /^\d{6}$/.test(r.json.code || ''), r.json);
    const code = r.json.code;
    const wa = new URL(r.json.whatsappLink);
    check('whatsapp link + exact message',
      wa.origin + wa.pathname === 'https://wa.me/967777999000' &&
      wa.searchParams.get('text') === `كود تأكيد استعادة كلمة مرور وصال: ${code}`, r.json.whatsappLink);
    const ttl = Date.parse(r.json.expiresAt) - before;
    check('code valid ~10 minutes', ttl > 9 * 60 * 1000 && ttl <= 10 * 60 * 1000 + 5000, ttl);

    // customer resets with Arabic-Indic digits code
    const arabicCode = code.replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]);
    r = await call('POST', '/api/public/forgot-password/reset',
      { identifier: '777999000', code: arabicCode, newPassword: 'NewPass123' });
    check('reset with code ok (arabic digits)', r.status === 200 && r.json.ok === true, r.json);

    // login with new password; flag cleared
    r = await call('POST', '/api/public/login', { identifier: 'resettest1', password: 'NewPass123' });
    check('login with new password ok', r.status === 200 && !!r.json.token, r.status);
    r = await call('GET', '/api/admin/customers', undefined, admin);
    const cust2 = (r.json.customers || r.json.items || []).find((c) => c.id === uid);
    check('flag cleared after reset', !!cust2 && cust2.passwordResetRequested === false, cust2);

    // ----- forced update: admin adds ONLY a link -----
    // Owner pastes the 1.0.10 link and does not know the internal code
    // (even a wrong typed code must not lock people already on 1.0.10):
    // server derives version 1.0.10 + code 11 from the filename itself.
    r = await call('PUT', '/api/admin/app-version',
      { updateUrl: 'https://muse.ai/files/x/wesal-1.0.10.apk', latestVersionCode: 99 }, admin);
    check('save 1.0.10 link ok', r.status === 200, r.json);
    r = await call('GET', '/api/public/config');
    check('link filename wins: version 1.0.10, code exactly 11, forced',
      r.json.appVersion.latestVersion === '1.0.10' &&
      r.json.appVersion.latestVersionCode === 11 &&
      r.json.appVersion.forceUpdate === true, r.json.appVersion);
    r = await call('PUT', '/api/admin/app-version',
      { updateUrl: 'https://muse.ai/files/x/wesal-1.0.11.apk' }, admin);
    check('save link-only ok', r.status === 200, r.json);
    r = await call('GET', '/api/public/config');
    const av = r.json.appVersion || {};
    check('public config: link + forced + code bumped >11',
      av.updateUrl === 'https://muse.ai/files/x/wesal-1.0.11.apk' &&
      av.forceUpdate === true && av.latestVersionCode > 11, av);
    const bumped = av.latestVersionCode;
    // re-saving same link does not bump again
    await call('PUT', '/api/admin/app-version',
      { updateUrl: 'https://muse.ai/files/x/wesal-1.0.11.apk', latestVersionCode: bumped }, admin);
    r = await call('GET', '/api/public/config');
    check('same link re-save: no extra bump', r.json.appVersion.latestVersionCode === bumped,
      r.json.appVersion);
    // a newer link bumps past the previous code (next release cycle)
    await call('PUT', '/api/admin/app-version',
      { updateUrl: 'https://muse.ai/files/x/wesal-1.0.12.apk', latestVersionCode: bumped }, admin);
    r = await call('GET', '/api/public/config');
    check('new link: code bumped again', r.json.appVersion.latestVersionCode === bumped + 1,
      r.json.appVersion);
    // invalid link rejected; clearing link unlocks
    r = await call('PUT', '/api/admin/app-version', { updateUrl: 'notaurl' }, admin);
    check('invalid link 400', r.status === 400, r.json);
    await call('PUT', '/api/admin/app-version', { updateUrl: '', forced: false }, admin);
    r = await call('GET', '/api/public/config');
    check('clearing link unlocks', r.json.appVersion.updateUrl === '' &&
      r.json.appVersion.forceUpdate === false, r.json.appVersion);

    // ----- regression: non-approved (needs_data) customer reset request
    // must still register + notify admin, never silently dropped -----
    r = await call('POST', '/api/public/register', {
      fullName: 'عميل غير مفعّل', mobile: '777999111', username: 'resettest2',
      password: 'CustPass123',
    });
    const uid2 = r.json.requestId;
    check('register needs_data customer ok', r.status === 201 && !!uid2, r.json);
    r = await call('GET', '/api/admin/notifications', undefined, admin);
    const resetNotifsBefore = (r.json.items || r.json.notifications || [])
      .filter((n) => n.type === 'password_reset_request').length;
    r = await call('POST', '/api/public/forgot-password', { identifier: 'resettest2' });
    check('needs_data forgot request ok', r.status === 200 && r.json.ok === true, r.json);
    r = await call('GET', '/api/admin/customers', undefined, admin);
    const cust3 = (r.json.customers || r.json.items || []).find((c) => c.id === uid2);
    check('needs_data: passwordResetRequested=true + timestamp',
      !!cust3 && cust3.passwordResetRequested === true && !!cust3.passwordResetRequestedAt, cust3);
    r = await call('GET', '/api/admin/notifications', undefined, admin);
    const resetNotifsAfter = (r.json.items || r.json.notifications || [])
      .filter((n) => n.type === 'password_reset_request').length;
    check('needs_data: admin notification created',
      resetNotifsAfter === resetNotifsBefore + 1,
      { before: resetNotifsBefore, after: resetNotifsAfter });
    // unknown identifier: same generic response, no new notification
    r = await call('POST', '/api/public/forgot-password', { identifier: 'nosuchuser99' });
    check('unknown identifier generic ok', r.status === 200 && r.json.ok === true, r.json);
    r = await call('GET', '/api/admin/notifications', undefined, admin);
    check('unknown identifier: no notification',
      (r.json.items || r.json.notifications || [])
        .filter((n) => n.type === 'password_reset_request').length === resetNotifsAfter);
    r = await call('DELETE', `/api/admin/customers/${uid2}`, undefined, admin);
    check('needs_data throwaway deleted', r.status === 200, r.json);

    // cleanup throwaway customer
    r = await call('DELETE', `/api/admin/customers/${uid}`, undefined, admin);
    check('throwaway customer deleted', r.status === 200, r.json);
  } finally {
    server.close();
  }
  process.exit(finish('password-reset-update') ? 1 : 0);
})();
