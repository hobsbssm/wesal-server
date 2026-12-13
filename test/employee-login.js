'use strict';
const { boot, makeHarness } = require('./helper');
(async () => {
  const { server, base } = await boot();
  const h = makeHarness(base);
  let r = await h.call('POST', '/api/admin/setup', { username: 'owner', fullName: 'Owner', password: 'OwnerPass1' });
  const ownerTok = r.json && r.json.token;
  // owner must change password first (forced-change gate)
  r = await h.call('POST', '/api/admin/change-password', { currentPassword: 'OwnerPass1', newPassword: 'OwnerPass2' }, ownerTok);
  h.check('owner forced change', r.status === 200, r.json);
  r = await h.call('POST', '/api/admin/login', { username: 'owner', password: 'OwnerPass2' });
  const tok = r.json && r.json.token;
  h.check('owner relogin', r.status === 200 && !!tok, r.json);
  // create throwaway manager exactly like admin app form body
  r = await h.call('POST', '/api/admin/employees', {
    fullName: 'Throwaway Manager', username: 'throwaway_mgr', mobile: '777000000',
    password: ' TempPass123 ', role: 'admin', active: true,
  }, tok);
  h.check('employee created', r.status === 201 && r.json.username === 'throwaway_mgr' && r.json.active === true, r.json);
  const empId = r.json && r.json.id;
  r = await h.call('POST', '/api/admin/login', { username: 'throwaway_mgr', password: 'TempPass١٢٣ ' });
  h.check('employee temp login', r.status === 200 && r.json.mustChangePassword === true, r.json);
  const empTok = r.json && r.json.token;
  r = await h.call('POST', '/api/admin/change-password', { currentPassword: 'TempPass123', newPassword: 'NewPass456' }, empTok);
  h.check('employee forced change', r.status === 200, r.json);
  r = await h.call('POST', '/api/admin/login', { username: 'Throwaway_Mgr', password: 'NewPass456' });
  h.check('employee relogin case-insensitive', r.status === 200, r.json);
  r = await h.call('DELETE', `/api/admin/employees/${empId}`, undefined, tok);
  h.check('throwaway deactivated', r.status === 200, r.json);
  server.close();
  process.exit(h.finish('employee-login') ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
