'use strict';
/* Regression: live DB restored from B2 snapshot carried the pre-DB-storage
 * documents schema (file_path TEXT NOT NULL, no data column). New uploads
 * INSERT file_path=NULL + data BLOB -> NOT NULL constraint failed -> 500
 * «حدث خطأ في الخادم» on every ID upload, while fresh DBs worked.
 * Boot must rebuild documents without NOT NULL, preserving legacy rows. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { makeHarness, PNG_1X1 } = require('./helper');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wesal-legacy-'));
  // Seed OLD-schema documents table + a legacy disk-file row.
  {
    const seed = new DatabaseSync(path.join(tmp, 'wesal.db'));
    seed.exec('PRAGMA foreign_keys=OFF');
    seed.exec(`CREATE TABLE documents(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL REFERENCES users(id),
      doc_type TEXT NOT NULL, file_path TEXT NOT NULL, mime TEXT, size INTEGER,
      created_at TEXT NOT NULL)`);
    seed.prepare(`INSERT INTO documents(user_id,doc_type,file_path,mime,size,created_at)
      VALUES(?,?,?,?,?,?)`)
      .run('legacy-user', 'id_front', '/nonexistent/old-front.jpg',
        'image/jpeg', 1234, new Date().toISOString());
    seed.close();
  }
  process.env.DATA_DIR = tmp;
  process.env.PORT = '0';
  delete process.env.JWT_SECRET;
  for (const k of Object.keys(process.env)) {
    if (/^(BACKUP_|S3_)/.test(k)) delete process.env[k];
  }
  const { server } = require('../src/server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { check, call, finish } = makeHarness(base);
  try {
    let r = await call('POST', '/api/public/register', {
      fullName: 'عميل تجريبي', mobile: '777999333', username: 'legacytest1',
      password: 'CustPass1',
    });
    const uid = r.json.requestId;
    const uploadToken = r.json.uploadToken;
    check('register ok on legacy DB', r.status === 201 && !!uid, r.json);

    r = await call('POST', `/api/public/register/${uid}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'Content-Type': 'image/png', 'x-doc-type': 'id_front', 'x-upload-token': uploadToken } });
    check('front upload 200 (was 500 NOT NULL file_path)',
      r.status === 200 && r.json.hasFront === true, r.json);
    r = await call('POST', `/api/public/register/${uid}/id-document`, PNG_1X1, null,
      { raw: true, headers: { 'Content-Type': 'image/png', 'x-doc-type': 'id_back', 'x-upload-token': uploadToken } });
    check('back upload 200 + complete -> verifying',
      r.status === 200 && r.json.hasDocument === true &&
      r.json.accountStatus === 'verifying', r.json);

    // Schema actually rebuilt + legacy row preserved.
    const db = new DatabaseSync(path.join(tmp, 'wesal.db'), { readOnly: true });
    const fp = db.prepare('PRAGMA table_info(documents)').all()
      .find((c) => c.name === 'file_path');
    check('file_path no longer NOT NULL', !!fp && fp.notnull === 0, fp);
    const legacy = db.prepare(
      "SELECT file_path FROM documents WHERE user_id='legacy-user'").get();
    check('legacy document row preserved',
      !!legacy && legacy.file_path === '/nonexistent/old-front.jpg', legacy);
    const mine = db.prepare(
      'SELECT COUNT(*) n FROM documents WHERE user_id=? AND data IS NOT NULL')
      .get(uid);
    check('both sides stored as DB blobs', mine.n === 2, mine);
    db.close();
  } finally {
    server.close();
  }
  process.exit(finish('id-upload-legacy-schema') ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
