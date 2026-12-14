'use strict';
/*
 * WESAL / وصال — backend server (prototype/demo for bank presentation).
 * «من بنك إلى بنك.. بكل سهولة»
 * Zero npm dependencies: Node >= 22 built-ins only
 * (node:http, node:sqlite, node:crypto, node:fs, node:path).
 * Implements ~/workspace/yemen-pay/docs/API.md (WESAL contract) and
 * ~/workspace/yemen-pay/docs/WESAL-SPEC.md.
 * DEMO ONLY: no real money movement, no claimed bank integration.
 * Currency: YER only. No wallet/balance/deposit/withdraw anywhere.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const bank = require('./bank-integration');
const persistence = require('./persistence');
const { createFcm } = require('./fcm');
const fcm = createFcm();
let sharp = null;
try { sharp = require('../vendor/node_modules/sharp'); } catch { try { sharp = require('sharp'); } catch { /* fallback */ } }
// Ad banner standard: 1600x800 (2:1) WebP — a 2MB PNG becomes ~100KB,
// so the banner appears instantly even on weak connections.
async function optimizeAdImage(buf) {
  if (!sharp) return null;
  try {
    const out = await sharp(buf).rotate()
      .resize(1600, 800, { fit: 'cover', position: 'centre' })
      .webp({ quality: 78 }).toBuffer();
    return out.length < buf.length ? out : null;
  } catch { return null; }
}

const VERSION = '1.0.3';
const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DOC_DIR = path.join(DATA_DIR, 'documents');
fs.mkdirSync(DOC_DIR, { recursive: true });

const WHATSAPP_URL = 'https://wa.me/967776343410'; // official, per spec — exact
const CURRENCY = 'YER';
const ACCOUNT_STATUSES = ['pending', 'verifying', 'approved', 'rejected', 'suspended', 'needs_data'];

function amountWords(v){const n=Math.round(v);if(!n)return 'صفر';
const ones=['','واحد','اثنان','ثلاثة','أربعة','خمسة','ستة','سبعة','ثمانية','تسعة','عشرة','أحد عشر','اثنا عشر','ثلاثة عشر','أربعة عشر','خمسة عشر','ستة عشر','سبعة عشر','ثمانية عشر','تسعة عشر'];
const tens=['','','عشرون','ثلاثون','أربعون','خمسون','ستون','سبعون','ثمانون','تسعون'];
const hund=['','مائة','مائتان','ثلاثمائة','أربعمائة','خمسمائة','ستمائة','سبعمائة','ثمانمائة','تسعمائة'];
const u=x=>{const p=[];const h=Math.floor(x/100),r=x%100;if(h)p.push(hund[h]);
if(r>=1&&r<=19)p.push(ones[r]);else if(r>=20){const t=tens[Math.floor(r/10)],o=ones[r%10];p.push(o?o+' و'+t:t);}return p.join(' و');};
const sc=(x,one,two,few,many)=>x===1?one:x===2?two:x>=3&&x<=10?u(x)+' '+few:u(x)+' '+many;
const p=[];const b=Math.floor(n/1e9),m=Math.floor(n/1e6)%1000,th=Math.floor(n/1000)%1000,r=n%1000;
if(b)p.push(sc(b,'مليار','ملياران','مليارات','مليارًا'));
if(m)p.push(sc(m,'مليون','مليونان','ملايين','مليونًا'));
if(th)p.push(sc(th,'ألف','ألفان','آلاف','ألفًا'));
if(r)p.push(u(r));return p.join(' و');}

const TRANSFER_STATUSES = ['submitted', 'under_review', 'approved', 'executing', 'completed', 'rejected', 'failed', 'cancelled'];
// Must cover every action the admin app offers (Transfers.kt), incl.
// submitted->approved (اعتماد مباشرة) and failed->executing (إعادة محاولة).
const TRANSFER_TRANSITIONS = {
  submitted: ['under_review', 'approved', 'rejected', 'cancelled'],
  under_review: ['approved', 'executing', 'rejected', 'cancelled'],
  approved: ['executing', 'rejected', 'failed', 'cancelled'],
  executing: ['completed', 'failed'],
  failed: ['executing', 'under_review', 'cancelled'],
  completed: [], rejected: [], cancelled: [],
};
const ROLES = ['super_admin', 'admin', 'reviewer', 'executor', 'support', 'ads_manager', 'accountant', 'viewer'];
const ROLE_PERMISSIONS = {
  super_admin: ['*'],
  admin: ['dashboard.view', 'customers.view', 'customers.review', 'customers.notes',
    'customers.documents', 'customers.reset_code', 'customers.delete',
    'transfers.view', 'transfers.review', 'transfers.execute', 'transfers.assign',
    'banks.manage', 'fees.view', 'fees.manage', 'ads.view', 'ads.manage',
    'support.view', 'support.reply', 'faq.manage', 'employees.view',
    'activation.manage', 'broadcast.send', 'settings.manage', 'reports.view',
    'audit.view', 'notifications.view', 'bank_accounts'],
  reviewer: ['dashboard.view', 'customers.view', 'customers.review', 'customers.notes',
    'customers.documents',
    'transfers.view', 'transfers.review', 'transfers.assign', 'activation.manage', 'notifications.view',
    'bank_accounts'],
  executor: ['dashboard.view', 'transfers.view', 'transfers.execute', 'notifications.view'],
  support: ['dashboard.view', 'customers.view', 'support.view', 'support.reply', 'faq.manage', 'notifications.view'],
  ads_manager: ['dashboard.view', 'ads.view', 'ads.manage', 'notifications.view'],
  accountant: ['dashboard.view', 'transfers.view', 'fees.view', 'fees.manage', 'reports.view', 'notifications.view'],
  viewer: ['dashboard.view', 'customers.view', 'transfers.view', 'ads.view', 'support.view', 'fees.view', 'notifications.view'],
};
const MAX_DOC_BYTES = 10 * 1024 * 1024;
const LOCKOUT_FAILS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const ACTIVATION_TTL_MS = 24 * 60 * 60 * 1000; // short-lived
const ACTIVATION_MAX_ATTEMPTS = 5;
const PHONE_VERIFY_TTL_MS = 10 * 60 * 1000;
const PHONE_VERIFY_MAX_ATTEMPTS = 5;
const USER_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // user access token: 24h (app refreshes)
const EMPLOYEE_SESSION_TTL_MS = 12 * 60 * 60 * 1000; // employee access token
// Rotating refresh token, bounded by an ABSOLUTE session lifetime from
// creation regardless of rotation: employee 30d, user 90d. Replay of a
// rotated-out refresh token revokes the whole session (theft signal).
const REFRESH_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const EMPLOYEE_SESSION_ABS_MS = 30 * 24 * 60 * 60 * 1000;
const USER_SESSION_ABS_MS = 90 * 24 * 60 * 60 * 1000;
const sessionAbsMs = (principalType) =>
  (principalType === 'employee' ? EMPLOYEE_SESSION_ABS_MS : USER_SESSION_ABS_MS);

// ---------- database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'wesal.db'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
db.exec(`
CREATE TABLE IF NOT EXISTS employees(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL COLLATE NOCASE,
  full_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'viewer',
  is_active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  token_version INTEGER NOT NULL DEFAULT 1,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_login_at TEXT);
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY,
  full_name TEXT NOT NULL,
  mobile TEXT UNIQUE NOT NULL,
  username TEXT UNIQUE NOT NULL COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  status_reason TEXT,
  customer_number TEXT UNIQUE,
  activated INTEGER NOT NULL DEFAULT 0,
  phone_verified INTEGER NOT NULL DEFAULT 0,
  phone_verify_requested_at TEXT,
  token_version INTEGER NOT NULL DEFAULT 1,
  failed_logins INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  approved_at TEXT, last_login_at TEXT);
CREATE TABLE IF NOT EXISTS documents(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  doc_type TEXT NOT NULL, file_path TEXT, mime TEXT, size INTEGER, data BLOB,
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS customer_notes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  employee_id INTEGER, employee_name TEXT, note TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  id TEXT PRIMARY KEY,
  principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
  device_id TEXT, device_name TEXT, platform TEXT, ip TEXT, user_agent TEXT,
  created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS device_tokens(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  token TEXT UNIQUE NOT NULL, platform TEXT, device_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS banks(
  id TEXT PRIMARY KEY,
  name_ar TEXT NOT NULL, name_en TEXT NOT NULL DEFAULT '',
  initials TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#4B0082',
  is_active INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS fee_rules(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  from_bank_id TEXT, to_bank_id TEXT,
  amount_min REAL NOT NULL DEFAULT 0, amount_max REAL,
  fixed_fee REAL NOT NULL DEFAULT 0, percent REAL NOT NULL DEFAULT 0,
  min_fee REAL NOT NULL DEFAULT 0, max_fee REAL,
  priority INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS transfers(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reference TEXT UNIQUE NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  from_bank_id TEXT NOT NULL, to_bank_id TEXT NOT NULL,
  from_account TEXT NOT NULL, to_account TEXT NOT NULL,
  from_holder_name TEXT, beneficiary_name TEXT NOT NULL,
  amount REAL NOT NULL, currency TEXT NOT NULL DEFAULT 'YER',
  fee REAL NOT NULL, total REAL NOT NULL,
  fee_rule_id INTEGER, fee_snapshot TEXT,
  note TEXT, status TEXT NOT NULL DEFAULT 'submitted', status_reason TEXT,
  assigned_to INTEGER, idempotency_key TEXT, payload_hash TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT,
  UNIQUE(user_id, idempotency_key));
CREATE TABLE IF NOT EXISTS transfer_status_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_id INTEGER NOT NULL REFERENCES transfers(id),
  from_status TEXT, to_status TEXT NOT NULL,
  actor_type TEXT, actor_id TEXT, actor_name TEXT, note TEXT,
  created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  audience TEXT NOT NULL, user_id TEXT,
  type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  related_id TEXT, data TEXT, broadcast_id INTEGER,
  is_read INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ad_media(name TEXT PRIMARY KEY, mime TEXT, data BLOB);
CREATE TABLE IF NOT EXISTS ads(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL DEFAULT 'text', media_url TEXT, link_url TEXT,
  placement TEXT NOT NULL DEFAULT 'home',
  starts_at TEXT, ends_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS support_tickets(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  subject TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'general',
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS support_messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL REFERENCES support_tickets(id),
  sender_type TEXT NOT NULL, sender_id TEXT, sender_name TEXT,
  body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS faqs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL, answer TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0, is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS activation_codes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  code_hash TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT 'account_activation',
  expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  used_at TEXT, revoked_at TEXT, created_by TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS broadcasts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL, body TEXT NOT NULL, audience TEXT NOT NULL DEFAULT 'all',
  recipient_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prev_hash TEXT NOT NULL, hash TEXT NOT NULL,
  actor_type TEXT, actor_id TEXT, actor_name TEXT,
  action TEXT NOT NULL, target TEXT, result TEXT NOT NULL DEFAULT 'ok',
  details TEXT, ip TEXT, created_at TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
  BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TABLE IF NOT EXISTS bank_accounts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  bank_id TEXT NOT NULL,
  account_enc TEXT NOT NULL,
  account_hash TEXT NOT NULL,
  account_masked TEXT NOT NULL,
  holder_name TEXT NOT NULL,
  customer_number_masked TEXT,
  status TEXT NOT NULL DEFAULT 'link_requested',
  verification_state TEXT NOT NULL DEFAULT 'pending',
  mode TEXT NOT NULL DEFAULT 'demo',
  auth_token_hash TEXT, auth_expires_at TEXT,
  linked_at TEXT, reject_reason TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bank_link_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_account_id INTEGER REFERENCES bank_accounts(id),
  user_id TEXT, bank_id TEXT,
  event_type TEXT NOT NULL, from_status TEXT, to_status TEXT,
  actor_type TEXT, actor_id TEXT, actor_name TEXT,
  details TEXT, ip TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bank_integration_settings(
  bank_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'demo',
  connection_status TEXT NOT NULL DEFAULT 'demo',
  limits TEXT, maintenance INTEGER NOT NULL DEFAULT 0, maintenance_message TEXT,
  webhook_secret_enc TEXT, api_base_url TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_accounts_dedupe
  ON bank_accounts(user_id, bank_id, account_hash)
  WHERE status NOT IN ('unlinked','rejected','link_failed');
CREATE INDEX IF NOT EXISTS idx_bank_accounts_user ON bank_accounts(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_bank_accounts_status ON bank_accounts(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_bank_events_account ON bank_link_events(bank_account_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_bank_events_type ON bank_link_events(event_type, id DESC);
CREATE INDEX IF NOT EXISTS idx_transfers_user ON transfers(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_transfers_status ON transfers(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_history_transfer ON transfer_status_history(transfer_id, id);
CREATE INDEX IF NOT EXISTS idx_notifications_audience ON notifications(audience, user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_principal ON sessions(principal_type, principal_id, revoked_at);
CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_user ON support_tickets(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_activation_user ON activation_codes(user_id, id DESC);
`);

// Migration for pre-existing DBs: bank-linking columns on transfers.
{
  const cols = db.prepare('PRAGMA table_info(transfers)').all().map((c) => c.name);
  if (!cols.includes('source_account_id')) db.exec('ALTER TABLE transfers ADD COLUMN source_account_id INTEGER');
  if (!cols.includes('bank_reference')) db.exec('ALTER TABLE transfers ADD COLUMN bank_reference TEXT');
  if (!cols.includes('bank_mode')) db.exec('ALTER TABLE transfers ADD COLUMN bank_mode TEXT');
}
// Migration for pre-existing DBs: phone verification (before account approval).
{
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('phone_verified')) db.exec('ALTER TABLE users ADD COLUMN phone_verified INTEGER DEFAULT 0');
  if (!cols.includes('password_reset_requested_at')) db.exec('ALTER TABLE users ADD COLUMN password_reset_requested_at TEXT');
  if (!cols.includes('phone_verify_requested_at')) db.exec('ALTER TABLE users ADD COLUMN phone_verify_requested_at TEXT');
  // Scoped ID-upload capability token (sha256 hash at rest; see register/login).
  if (!cols.includes('upload_token_hash')) db.exec('ALTER TABLE users ADD COLUMN upload_token_hash TEXT');
}
// Migration: rotating refresh tokens on sessions (hashed at rest).
{
  const cols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  if (!cols.includes('refresh_hash')) db.exec('ALTER TABLE sessions ADD COLUMN refresh_hash TEXT');
  if (!cols.includes('refresh_expires_at')) db.exec('ALTER TABLE sessions ADD COLUMN refresh_expires_at INTEGER');
  if (!cols.includes('token_version')) db.exec('ALTER TABLE sessions ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1');
}
db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_refresh ON sessions(refresh_hash)');
// Rotated-out refresh token hashes: replaying any of them revokes the session.
db.exec(`CREATE TABLE IF NOT EXISTS session_refresh_history(
  refresh_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL, rotated_at TEXT NOT NULL)`);
// Migration: ID document bytes live IN the DB (like ad_media) so the B2
// snapshot carries them across Render redeploys — files on the ephemeral
// disk were lost while document rows survived («الوثيقة غير موجودة»).
{
  const cols = db.prepare('PRAGMA table_info(documents)').all().map((c) => c.name);
  if (!cols.includes('data')) db.exec('ALTER TABLE documents ADD COLUMN data BLOB');
  // Backfill any legacy files still on disk into the DB.
  for (const d of db.prepare('SELECT id,file_path FROM documents WHERE data IS NULL AND file_path IS NOT NULL').all()) {
    try {
      if (fs.existsSync(d.file_path)) {
        const buf = fs.readFileSync(d.file_path);
        db.prepare('UPDATE documents SET data=?, size=? WHERE id=?').run(buf, buf.length, d.id);
      }
    } catch { /* lost file: row stays, reported unavailable */ }
  }
  // Migration: pre-DB-storage schema had file_path TEXT NOT NULL, but new
  // uploads store bytes in `data` with file_path NULL — on a restored live
  // DB every ID upload died with NOT NULL constraint failed (500,
  // «حدث خطأ في الخادم») while fresh DBs worked. Rebuild without NOT NULL.
  const fp = db.prepare('PRAGMA table_info(documents)').all()
    .find((c) => c.name === 'file_path');
  if (fp && fp.notnull) {
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      db.exec(`BEGIN;
        CREATE TABLE documents_new(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id TEXT NOT NULL REFERENCES users(id),
          doc_type TEXT NOT NULL, file_path TEXT, mime TEXT, size INTEGER,
          data BLOB, created_at TEXT NOT NULL);
        INSERT INTO documents_new(id,user_id,doc_type,file_path,mime,size,data,created_at)
          SELECT id,user_id,doc_type,file_path,mime,size,data,created_at FROM documents;
        DROP TABLE documents;
        ALTER TABLE documents_new RENAME TO documents;
        CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id, id DESC);
        COMMIT;`);
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* no txn */ }
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys=ON');
    }
    console.log('[migration] documents.file_path NOT NULL dropped (table rebuilt)');
  }
}
db.exec(`CREATE TABLE IF NOT EXISTS employee_device_tokens(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  token TEXT UNIQUE NOT NULL, platform TEXT, device_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
// B2 cloud backup: snapshot on boot/5min/SIGTERM + debounced after mutations
// (see request handler). Inert until BACKUP_S3_*/S3_* env is set.
persistence.startBackups(db, DATA_DIR);

// Encryption key for bank account numbers / webhook secrets at rest.
// WESAL_DATA_KEY in production; derived dev key (with warning) otherwise.
const DATA_KEY = bank.getDataKey().key;

// ---------- helpers ----------
const now = () => new Date().toISOString();
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function getSetting(key, def) {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  return r ? r.value : def;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, value);
}
function getJsonSetting(key, def) {
  try { const v = JSON.parse(getSetting(key, '')); return v && typeof v === 'object' ? v : def; }
  catch { return def; }
}
const maintenance = () => ({ enabled: false, message: '', ...getJsonSetting('maintenance', {}) });
const appVersionInfo = () => {
  const v = {
    latestVersion: '1.0.0', latestVersionCode: 1, minVersion: '1.0.0', minVersionCode: 1,
    forceUpdate: false, updateUrl: '', message: '', releaseNotes: '',
    ...getJsonSetting('app_version', {}),
  };
  // aliases the admin app reads
  v.forced = !!v.forceUpdate;
  if (!v.releaseNotes) v.releaseNotes = v.message || '';
  if (!v.message) v.message = v.releaseNotes || '';
  return v;
};

// Saving app-version settings. Rule (owner, 2026-12-14): adding an update
// download link locks the customer app for everyone until they update.
// The owner only pastes the link — he should never have to know the
// internal version code («وش الكود مافهمت؟؟»). So when the link filename
// carries the version (…/wesal-1.0.10.apk), the server derives BOTH the
// version name and its code from the link itself, overriding whatever was
// typed in the version/code fields. That locks older clients while clients
// already on that exact build (code equal, not lower) stay unlocked.
// Code scheme so far: 1.0.x shipped with code x+1 (1.0.10 = 11). Add any
// future non-1.0.x release to this registry when it is built.
const KNOWN_VERSION_CODES = { '1.0.10': 11, '1.0.11': 12, '1.0.12': 13 };
const CURRENT_CLIENT_CODE = 13; // newest customer build delivered; bump per release
function versionFromUpdateUrl(updateUrl) {
  const m = /wesal-(\d+)\.(\d+)\.(\d+)\.apk(?:[?#]|$)/i.exec(updateUrl || '');
  if (!m) return null;
  const name = `${m[1]}.${m[2]}.${m[3]}`;
  const code = KNOWN_VERSION_CODES[name] ??
    (m[1] === '1' && m[2] === '0' ? parseInt(m[3], 10) + 1 : null);
  return code ? { name, code } : null;
}
// Update download URL allowlist: https only, known file hosts only. This is
// the forced-update link every customer is sent to — a javascript:/http:/
// arbitrary-host URL here is a takeover/phishing vector.
const UPDATE_URL_HOSTS = ['muse.ai', 'github.com', 'objects.githubusercontent.com'];
function validUpdateUrl(updateUrl) {
  if (!updateUrl) return true; // empty = no forced update link
  let u;
  try { u = new URL(updateUrl); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return UPDATE_URL_HOSTS.includes(host) || host.endsWith('.githubusercontent.com');
}
// Changing the forced-update URL is super_admin only (settings.manage alone
// is not enough); re-saving the same URL is not a change.
function updateUrlChangeForbidden(emp, v) {
  if (!v || v.updateUrl === undefined) return false;
  const next = str(v.updateUrl, 1000).trim();
  return next !== (appVersionInfo().updateUrl || '') && emp.role !== 'super_admin';
}
function saveAppVersion(v) {
  const cur = appVersionInfo();
  const updateUrl = str(v.updateUrl, 1000).trim();
  if (!validUpdateUrl(updateUrl)) {
    const e = new Error('رابط التحديث غير مسموح: يجب أن يكون https من muse.ai أو github.com');
    e.status = 400; e.expose = true; throw e;
  }
  const fromLink = updateUrl ? versionFromUpdateUrl(updateUrl) : null;
  let latestVersionCode = parseInt(v.latestVersionCode, 10) || cur.latestVersionCode || 1;
  if (fromLink) {
    latestVersionCode = fromLink.code;
  } else if (updateUrl && updateUrl !== cur.updateUrl &&
      latestVersionCode <= (cur.latestVersionCode || 1)) {
    // Unparseable link: still lock everyone below the newest known build.
    latestVersionCode = Math.max(CURRENT_CLIENT_CODE + 1, (cur.latestVersionCode || 1) + 1);
  }
  const saved = {
    latestVersion: fromLink ? fromLink.name
      : (str(v.latestVersion, 32) || cur.latestVersion || '1.0.0'),
    latestVersionCode,
    minVersion: str(v.minVersion, 32) || cur.minVersion || '1.0.0',
    minVersionCode: parseInt(v.minVersionCode, 10) || cur.minVersionCode || 1,
    forceUpdate: updateUrl ? true : !!(v.forceUpdate || v.forced),
    updateUrl,
    message: str(v.message || v.releaseNotes, 500),
    releaseNotes: str(v.releaseNotes || v.message, 500),
  };
  setSetting('app_version', JSON.stringify(saved));
  return appVersionInfo();
}

// JWT secret: env, or generated once and persisted in DB (never in source).
let JWT_SECRET = process.env.JWT_SECRET || '';
if (!JWT_SECRET) {
  JWT_SECRET = getSetting('_jwt_secret', '');
  if (!JWT_SECRET) {
    JWT_SECRET = crypto.randomBytes(48).toString('base64url');
    setSetting('_jwt_secret', JWT_SECRET);
  }
}

// ---------- seed: ONLY the two spec banks + default fee rule + FAQs ----------
function seed() {
  const t = now();
  const bankCount = db.prepare('SELECT COUNT(*) n FROM banks').get().n;
  if (!bankCount) {
    const ins = db.prepare(`INSERT INTO banks(id,name_ar,name_en,initials,color,is_active,sort_order,created_at,updated_at)
                            VALUES(?,?,?,?,?,1,?,?,?)`);
    ins.run('alqutaibi', 'القطيبي الإسلامي', 'AlQutaibi Islamic Bank', 'قط', '#4B0082', 1, t, t);
    ins.run('alkuraimi', 'الكريمي', 'AlKuraimi Bank', 'كر', '#8FD400', 2, t, t);
  }
  for (const b of db.prepare('SELECT id FROM banks').all()) {
    db.prepare(`INSERT OR IGNORE INTO bank_integration_settings(bank_id,mode,connection_status,limits,created_at,updated_at)
                VALUES(?,'demo','demo','{}',?,?)`).run(b.id, t, t);
  }
  if (!db.prepare('SELECT COUNT(*) n FROM fee_rules').get().n) {
    db.prepare(`INSERT INTO fee_rules(name,from_bank_id,to_bank_id,amount_min,amount_max,fixed_fee,percent,min_fee,max_fee,priority,is_active,created_at,updated_at)
                VALUES('الرسوم الافتراضية',NULL,NULL,0,NULL,100,1,100,10000,0,1,?,?)`).run(t, t);
  }
  if (!db.prepare('SELECT COUNT(*) n FROM faqs').get().n) {
    const ins = db.prepare('INSERT INTO faqs(question,answer,sort_order,is_active,created_at,updated_at) VALUES(?,?,?,1,?,?)');
    ins.run('كيف أحوّل من بنك إلى بنك؟', 'اختر البنك المرسل منه والبنك المستلم، أدخل أرقام الحسابات واسم المستفيد والمبلغ بالريال اليمني، راجع الرسوم والإجمالي ثم أكّد الطلب. سيصلك إشعار عند كل مرحلة حتى اكتمال التنفيذ.', 1, t, t);
    ins.run('متى يكتمل التحويل؟', 'لا يكتمل التحويل إلا بعد مراجعة الإدارة وتنفيذها فعليًا وتأكيد الاكتمال. بعدها فقط يتوفر الإيصال الرسمي PDF مع رمز QR.', 2, t, t);
    ins.run('كيف تُحسب الرسوم؟', 'تظهر الرسوم في حقل منفصل قبل التأكيد، وتُثبّت على طلبك كما هي وقت الإرسال حتى لو تغيّرت الرسوم لاحقًا.', 3, t, t);
    ins.run('كيف أتواصل مع الدعم؟', 'من مركز الدعم داخل التطبيق، أو عبر واتساب الرسمي: ' + WHATSAPP_URL, 4, t, t);
  }
}
seed();

// ---------- audit: append-only, hash-chained ----------
function audit(actorType, actorId, actorName, action, target, result, ip, details) {
  try {
    const createdAt = now();
    const last = db.prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1').get();
    const prevHash = last ? last.hash : 'GENESIS';
    const canonical = [prevHash, actorType || '', actorId == null ? '' : String(actorId),
      actorName || '', action, target == null ? '' : String(target), result || 'ok',
      details ? JSON.stringify(details) : '', ip || '', createdAt].join('|');
    const hash = sha256(canonical);
    db.prepare(`INSERT INTO audit_log(prev_hash,hash,actor_type,actor_id,actor_name,action,target,result,details,ip,created_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(prevHash, hash, actorType || null, actorId == null ? null : String(actorId),
        actorName || null, action, target == null ? null : String(target), result || 'ok',
        details ? JSON.stringify(details) : null, ip || null, createdAt);
    return hash;
  } catch (e) { console.error('audit failed', e); return null; }
}
function verifyAuditChain() {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id ASC').all();
  let prev = 'GENESIS';
  for (const r of rows) {
    if (r.prev_hash !== prev) return { ok: false, count: rows.length, brokenAt: r.id, reason: 'prev_hash mismatch' };
    const canonical = [r.prev_hash, r.actor_type || '', r.actor_id || '', r.actor_name || '',
      r.action, r.target || '', r.result || 'ok', r.details || '', r.ip || '', r.created_at].join('|');
    if (sha256(canonical) !== r.hash) return { ok: false, count: rows.length, brokenAt: r.id, reason: 'hash mismatch' };
    prev = r.hash;
  }
  return { ok: true, count: rows.length, head: prev };
}

function notify(audience, userId, type, title, body, relatedId, data, broadcastId) {
  db.prepare(`INSERT INTO notifications(audience,user_id,type,title,body,related_id,data,broadcast_id,created_at)
              VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(audience, userId || null, type, title, body,
      relatedId == null ? null : String(relatedId),
      data ? JSON.stringify(data) : null, broadcastId || null, now());
  // Instant FCM push (sound+vibration, closed app). Fire-and-forget;
  // in-app notification row above remains the source of truth.
  try {
    let tokens = [];
    if (audience === 'user' && userId) {
      tokens = db.prepare('SELECT token FROM device_tokens WHERE user_id=?').all(userId).map((r) => r.token);
    } else if (audience === 'admin') {
      tokens = db.prepare(`SELECT t.token FROM employee_device_tokens t
                           JOIN employees e ON e.id=t.employee_id WHERE e.is_active=1`)
        .all().map((r) => r.token);
    } else if (audience === 'all') {
      tokens = db.prepare('SELECT token FROM device_tokens').all().map((r) => r.token);
    }
    // Skip placeholder device ids registered before FCM existed.
    tokens = tokens.filter((t) => t && t.length > 40);
    if (tokens.length) {
      fcm.sendToTokens(tokens, { title, body, data: { type: type || '', ...(data || {}) } },
        (dead) => {
          db.prepare('DELETE FROM device_tokens WHERE token=?').run(dead);
          db.prepare('DELETE FROM employee_device_tokens WHERE token=?').run(dead);
        }).catch(() => {});
    }
  } catch { /* push must never break the request */ }
}

// ---------- bank linking (Bank Integration Layer: src/bank-integration.js) ----------
// PIN/OTP/bank passwords are NEVER accepted, stored or forwarded: any such
// field is rejected (bank.assertNoSecretFields). Account numbers are stored
// AES-256-GCM encrypted + SHA-256 hash for dedupe; APIs expose masked only.
const BANK_LINK_LABELS = {
  link_requested: 'تم استلام طلب ربط الحساب البنكي',
  verifying: 'جارٍ التحقق من الحساب البنكي',
  pending_bank_approval: 'طلب الربط بانتظار موافقة البنك',
  linked: 'تم ربط حسابك البنكي',
  link_failed: 'تعذّر ربط الحساب البنكي',
  rejected: 'تم رفض طلب ربط الحساب البنكي',
  suspended: 'تم إيقاف الحساب البنكي المرتبط',
  auth_expired: 'انتهى تفويض حسابك البنكي',
  needs_reverify: 'يلزم إعادة التحقق من حسابك البنكي',
  reactivated: 'تمت إعادة تفعيل حسابك البنكي المرتبط',
  unlinked: 'تم إلغاء ربط الحساب البنكي',
};
function ensureBankSettings(bankId) {
  const id = bank.normalizeBankId(bankId);
  let row = db.prepare('SELECT * FROM bank_integration_settings WHERE bank_id=?').get(id);
  if (!row) {
    db.prepare(`INSERT INTO bank_integration_settings(bank_id,mode,connection_status,limits,created_at,updated_at)
                VALUES(?,'demo','demo','{}',?,?)`).run(id, now(), now());
    row = db.prepare('SELECT * FROM bank_integration_settings WHERE bank_id=?').get(id);
  }
  return row;
}
const parseLimits = (row) => {
  try { const v = JSON.parse(row.limits || '{}'); return v && typeof v === 'object' ? v : {}; }
  catch { return {}; }
};
function bankConnectionStatus(row) {
  if (row.mode !== 'live') return 'demo';
  const adapter = bank.getBankAdapter(row.bank_id, { mode: 'live', apiBaseUrl: row.api_base_url || '' });
  return adapter.configured ? 'configured' : 'not_configured';
}
function bankSettingsItem(row) {
  const b = bankById(row.bank_id);
  return {
    bankId: row.bank_id, bankName: b ? b.name_ar : row.bank_id,
    mode: row.mode, demo: row.mode === 'demo',
    connectionStatus: bankConnectionStatus(row),
    limits: parseLimits(row),
    maintenance: !!row.maintenance, maintenanceMessage: row.maintenance_message || null,
    apiBaseUrl: row.api_base_url || null,
    webhookSecretSet: !!row.webhook_secret_enc,
    webhookSecretMasked: row.webhook_secret_enc ? '••••••••' : null,
    updatedAt: row.updated_at,
  };
}
const adapterFor = (bankId) => {
  const row = ensureBankSettings(bankId);
  return bank.getBankAdapter(row.bank_id, {
    mode: row.mode, apiBaseUrl: row.api_base_url || '',
    limits: parseLimits(row), maintenance: !!row.maintenance,
  });
};
function bankAccountItem(r, opts = {}) {
  const b = bankById(r.bank_id);
  const item = {
    id: r.id, bankId: r.bank_id, bankName: b ? b.name_ar : r.bank_id,
    accountMasked: r.account_masked, holderName: r.holder_name,
    customerNumberMasked: r.customer_number_masked || null,
    status: r.status, verificationState: r.verification_state,
    mode: r.mode, demo: r.mode === 'demo',
    authExpiresAt: r.auth_expires_at || null,
    linkedAt: r.linked_at || null, rejectReason: r.reject_reason || null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
  if (opts.admin) {
    const u = db.prepare('SELECT id,full_name,mobile,username,customer_number FROM users WHERE id=?').get(r.user_id);
    item.userId = r.user_id;
    item.user = u ? { id: u.id, fullName: u.full_name, mobile: u.mobile, username: u.username, customerNumber: u.customer_number } : null;
  }
  return item;
}
const bankEventItem = (e) => ({
  id: e.id, bankAccountId: e.bank_account_id, userId: e.user_id, bankId: e.bank_id,
  eventType: e.event_type, fromStatus: e.from_status, toStatus: e.to_status,
  actorType: e.actor_type, actorId: e.actor_id, actorName: e.actor_name,
  details: e.details ? JSON.parse(e.details) : null, createdAt: e.created_at,
});
function recordBankEvent({ accountId, userId, bankId, eventType, fromStatus, toStatus, actorType, actorId, actorName, details, ip }) {
  db.prepare(`INSERT INTO bank_link_events(bank_account_id,user_id,bank_id,event_type,from_status,to_status,
              actor_type,actor_id,actor_name,details,ip,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(accountId || null, userId || null, bankId || null, eventType, fromStatus || null,
      toStatus || null, actorType || null, actorId == null ? null : String(actorId),
      actorName || null, details ? JSON.stringify(details) : null, ip || null, now());
}
// Every link event: bank_link_events row + customer notification + admin
// notification + hash-chained audit. Details never carry secrets/full numbers.
function bankLinkEvent(row, eventType, actor, ip, details, notifyCustomer = true) {
  recordBankEvent({
    accountId: row ? row.id : null, userId: row ? row.user_id : (details && details.userId) || null,
    bankId: row ? row.bank_id : (details && details.bankId) || null,
    eventType, fromStatus: details && details.fromStatus, toStatus: row ? row.status : null,
    actorType: actor.type, actorId: actor.id, actorName: actor.name, details, ip,
  });
  const label = BANK_LINK_LABELS[eventType] || eventType;
  if (row && notifyCustomer) {
    const b = bankById(row.bank_id);
    notify('user', row.user_id, 'bank_link', label,
      `${label}: ${b ? b.name_ar : row.bank_id} ${row.account_masked}` +
      (row.mode === 'demo' ? ' (ربط تجريبي — محاكاة لموافقة البنك)' : '') +
      (details && details.reason ? ` السبب: ${details.reason}` : ''),
      row.id, { bankAccountId: row.id, bankId: row.bank_id, status: row.status, eventType, demo: row.mode === 'demo' });
    notify('admin', null, 'bank_link', label,
      `${label}: ${b ? b.name_ar : row.bank_id} ${row.account_masked} (حساب مرتبط #${row.id})`, row.id);
  }
  audit(actor.type, actor.id, actor.name, 'bank_link_' + eventType,
    row ? String(row.id) : (details && details.bankId) || null,
    details && details.result ? details.result : 'ok', ip,
    row ? { bankId: row.bank_id, accountMasked: row.account_masked, status: row.status, mode: row.mode } : details);
}
// Failed link attempts are monitored: security event + audit (no secrets).
function bankLinkFailure(user, bankId, reason, ip, accountRow) {
  recordBankEvent({
    accountId: accountRow ? accountRow.id : null, userId: user ? user.id : null,
    bankId: bankId || null, eventType: 'link_failed_attempt',
    actorType: user ? 'user' : 'public', actorId: user ? user.id : null,
    actorName: user ? user.full_name : null, details: { reason }, ip,
  });
  audit(user ? 'user' : 'public', user ? user.id : null, user ? user.full_name : null,
    'bank_link_failed_attempt', bankId || null, reason, ip, { bankId: bankId || null });
}
// Lazy auth expiry: a linked account past its 90-day token becomes auth_expired.
function expireBankAccountIfNeeded(row, ip) {
  if (row && row.status === 'linked' && row.auth_expires_at &&
      new Date(row.auth_expires_at).getTime() <= Date.now()) {
    db.prepare("UPDATE bank_accounts SET status='auth_expired', verification_state='expired', updated_at=? WHERE id=?")
      .run(now(), row.id);
    const fresh = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(row.id);
    bankLinkEvent(fresh, 'auth_expired', { type: 'system', id: null, name: 'system' }, ip,
      { fromStatus: 'linked' });
    return fresh;
  }
  return row;
}
async function issueBankToken(row) {
  const issued = await adapterFor(row.bank_id).issueToken();
  return { authTokenHash: issued.tokenHash, authExpiresAt: issued.expiresAt };
}

// Yemen mobile normalization -> +967XXXXXXXXX (9 digits, starts with 7).
function normalizeMobile(input) {
  if (typeof input !== 'string' && typeof input !== 'number') return null;
  let s = String(input).replace(/[\s\-()]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (s.startsWith('+967')) s = s.slice(4);
  else if (s.startsWith('967') && s.length === 12) s = s.slice(3);
  else if (s.startsWith('0')) s = s.slice(1);
  if (!/^7\d{8}$/.test(s)) return null;
  return '+967' + s;
}
// Arabic-Indic digits (٠١٢٣…) typed on Arabic keyboards -> ASCII.
const normDigits = (s) => String(s ?? '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
  .replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
const validUsername = (u) => typeof u === 'string' && /^[A-Za-z0-9_.\-]{3,30}$/.test(u);
function strongPassword(pw) {
  return typeof pw === 'string' && pw.length >= 8 && /[A-Za-z]/.test(pw) && /\d/.test(pw);
}
const STRONG_MSG = 'كلمة المرور يجب أن تكون 8 أحرف على الأقل وتحتوي حروفًا وأرقامًا';

// ---------- banks & fees ----------
const bankById = (id) => db.prepare('SELECT * FROM banks WHERE id=?').get(id) || null;
const activeBanks = () => db.prepare('SELECT * FROM banks WHERE is_active=1 ORDER BY sort_order, name_ar').all();
const bankItem = (b) => ({
  id: b.id, name: b.name_ar, nameAr: b.name_ar, nameEn: b.name_en,
  initials: b.initials, color: b.color, active: !!b.is_active, sortOrder: b.sort_order,
});
const feeRuleItem = (r) => ({
  id: r.id, name: r.name, fromBankId: r.from_bank_id, toBankId: r.to_bank_id,
  amountMin: r.amount_min, amountMax: r.amount_max,
  minAmount: r.amount_min, maxAmount: r.amount_max, fixedFee: r.fixed_fee,
  percent: r.percent, minFee: r.min_fee, maxFee: r.max_fee,
  priority: r.priority, active: !!r.is_active,
  createdAt: r.created_at, updatedAt: r.updated_at,
});
function matchFeeRule(fromBankId, toBankId, amount) {
  const rows = db.prepare('SELECT * FROM fee_rules WHERE is_active=1').all();
  const candidates = rows.filter((r) =>
    (r.from_bank_id === null || r.from_bank_id === fromBankId) &&
    (r.to_bank_id === null || r.to_bank_id === toBankId) &&
    amount >= r.amount_min && (r.amount_max === null || amount <= r.amount_max));
  candidates.sort((a, b) => {
    const spec = (r) => (r.from_bank_id ? 1 : 0) + (r.to_bank_id ? 1 : 0);
    if (spec(b) !== spec(a)) return spec(b) - spec(a); // per-pair beats global
    const span = (r) => (r.amount_max === null ? Infinity : r.amount_max - r.amount_min);
    if (span(a) !== span(b)) return span(a) - span(b); // narrowest tier wins
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.id - a.id;
  });
  return candidates[0] || null;
}
function computeFee(fromBankId, toBankId, amount) {
  const rule = matchFeeRule(fromBankId, toBankId, amount);
  if (!rule) return { fee: 0, rule: null, snapshot: null };
  let fee = rule.fixed_fee + (amount * rule.percent) / 100;
  if (rule.min_fee > 0) fee = Math.max(fee, rule.min_fee);
  if (rule.max_fee !== null && rule.max_fee > 0) fee = Math.min(fee, rule.max_fee);
  fee = round2(fee);
  return { fee, rule, snapshot: { ...feeRuleItem(rule), computedFee: fee, amount } };
}

// ---------- crypto: PBKDF2 + JWT HS256 ----------
// Passwords typed/copied on Arabic keyboards may carry surrounding spaces
// or Arabic-Indic digits (٠١٢٣). Create-form trimmed the temp password but
// login did not, so the same-looking password failed. Normalize both sides;
// verify also accepts the raw form for hashes stored before this fix.
const normalizePassword = (pw) => String(pw ?? '').trim()
  .replace(/[\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) - 0x0660))
  .replace(/[\u06f0-\u06f9]/g, (c) => String(c.charCodeAt(0) - 0x06f0));
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(normalizePassword(pw), salt, 210000, 32, 'sha256');
  return `pbkdf2$210000$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(pw, stored) {
  try {
    const [, iter, saltB64, hashB64] = String(stored).split('$');
    const expected = Buffer.from(hashB64, 'base64');
    const check = (candidate) => crypto.timingSafeEqual(
      crypto.pbkdf2Sync(candidate, Buffer.from(saltB64, 'base64'), parseInt(iter, 10), expected.length, 'sha256'),
      expected);
    return check(normalizePassword(pw)) || check(String(pw ?? ''));
  } catch { return false; }
}
const b64u = (buf) => Buffer.from(buf).toString('base64url');
function signJwt(payload, ttlSec) {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const iat = Math.floor(Date.now() / 1000);
  const body = b64u(JSON.stringify({ ...payload, iat, exp: iat + ttlSec }));
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}
function verifyJwt(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    const [head, body, sig] = parts;
    const header = JSON.parse(Buffer.from(head, 'base64url').toString());
    if (header.alg !== 'HS256') return null;
    const expect = crypto.createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url');
    const a = Buffer.from(sig); const b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch { return null; }
}

// ---------- rate limiting (in-memory, per bucket+key) ----------
const rateBuckets = new Map();
function rateLimited(bucket, key, limit, windowMs) {
  const nowMs = Date.now();
  const k = bucket + ':' + key;
  let entry = rateBuckets.get(k);
  if (!entry || entry.resetAt <= nowMs) {
    entry = { count: 0, resetAt: nowMs + windowMs };
    rateBuckets.set(k, entry);
  }
  entry.count++;
  if (rateBuckets.size > 10000) {
    for (const [kk, vv] of rateBuckets) if (vv.resetAt <= nowMs) rateBuckets.delete(kk);
  }
  return entry.count > limit;
}

// ---------- http helpers ----------
function send(res, code, obj) {
  res._wesalCode = code;
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-doc-type, x-upload-token, x-setup-token, Idempotency-Key, x-wesal-signature',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}
const err = (res, code, msg, extra) => send(res, code, { error: msg, ...(extra || {}) });
function sendFile(res, code, buf, contentType, filename) {
  res.writeHead(code, {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.end(buf);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let done = false; let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { tooLarge = true; chunks.length = 0; }
      else if (!tooLarge) chunks.push(c);
      if (size > limit * 5) req.destroy();
    });
    req.on('end', () => {
      if (done) return; done = true;
      if (tooLarge) { const e = new Error('too large'); e.status = 413; reject(e); }
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}
async function readJson(req) {
  const buf = await readBody(req, 128 * 1024);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); }
  catch { const e = new Error('bad json'); e.status = 400; throw e; }
}
const clientIp = (req) => (req.socket && req.socket.remoteAddress) || '';
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max || 500) : '');

// ---------- sessions / devices ----------
const refreshHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function sessionAbsoluteExpiry(sess) {
  const created = Date.parse(sess.created_at) || Date.now();
  return created + sessionAbsMs(sess.principal_type);
}
function issueRefresh(sessionId) {
  const sess = db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId);
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  const absExp = sess ? sessionAbsoluteExpiry(sess) : Date.now() + REFRESH_TTL_MS;
  const exp = Math.min(Date.now() + REFRESH_TTL_MS, absExp);
  if (sess && sess.refresh_hash) {
    // Remember the rotated-out hash: replaying it later revokes the session.
    db.prepare('INSERT OR IGNORE INTO session_refresh_history(refresh_hash,session_id,rotated_at) VALUES(?,?,?)')
      .run(sess.refresh_hash, sessionId, now());
  }
  db.prepare('UPDATE sessions SET refresh_hash=?, refresh_expires_at=?, expires_at=? WHERE id=?')
    .run(refreshHash(refreshToken), exp, absExp, sessionId);
  return refreshToken;
}
function createSession(principalType, principalId, req, body, ttlMs, tokenVersion) {
  const id = crypto.randomUUID();
  const b = body || {};
  db.prepare(`INSERT INTO sessions(id,principal_type,principal_id,device_id,device_name,platform,ip,user_agent,created_at,last_seen_at,expires_at,token_version)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, principalType, String(principalId),
      str(b.deviceId, 128) || null, str(b.deviceName, 128) || null, str(b.platform, 64) || null,
      clientIp(req), String(req.headers['user-agent'] || '').slice(0, 256),
      now(), now(), Date.now() + sessionAbsMs(principalType), tokenVersion || 1);
  return { id, refreshToken: issueRefresh(id) };
}
/** Rotate a refresh token: validates hash/expiry/revocation/token_version,
 *  issues a fresh access+refresh pair on the SAME session. Returns
 *  {session, refreshToken, principal} or null. Old refresh token dies here. */
function rotateRefresh(refreshToken, principalType) {
  if (!refreshToken || typeof refreshToken !== 'string' || refreshToken.length < 20) return null;
  const hash = refreshHash(refreshToken);
  const sess = db.prepare('SELECT * FROM sessions WHERE refresh_hash=?').get(hash);
  if (!sess) {
    // Replay of a rotated-out token = possible theft: revoke the session.
    const hist = db.prepare('SELECT session_id FROM session_refresh_history WHERE refresh_hash=?').get(hash);
    if (hist) {
      const owner = db.prepare('SELECT * FROM sessions WHERE id=?').get(hist.session_id);
      if (owner && owner.principal_type === principalType && !owner.revoked_at) {
        revokeSession(owner.id);
        audit(owner.principal_type, owner.principal_id, null, 'refresh_token_reuse',
          owner.id, 'session_revoked', null);
      }
    }
    return null;
  }
  if (sess.principal_type !== principalType) return null;
  if (sess.revoked_at || !sess.refresh_expires_at || sess.refresh_expires_at < Date.now()) return null;
  if (sessionAbsoluteExpiry(sess) < Date.now()) { revokeSession(sess.id); return null; }
  const table = principalType === 'employee' ? 'employees' : 'users';
  const principal = db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(sess.principal_id);
  if (!principal) return null;
  if (principal.token_version !== sess.token_version) return null; // password change / logout-all
  if (principalType === 'employee' && !principal.is_active) return null;
  if (principalType === 'user' && (principal.status !== 'approved' || !principal.activated)) return null;
  db.prepare('UPDATE sessions SET last_seen_at=? WHERE id=?').run(now(), sess.id);
  return { session: sess, refreshToken: issueRefresh(sess.id), principal };
}
function sessionValid(sid, principalType, principalId) {
  if (!sid) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE id=?').get(sid);
  if (!s || s.principal_type !== principalType || s.principal_id !== String(principalId)) return null;
  if (s.revoked_at || s.expires_at < Date.now()) return null;
  if (sessionAbsoluteExpiry(s) < Date.now()) return null; // absolute lifetime cap
  db.prepare('UPDATE sessions SET last_seen_at=? WHERE id=?').run(now(), sid);
  return s;
}
const revokeSession = (sid) => db.prepare('UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(now(), sid);
function revokeAllSessions(principalType, principalId, exceptSid) {
  if (exceptSid) {
    return db.prepare('UPDATE sessions SET revoked_at=? WHERE principal_type=? AND principal_id=? AND revoked_at IS NULL AND id<>?')
      .run(now(), principalType, String(principalId), exceptSid).changes;
  }
  return db.prepare('UPDATE sessions SET revoked_at=? WHERE principal_type=? AND principal_id=? AND revoked_at IS NULL')
    .run(now(), principalType, String(principalId)).changes;
}
const sessionItem = (s, currentSid) => ({
  id: s.id, deviceId: s.device_id, deviceName: s.device_name, platform: s.platform,
  ip: s.ip, createdAt: s.created_at, lastSeenAt: s.last_seen_at,
  expiresAt: new Date(s.expires_at).toISOString(), current: s.id === currentSid,
});

// ---------- auth ----------
function bearerPayload(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  return verifyJwt(h.slice(7));
}
function authUser(req) {
  const p = bearerPayload(req);
  if (!p || p.role !== 'user') return null;
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(p.sub);
  if (!user || user.token_version !== p.tv) return null;
  if (user.status !== 'approved' || !user.activated) return null;
  if (!sessionValid(p.sid, 'user', user.id)) return null;
  user._sid = p.sid;
  return user;
}
function authEmployee(req) {
  const p = bearerPayload(req);
  if (!p || p.role !== 'employee') return null;
  const emp = db.prepare('SELECT * FROM employees WHERE id=?').get(p.sub);
  if (!emp || !emp.is_active || emp.token_version !== p.tv) return null;
  if (!sessionValid(p.sid, 'employee', emp.id)) return null;
  emp._sid = p.sid;
  return emp;
}
const hasPerm = (emp, perm) => {
  const perms = ROLE_PERMISSIONS[emp.role] || [];
  return perms.includes('*') || perms.includes(perm);
};
// Scoped ID-upload capability: issued at register, re-issued on login 403
// for pending/verifying/needs_data; only its sha256 hash is stored.
function issueUploadToken(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('UPDATE users SET upload_token_hash=? WHERE id=?').run(sha256(token), userId);
  return token;
}
function uploadTokenOk(row, req) {
  if (!row.upload_token_hash) return true; // legacy account: migration path
  const presented = String(req.headers['x-upload-token'] || '');
  if (!presented) return false;
  const a = Buffer.from(sha256(presented));
  const b = Buffer.from(row.upload_token_hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function registerFailedLogin(table, id) {
  const row = db.prepare(`SELECT failed_logins FROM ${table} WHERE id=?`).get(id);
  const fails = (row ? row.failed_logins : 0) + 1;
  if (fails >= LOCKOUT_FAILS) {
    db.prepare(`UPDATE ${table} SET failed_logins=0, locked_until=? WHERE id=?`).run(Date.now() + LOCKOUT_MS, id);
    return true;
  }
  db.prepare(`UPDATE ${table} SET failed_logins=? WHERE id=?`).run(fails, id);
  return false;
}
const isLocked = (row) => row && row.locked_until > Date.now();
const lockSeconds = (row) => Math.max(1, Math.ceil((row.locked_until - Date.now()) / 1000));

// ---------- serializers ----------
// Phone verification state: pending only while a live (unused, unrevoked,
// unexpired) phone_verification code exists for an unverified customer whose
// verification was requested by an admin.
function phoneVerificationState(u) {
  const phoneVerified = !!u.phone_verified;
  let live = null;
  if (!phoneVerified && u.phone_verify_requested_at) {
    live = db.prepare(`SELECT expires_at FROM activation_codes
                       WHERE user_id=? AND purpose='phone_verification'
                         AND used_at IS NULL AND revoked_at IS NULL AND expires_at>?
                       ORDER BY id DESC LIMIT 1`).get(u.id, Date.now()) || null;
  }
  return {
    phoneVerified,
    phoneVerificationPending: !!live,
    phoneVerificationExpiresAt: live ? new Date(live.expires_at).toISOString() : null,
  };
}
const publicUser = (u) => ({
  id: u.id, fullName: u.full_name, mobile: u.mobile, username: u.username,
  customerNumber: u.customer_number || null, status: u.status, accountStatus: u.status,
  statusReason: u.status_reason || null, activated: !!u.activated,
  ...phoneVerificationState(u),
  passwordResetRequested: !!u.password_reset_requested_at,
  passwordResetRequestedAt: u.password_reset_requested_at || null,
  createdAt: u.created_at, lastLoginAt: u.last_login_at || null,
});
const employeeItem = (e) => ({
  id: e.id, username: e.username, fullName: e.full_name, role: e.role,
  active: !!e.is_active, mustChangePassword: !!e.must_change_password,
  permissions: ROLE_PERMISSIONS[e.role] || [],
  createdAt: e.created_at, lastLoginAt: e.last_login_at || null,
});
function docSides(userId) {
  const rows = db.prepare('SELECT id,doc_type,(data IS NOT NULL) AS available FROM documents WHERE user_id=? ORDER BY id DESC').all(userId).filter((d)=>d.available);
  const front = rows.find((d) => d.doc_type === 'id_front');
  const back = rows.find((d) => d.doc_type === 'id_back');
  const legacy = rows.find((d) => ['id_card', 'passport'].includes(d.doc_type));
  return {
    hasFront: !!front, hasBack: !!back,
    frontDocumentId: front ? front.id : null, backDocumentId: back ? back.id : null,
    // complete = both sides, or a legacy single document from older apps
    hasDocument: (!!front && !!back) || !!legacy,
    anyDocument: rows.length > 0,
  };
}
function customerItem(r) {
  const doc = db.prepare('SELECT id,doc_type,created_at FROM documents WHERE user_id=? ORDER BY id DESC LIMIT 1').get(r.id);
  return {
    ...publicUser(r), ...docSides(r.id),
    docType: doc ? doc.doc_type : null,
    documentId: doc ? doc.id : null, updatedAt: r.updated_at,
    approvedAt: r.approved_at || null,
  };
}
const maskAccount = (a) => {
  const s = String(a || '');
  return s.length <= 4 ? '****' : '*'.repeat(Math.max(2, s.length - 4)) + s.slice(-4);
};
function transferItem(t, opts) {
  const from = bankById(t.from_bank_id); const to = bankById(t.to_bank_id);
  const item = {
    id: t.id, reference: t.reference,
    fromBankId: t.from_bank_id, fromBankName: from ? from.name_ar : t.from_bank_id,
    toBankId: t.to_bank_id, toBankName: to ? to.name_ar : t.to_bank_id,
    fromAccount: (opts && opts.maskAccounts) ? maskAccount(t.from_account) : t.from_account,
    toAccount: (opts && opts.maskAccounts) ? maskAccount(t.to_account) : t.to_account,
    fromAccountMasked: maskAccount(t.from_account), toAccountMasked: maskAccount(t.to_account),
    fromHolderName: t.from_holder_name || null, beneficiaryName: t.beneficiary_name,
    amount: t.amount, currency: t.currency, fee: t.fee, commission: t.fee, total: t.total,
    feeRuleId: t.fee_rule_id,
    feeSnapshot: t.fee_snapshot ? JSON.parse(t.fee_snapshot) : null,
    note: t.note || null, status: t.status, statusReason: t.status_reason || null,
    sourceAccountId: t.source_account_id || null,
    bankReference: t.bank_reference || null,
    bankMode: t.bank_mode || null, demo: t.bank_mode === 'demo',
    assignedTo: t.assigned_to, idempotencyKey: t.idempotency_key || null,
    receiptAvailable: t.status === 'completed',
    createdAt: t.created_at, updatedAt: t.updated_at, completedAt: t.completed_at || null,
  };
  if (opts && opts.history) {
    item.history = db.prepare('SELECT * FROM transfer_status_history WHERE transfer_id=? ORDER BY id ASC').all(t.id)
      .map((h) => ({
        id: h.id, fromStatus: h.from_status, toStatus: h.to_status,
        actorType: h.actor_type, actorName: h.actor_name, note: h.note, createdAt: h.created_at,
      }));
  }
  if (opts && opts.user) {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(t.user_id);
    item.user = u ? { id: u.id, fullName: u.full_name, mobile: u.mobile, username: u.username, customerNumber: u.customer_number } : null;
  }
  return item;
}
const notificationItem = (n) => ({
  id: n.id, type: n.type, title: n.title, body: n.body,
  relatedId: n.related_id, data: n.data ? JSON.parse(n.data) : null,
  read: !!n.is_read, createdAt: n.created_at,
});
const inferMediaType = (url, fallback) => {
  if (/\.(png|jpe?g|webp|gif)(\?|$)/i.test(url || '')) return 'image';
  if (/\.(mp4|webm)(\?|$)/i.test(url || '')) return 'video';
  return fallback || 'text';
};
// Local ad media lost before DB-backed storage must not ship as a broken
// image URL: drop the URL (ad renders as text) until the owner re-uploads.
const adMediaExists = (url) => {
  const m = /^\/api\/public\/ads-media\/([A-Za-z0-9._-]+)$/.exec(url || '');
  if (!m) return true;
  try {
    if (db.prepare('SELECT 1 FROM ad_media WHERE name=?').get(m[1])) return true;
  } catch { /* table may not exist on very old DBs */ }
  return fs.existsSync(path.join(DATA_DIR, 'ads-media', m[1]));
};
const adItem = (a) => {
  const mediaUrl = adMediaExists(a.media_url) ? a.media_url : null;
  return {
    id: a.id, title: a.title, body: a.body,
    mediaType: mediaUrl ? inferMediaType(mediaUrl, a.media_type) : 'text',
    mediaUrl, linkUrl: a.link_url, placement: a.placement,
    startsAt: a.starts_at, endsAt: a.ends_at, active: !!a.is_active,
    priority: a.priority, createdAt: a.created_at, updatedAt: a.updated_at,
  };
};
function ticketItem(t, withMessages) {
  const item = {
    id: t.id, userId: t.user_id, subject: t.subject, category: t.category,
    status: t.status, createdAt: t.created_at, updatedAt: t.updated_at,
  };
  const u = db.prepare('SELECT full_name,mobile,username FROM users WHERE id=?').get(t.user_id);
  item.user = u ? { fullName: u.full_name, mobile: u.mobile, username: u.username } : null;
  const last = db.prepare('SELECT * FROM support_messages WHERE ticket_id=? ORDER BY id DESC LIMIT 1').get(t.id);
  item.lastMessage = last ? {
    body: last.body, senderType: last.sender_type, senderName: last.sender_name,
    createdAt: last.created_at,
  } : null;
  if (withMessages) {
    item.messages = db.prepare('SELECT * FROM support_messages WHERE ticket_id=? ORDER BY id ASC').all(t.id)
      .map((m) => ({
        id: m.id, senderType: m.sender_type, senderName: m.sender_name,
        body: m.body, createdAt: m.created_at,
      }));
  }
  return item;
}

// ---------- activation codes (hashed, short-lived, single-use) ----------
// Purpose-aware: 'account_activation' (24 h) vs 'phone_verification' (10 min).
// Issuing a code revokes only prior unused codes of the SAME purpose, so a
// phone code never kills an activation code and vice versa.
function issueActivationCode(userId, createdBy, purpose) {
  const p = ['phone_verification','password_reset'].includes(purpose) ? purpose : 'account_activation';
  db.prepare(`UPDATE activation_codes SET revoked_at=?
              WHERE user_id=? AND purpose=? AND used_at IS NULL AND revoked_at IS NULL`)
    .run(now(), userId, p);
  const code = String(crypto.randomInt(100000, 1000000));
  const expiresAt = Date.now() + (p === 'account_activation' ? ACTIVATION_TTL_MS : PHONE_VERIFY_TTL_MS);
  db.prepare(`INSERT INTO activation_codes(user_id,code_hash,purpose,expires_at,created_by,created_at)
              VALUES(?,?,?,?,?,?)`)
    .run(userId, hashPassword(code), p, expiresAt, createdBy || null, now());
  return { code, expiresAt: new Date(expiresAt).toISOString() };
}

// ---------- IDs ----------
function newCustomerNumber() {
  for (let i = 0; i < 50; i++) {
    const n = 'WSL-' + String(crypto.randomInt(100000, 1000000));
    if (!db.prepare('SELECT id FROM users WHERE customer_number=?').get(n)) return n;
  }
  throw new Error('customer number space exhausted');
}
function newReference() {
  for (let i = 0; i < 50; i++) {
    const d = new Date();
    const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
    const ref = `WSL-${ymd}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    if (!db.prepare('SELECT id FROM transfers WHERE reference=?').get(ref)) return ref;
  }
  throw new Error('reference space exhausted');
}

// ---------- image sniffing for ID documents ----------
function sniffImage(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' };
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

// ---------- simple PDF builder (ASCII labels; Arabic names stay on file) ----------
function pdfEscape(s) {
  return String(s == null ? '' : s)
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)').trim();
}
function buildPdf(title, subtitle, lines) {
  // Royal Purple #4B0082 header, Lime #8FD400 accent.
  let content = '0.294 0 0.51 rg 0 742 595 100 re f\n';
  content += '0.561 0.831 0 rg 0 734 595 8 re f\n';
  let y = 806;
  const head = [[title, 24, true], [subtitle, 12, false]];
  content += '1 1 1 rg\n';
  for (const [text, size, bold] of head) {
    if (text) content += `BT /${bold ? 'F2' : 'F1'} ${size} Tf 50 ${y} Td (${pdfEscape(text)}) Tj ET\n`;
    y -= size + 12;
  }
  y = 706;
  content += '0.06 0.04 0.10 rg\n';
  for (const [text, size, bold] of lines) {
    if (y < 60) break;
    if (text) content += `BT /${bold ? 'F2' : 'F1'} ${size || 12} Tf 50 ${y} Td (${pdfEscape(text)}) Tj ET\n`;
    y -= (size || 12) + 9;
  }
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] ' +
      '/Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

// ---------- receipt (completed only — enforced by callers) ----------
function receiptData(t, user) {
  const from = bankById(t.from_bank_id); const to = bankById(t.to_bank_id);
  const verificationCode = crypto.createHmac('sha256', JWT_SECRET)
    .update([t.reference, t.amount, t.fee, t.total, t.completed_at || ''].join('|'))
    .digest('hex').slice(0, 16).toUpperCase();
  const isDemo = t.bank_mode === 'demo';
  const qrPayload = {
    type: 'wesal_receipt', reference: t.reference, status: t.status,
    bankReference: t.bank_reference || null, demo: isDemo,
    ...(isDemo ? { watermark: bank.DEMO_WATERMARK } : {}),
    amount: t.amount, fee: t.fee, total: t.total, currency: t.currency,
    fromBank: from ? from.name_ar : t.from_bank_id, toBank: to ? to.name_ar : t.to_bank_id,
    fromAccount: maskAccount(t.from_account), toAccount: maskAccount(t.to_account),
    beneficiaryName: t.beneficiary_name, completedAt: t.completed_at, verificationCode,
  };
  return {
    reference: t.reference, status: t.status,
    bankReference: t.bank_reference || null,
    sourceAccountId: t.source_account_id || null,
    bankMode: t.bank_mode || null, demo: isDemo,
    watermark: isDemo ? bank.DEMO_WATERMARK : null,
    customer: user ? { fullName: user.full_name, customerNumber: user.customer_number, mobile: user.mobile } : null,
    fromBankId: t.from_bank_id, fromBankName: qrPayload.fromBank,
    toBankId: t.to_bank_id, toBankName: qrPayload.toBank,
    fromAccountMasked: qrPayload.fromAccount, toAccountMasked: qrPayload.toAccount,
    beneficiaryName: t.beneficiary_name,
    amount: t.amount, fee: t.fee, total: t.total, currency: t.currency,
    createdAt: t.created_at, completedAt: t.completed_at,
    verificationCode, qrData: JSON.stringify(qrPayload),
  };
}
function buildReceiptPdf(t, user) {
  const r = receiptData(t, user);
  return buildPdf('WESAL', 'Official Transfer Receipt - demo prototype, no real money movement', [
    [`Reference: ${r.reference}`, 14, true],
    ...(r.bankReference ? [[`Bank Reference: ${r.bankReference}`, 12, true]] : []),
    ...(r.demo ? [[bank.DEMO_WATERMARK, 12, true]] : []),
    [`Status: Completed`, 12, true],
    [`Completed At: ${r.completedAt || '-'}`, 12, false],
    ['', 12, false],
    [`Customer: ${pdfEscape(user && user.full_name) || '(name on file)'}`, 12, false],
    [`Customer Number: ${(user && user.customer_number) || '-'}`, 12, false],
    ['', 12, false],
    [`From Bank: ${pdfEscape(r.fromBankName) || t.from_bank_id}`, 12, false],
    [`From Account: ${r.fromAccountMasked}`, 12, false],
    [`To Bank: ${pdfEscape(r.toBankName) || t.to_bank_id}`, 12, false],
    [`To Account: ${r.toAccountMasked}`, 12, false],
    [`Beneficiary: ${pdfEscape(t.beneficiary_name) || '(name on file)'}`, 12, false],
    ['', 12, false],
    [`Amount: ${t.amount.toFixed(2)} YER`, 14, true],
    [`Fee: ${t.fee.toFixed(2)} YER`, 12, false],
    [`Total: ${t.total.toFixed(2)} YER`, 14, true],
    ['', 12, false],
    [`Verification Code: ${r.verificationCode}`, 12, true],
    ['QR data is provided by the app (GET receipt) and encodes this reference + verification code.', 10, false],
    ['WESAL - from bank to bank, with ease (demo)', 10, false],
  ]);
}

// ---------- CSV / XLSX (minimal stored-zip OOXML) ----------
const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // spreadsheet formula injection guard
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const buildCsv = (headers, rows) =>
  Buffer.from('﻿' + [headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n', 'utf8');

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files) { // files: [{name, data:Buffer}]
  const chunks = []; const central = []; let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18); local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, f.data);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8); cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(f.data.length, 20); cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + f.data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}
const xmlEscape = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function buildXlsx(headers, rows) {
  const colName = (i) => { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
  const rowXml = (cells, rIdx) => `<row r="${rIdx + 1}">` + cells.map((c, i) => {
    const ref = `${colName(i)}${rIdx + 1}`;
    if (typeof c === 'number' && Number.isFinite(c)) return `<c r="${ref}"><v>${c}</v></c>`;
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(c)}</t></is></c>`;
  }).join('') + '</row>';
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${
    [headers, ...rows].map(rowXml).join('')}</sheetData></worksheet>`;
  return zipStore([
    { name: '[Content_Types].xml', data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`) },
    { name: '_rels/.rels', data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`) },
    { name: 'xl/workbook.xml', data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Transfers" sheetId="1" r:id="rId1"/></sheets></workbook>`) },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`) },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet) },
  ]);
}

// ---------- transfer status change (shared) ----------
const TRANSFER_LABELS = {
  submitted: 'تم استلام طلب التحويل', under_review: 'طلب التحويل قيد المراجعة',
  approved: 'تمت الموافقة على التحويل', executing: 'جارٍ تنفيذ التحويل',
  completed: 'اكتمل التحويل', rejected: 'تم رفض التحويل',
  failed: 'تعذّر تنفيذ التحويل', cancelled: 'تم إلغاء التحويل',
};
async function changeTransferStatus(t, next, actorType, actorId, actorName, note, ip) {
  const completedAt = next === 'completed' ? now() : t.completed_at;
  // On completion the bank issues its reference (demo: DEMO-xxxx via the
  // adapter). Live mode without a configured integration cannot fabricate
  // one — bank_reference stays null and the failure is audited.
  let bankReference = t.bank_reference || null;
  if (next === 'completed' && !bankReference) {
    try {
      const adapter = adapterFor(t.from_bank_id);
      const initiated = await adapter.withRetry(() => adapter.initiateTransfer({
        amount: t.amount, currency: t.currency, reference: t.reference,
        sourceAccountId: t.source_account_id || null,
      }));
      bankReference = initiated.bankReference || null;
    } catch (e) {
      audit(actorType, actorId, actorName, 'bank_reference_failed', t.reference,
        (e && e.code) || 'BANK_ERROR', ip, { bankId: t.from_bank_id });
    }
  }
  const bankMode = t.bank_mode || ensureBankSettings(t.from_bank_id).mode;
  // Atomic compare-and-swap on the expected current status: a concurrent
  // status change wins, this one gets 409 instead of silently overwriting.
  const cas = db.prepare(`UPDATE transfers SET status=?, status_reason=?, completed_at=?,
      bank_reference=?, bank_mode=?, updated_at=? WHERE id=? AND status=?`)
    .run(next, note || null, completedAt, bankReference, bankMode, now(), t.id, t.status);
  if (!cas.changes) {
    const e = new Error('تغيّرت حالة التحويل أثناء التنفيذ، حدّث الصفحة وحاول مرة أخرى');
    e.status = 409; e.expose = true; throw e;
  }
  db.prepare(`INSERT INTO transfer_status_history(transfer_id,from_status,to_status,actor_type,actor_id,actor_name,note,created_at)
              VALUES(?,?,?,?,?,?,?,?)`)
    .run(t.id, t.status, next, actorType, actorId == null ? null : String(actorId), actorName || null, note || null, now());
  const label = TRANSFER_LABELS[next] || next;
  notify('user', t.user_id, 'transfer_status', label,
    `${label} ${t.reference}: ${t.amount} ر.ي (${amountWords(t.amount)} ريال يمني) إلى ${t.beneficiary_name}. الرسوم: ${t.fee} ر.ي، الإجمالي: ${t.total} ر.ي (${amountWords(t.total)} ريال يمني).` +
    (next === 'completed' ? ' الإيصال الرسمي مع رمز QR متاح الآن.' : '') +
    (note ? ` ملاحظة: ${note}` : ''),
    t.id, { transferId: t.id, reference: t.reference, status: next });
  audit(actorType, actorId, actorName, 'transfer_status', t.reference, next, ip, { from: t.status, to: next });
  return db.prepare('SELECT * FROM transfers WHERE id=?').get(t.id);
}

// ---------- router ----------
const server = http.createServer(async (req, res) => {
  const ip = clientIp(req);
  try {
    const url = new URL(req.url, 'http://localhost');
    let pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;
    // Compatibility aliases: shipped apps use these spellings; canonical
    // routes below keep one implementation (fixes «المسار غير موجود»).
    pathname = pathname
      .replace(/^\/api\/admin\/fees(?=\/|$)/, '/api/admin/fee-rules')
      .replace(/^\/api\/admin\/broadcast$/, '/api/admin/broadcasts')
      .replace(/^\/api\/admin\/support-tickets(?=\/|$)/, '/api/admin/support/tickets')
      .replace(/^\/api\/user\/tickets(?=\/|$)/, '/api/user/support/tickets')
      .replace(/^\/api\/user\/security\/(sessions|change-password|logout-all)$/, '/api/user/$1')
      .replace(/^\/api\/user\/device-token$/, '/api/user/device-tokens')
      .replace(/^\/api\/user\/transfers\/quote$/, '/api/user/fee-quote')
      .replace(/(\/support\/tickets\/\d+)\/reply$/, '$1/messages');
    if (method === 'OPTIONS') { send(res, 204, {}); return; }
    const seg = pathname.split('/').filter(Boolean);

    // ===== public =====
    if (method === 'GET' && pathname === '/api/health') {
      // Minimal public shape only: no setupRequired (takeover signal), no
      // backup/push internals. Detailed health: GET /api/admin/health.
      return send(res, 200, { service: 'wesal-server', status: 'ok', version: VERSION });
    }
    if (method === 'GET' && pathname === '/api/public/config') {
      return send(res, 200, {
        appName: 'وصال', appNameEn: 'WESAL',
        slogan: 'من بنك إلى بنك.. بكل سهولة',
        whatsappUrl: WHATSAPP_URL, whatsappNumber: '+967776343410',
        currency: CURRENCY, currencies: [CURRENCY],
        banks: activeBanks().map(bankItem),
        maintenance: maintenance(), appVersion: appVersionInfo(),
        pushConfigured: fcm.configured(),
        demo: true,
      });
    }
    if (method === 'GET' && seg.length === 4 && seg[0] === 'api' && seg[1] === 'public' &&
        seg[2] === 'ads-media' && /^[A-Za-z0-9._-]+$/.test(seg[3])) {
      const filePath = path.join(DATA_DIR, 'ads-media', seg[3]);
      const stored = db.prepare('SELECT mime,data FROM ad_media WHERE name=?').get(seg[3]);
      if (!stored && !fs.existsSync(filePath)) return err(res, 404, 'الملف غير موجود');
      const ext = path.extname(seg[3]).toLowerCase();
      const mime = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
        '.mp4': 'video/mp4', '.webm': 'video/webm' }[ext] || 'application/octet-stream';
      let data = stored ? Buffer.from(stored.data) : fs.readFileSync(filePath);
      let outMime = (stored && stored.mime) || mime;
      if (outMime.startsWith('image/') && data.length > 250 * 1024) {
        const opt = await optimizeAdImage(data);
        if (opt) {
          data = opt; outMime = 'image/webp';
          try {
            db.prepare('INSERT OR REPLACE INTO ad_media(name,mime,data) VALUES(?,?,?)')
              .run(seg[3], outMime, data);
            fs.writeFileSync(filePath, data);
          } catch { /* serve optimized anyway */ }
        }
      }
      const etag = '"' + crypto.createHash('sha1').update(data).digest('hex') + '"';
      if (req.headers['if-none-match'] === etag) {
        res._wesalCode = 304; res.writeHead(304, { ETag: etag }); return res.end();
      }
      res._wesalCode = 200;
      res.writeHead(200, { 'Content-Type': outMime, 'Content-Length': data.length,
        'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=31536000, immutable', ETag: etag });
      return res.end(data);
    }
    if (method === 'GET' && pathname === '/api/public/banks') {
      return send(res, 200, { items: activeBanks().map(bankItem) });
    }
    if (method === 'GET' && pathname === '/api/public/faq') {
      const items = db.prepare('SELECT * FROM faqs WHERE is_active=1 ORDER BY sort_order, id').all()
        .map((f) => ({ id: f.id, question: f.question, answer: f.answer, sortOrder: f.sort_order }));
      return send(res, 200, { items });
    }
    if (method === 'GET' && pathname === '/api/public/ads') {
      const placement = url.searchParams.get('placement');
      const t = now();
      let rows = db.prepare(`SELECT * FROM ads WHERE is_active=1
        AND (starts_at IS NULL OR starts_at<=?) AND (ends_at IS NULL OR ends_at>=?)
        ORDER BY priority DESC, id ASC`).all(t, t);
      if (placement) rows = rows.filter((a) => a.placement === placement);
      return send(res, 200, { items: rows.map(adItem) });
    }
    if (method === 'POST' && (pathname === '/api/public/fee-quote' || pathname === '/api/user/fee-quote')) {
      const b = await readJson(req);
      const from = bankById(b.fromBankId); const to = bankById(b.toBankId);
      const amount = Number(b.amount);
      if (!from || !from.is_active || !to || !to.is_active) return err(res, 400, 'اختر البنك المرسل منه والبنك المستلم');
      if (!Number.isFinite(amount) || round2(amount) <= 0 || amount > 100000000) return err(res, 400, 'أدخل مبلغًا صحيحًا أكبر من صفر');
      const { fee, rule } = computeFee(from.id, to.id, round2(amount));
      return send(res, 200, {
        fromBankId: from.id, toBankId: to.id, amount: round2(amount),
        fee, total: round2(amount + fee), currency: CURRENCY,
        feeRuleId: rule ? rule.id : null,
      });
    }

    if (method === 'POST' && pathname === '/api/public/register') {
      if (maintenance().enabled) return err(res, 503, maintenance().message, { maintenance: true });
      if (rateLimited('register', ip, 20, 60 * 60 * 1000)) return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      const b = await readJson(req);
      const fullName = str(b.fullName, 100);
      const mobile = normalizeMobile(b.mobile);
      const username = str(b.username, 30);
      const password = typeof b.password === 'string' ? b.password : '';
      if (fullName.length < 3) return err(res, 400, 'أدخل الاسم الكامل');
      if (!mobile) return err(res, 400, 'رقم الجوال غير صحيح، أدخل رقمًا يمنيًا يبدأ بـ 7');
      if (!validUsername(username)) return err(res, 400, 'اسم المستخدم: 3-30 حرفًا (حروف وأرقام و _ . -)');
      if (!strongPassword(password)) return err(res, 400, STRONG_MSG);
      if (b.confirmPassword !== undefined && b.confirmPassword !== password) {
        return err(res, 400, 'كلمة المرور وتأكيدها غير متطابقتين');
      }
      if (db.prepare('SELECT id FROM users WHERE mobile=?').get(mobile)) return err(res, 409, 'رقم الجوال مسجل مسبقًا');
      if (db.prepare('SELECT id FROM users WHERE username=? COLLATE NOCASE').get(username)) return err(res, 409, 'اسم المستخدم مستخدم مسبقًا');
      const id = crypto.randomUUID();
      const uploadToken = crypto.randomBytes(32).toString('base64url');
      db.prepare(`INSERT INTO users(id,full_name,mobile,username,password_hash,status,upload_token_hash,created_at,updated_at)
                  VALUES(?,?,?,?,?,'pending',?,?,?)`)
        .run(id, fullName, mobile, username, hashPassword(password), sha256(uploadToken), now(), now());
      notify('admin', null, 'account_request', 'طلب فتح حساب جديد',
        `وصل طلب فتح حساب من ${fullName} (${mobile}) بانتظار رفع الهوية`, id);
      audit('public', id, fullName, 'register', username, 'ok', ip);
      return send(res, 201, {
        requestId: id, userId: id, status: 'pending', accountStatus: 'pending',
        username, whatsappUrl: WHATSAPP_URL, uploadToken,
      });
    }

    // POST /api/public/register/:requestId/id-document
    if (method === 'POST' && seg.length === 5 && seg[0] === 'api' && seg[1] === 'public' &&
        seg[2] === 'register' && seg[4] === 'id-document') {
      if (rateLimited('id-upload', ip, 30, 60 * 60 * 1000)) return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      let row = db.prepare('SELECT * FROM users WHERE id=?').get(seg[3]);
      if (!row) return err(res, 404, 'طلب التسجيل غير موجود');
      if (!['pending', 'verifying', 'needs_data'].includes(row.status)) {
        return err(res, 409, 'لا يمكن رفع الهوية لهذا الطلب في حالته الحالية', { accountStatus: row.status });
      }
      if (!uploadTokenOk(row, req)) {
        return err(res, 401, 'رمز رفع الهوية غير صحيح، سجّل الدخول من جديد', { code: 'UPLOAD_TOKEN_INVALID' });
      }
      const docType = String(req.headers['x-doc-type'] || '');
      if (!['id_front', 'id_back', 'id_card', 'passport'].includes(docType)) {
        return err(res, 400, 'حدد وجه الهوية: الوجه الأمامي أو الوجه الخلفي');
      }
      const buf = await readBody(req, MAX_DOC_BYTES);
      // Re-read after body parse: status/token may have changed mid-upload.
      row = db.prepare('SELECT * FROM users WHERE id=?').get(seg[3]);
      if (!row) return err(res, 404, 'طلب التسجيل غير موجود');
      if (!['pending', 'verifying', 'needs_data'].includes(row.status)) {
        return err(res, 409, 'لا يمكن رفع الهوية لهذا الطلب في حالته الحالية', { accountStatus: row.status });
      }
      if (!uploadTokenOk(row, req)) {
        return err(res, 401, 'رمز رفع الهوية غير صحيح، سجّل الدخول من جديد', { code: 'UPLOAD_TOKEN_INVALID' });
      }
      if (!buf.length) return err(res, 400, 'لم يتم استلام صورة الوثيقة');
      const img = sniffImage(buf);
      if (!img) return err(res, 400, 'الصورة غير صالحة، ارفع صورة JPEG أو PNG أو WebP');
      // Bytes stored in DB (protected: served only to authorized employees,
      // carried by B2 snapshot across redeploys — never ephemeral disk).
      for (const old of db.prepare('SELECT id,file_path FROM documents WHERE user_id=? AND doc_type=?').all(row.id, docType)) {
        try { if (old.file_path) fs.rmSync(old.file_path, { force: true }); } catch { /* ignore */ }
        db.prepare('DELETE FROM documents WHERE id=?').run(old.id);
      }
      db.prepare('INSERT INTO documents(user_id,doc_type,file_path,mime,size,data,created_at) VALUES(?,?,NULL,?,?,?,?)')
        .run(row.id, docType, img.mime, buf.length, buf, now());
      const sides = docSides(row.id);
      const complete = sides.hasDocument;
      if (complete) {
        db.prepare("UPDATE users SET status='verifying', status_reason=NULL, updated_at=? WHERE id=?").run(now(), row.id);
        notify('admin', null, 'id_uploaded', 'وثيقة هوية جاهزة للمراجعة',
          `رفع ${row.full_name} (${row.mobile}) وجهي الهوية، الطلب قيد التحقق`, row.id);
      }
      audit('public', row.id, row.full_name, 'id_document_upload', docType, 'ok', ip, sides);
      const freshStatus = complete ? 'verifying' : row.status;
      return send(res, 200, {
        ok: true, status: freshStatus, accountStatus: freshStatus, ...sides,
        message: complete ? 'تم استلام وجهي الهوية، طلبك قيد التحقق'
          : (sides.hasFront ? 'تم استلام الوجه الأمامي، ارفع الوجه الخلفي لإكمال الطلب'
                            : 'تم استلام الوجه الخلفي، ارفع الوجه الأمامي لإكمال الطلب'),
        whatsappUrl: WHATSAPP_URL,
      });
    }

    if (method === 'GET' && seg.length === 5 && seg[0] === 'api' && seg[1] === 'public' &&
        seg[2] === 'register' && seg[4] === 'status') {
      const row = db.prepare('SELECT * FROM users WHERE id=?').get(seg[3]);
      if (!row) return err(res, 404, 'طلب التسجيل غير موجود');
      const out = {
        status: row.status, accountStatus: row.status,
        statusReason: row.status_reason || null, whatsappUrl: WHATSAPP_URL,
        ...docSides(row.id),
        ...phoneVerificationState(row),
      };
      return send(res, 200, out); // no customerNumber on unauthenticated status
    }

    // POST /api/public/register/:requestId/phone-verification/verify {code}
    if (method === 'POST' && seg.length === 6 && seg[0] === 'api' && seg[1] === 'public' &&
        seg[2] === 'register' && seg[4] === 'phone-verification' && seg[5] === 'verify') {
      if (rateLimited('phone-verify', ip + ':' + seg[3], 30, 15 * 60 * 1000)) {
        return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      }
      const row = db.prepare('SELECT * FROM users WHERE id=?').get(seg[3]);
      if (!row) return err(res, 404, 'طلب التسجيل غير موجود');
      if (row.phone_verified) {
        return err(res, 409, 'رقم جوالك موثّق مسبقًا', { phoneVerified: true, phoneVerificationPending: false });
      }
      const b = await readJson(req);
      const code = str(b.code || b.verificationCode, 16);
      if (!/^\d{6}$/.test(code)) return err(res, 400, 'أدخل كود التحقق المكوّن من 6 أرقام');
      const rec = db.prepare(`SELECT * FROM activation_codes
                              WHERE user_id=? AND purpose='phone_verification'
                                AND used_at IS NULL AND revoked_at IS NULL
                              ORDER BY id DESC LIMIT 1`).get(row.id);
      if (!rec) return err(res, 400, 'لا يوجد كود تحقق فعّال، اطلب إعادة الإرسال');
      if (rec.expires_at < Date.now()) {
        return err(res, 410, 'انتهت صلاحية كود التحقق، اطلب إعادة الإرسال');
      }
      if (rec.attempts >= PHONE_VERIFY_MAX_ATTEMPTS) {
        return err(res, 429, 'تجاوزت عدد محاولات التحقق، اطلب كودًا جديدًا');
      }
      if (!verifyPassword(code, rec.code_hash)) {
        db.prepare('UPDATE activation_codes SET attempts=attempts+1 WHERE id=?').run(rec.id);
        audit('public', row.id, row.full_name, 'phone_verification_verify', row.username, 'bad_code', ip,
          { attempts: rec.attempts + 1 });
        return err(res, 401, 'كود التحقق غير صحيح',
          { attemptsRemaining: Math.max(0, PHONE_VERIFY_MAX_ATTEMPTS - (rec.attempts + 1)) });
      }
      db.prepare('UPDATE activation_codes SET used_at=? WHERE id=?').run(now(), rec.id);
      db.prepare('UPDATE users SET phone_verified=1, updated_at=? WHERE id=?').run(now(), row.id);
      notify('admin', null, 'phone_verified', 'تم التحقق من رقم الجوال',
        `تحقق ${row.full_name} (${row.mobile}) من رقم جواله، بانتظار تفعيل الحساب`, row.id);
      audit('public', row.id, row.full_name, 'phone_verification_verify', row.username, 'ok', ip);
      return send(res, 200, {
        ok: true, phoneVerified: true, phoneVerificationPending: false,
        message: 'تم التحقق من رقمك، انتظر تفعيل حسابك',
      });
    }

    // POST /api/public/register/:requestId/phone-verification/resend
    // No code is returned here: the admin regenerates and sends it via WhatsApp.
    if (method === 'POST' && seg.length === 6 && seg[0] === 'api' && seg[1] === 'public' &&
        seg[2] === 'register' && seg[4] === 'phone-verification' && seg[5] === 'resend') {
      const row = db.prepare('SELECT * FROM users WHERE id=?').get(seg[3]);
      if (!row) return err(res, 404, 'طلب التسجيل غير موجود');
      if (row.phone_verified) {
        return err(res, 409, 'رقم جوالك موثّق مسبقًا', { phoneVerified: true, phoneVerificationPending: false });
      }
      if (rateLimited('phone-resend', row.id, 3, 60 * 60 * 1000)) {
        return err(res, 429, 'طلبت إعادة الإرسال كثيرًا، حاول بعد ساعة');
      }
      notify('admin', null, 'phone_verification_resend', 'طلب إعادة إرسال كود التحقق',
        `طلب ${row.full_name} (${row.mobile}) إعادة إرسال كود التحقق من رقم الجوال`, row.id);
      audit('public', row.id, row.full_name, 'phone_verification_resend', row.username, 'ok', ip);
      return send(res, 200, {
        ok: true, phoneVerified: false,
        message: 'تم إرسال طلبك إلى الإدارة، سيصلك كود تحقق جديد عبر واتساب قريبًا',
      });
    }

    if (method === 'POST' && pathname === '/api/public/activate') {
      const b = await readJson(req);
      const identifier = str(b.identifier || b.username || b.mobile, 64);
      const code = str(b.activationCode || b.code, 16);
      if (!identifier || !code) return err(res, 400, 'أدخل اسم المستخدم أو الجوال ورمز التفعيل');
      if (rateLimited('activate', ip + ':' + identifier.toLowerCase(), 20, 15 * 60 * 1000)) {
        return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      }
      const mobile = normalizeMobile(identifier);
      const row = mobile
        ? db.prepare('SELECT * FROM users WHERE mobile=?').get(mobile)
        : db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(identifier);
      if (!row || row.status !== 'approved') return err(res, 404, 'لا يوجد حساب معتمد لهذا المستخدم');
      if (row.activated) return err(res, 409, 'الحساب مفعّل مسبقًا، سجّل الدخول');
      const rec = db.prepare(`SELECT * FROM activation_codes
                              WHERE user_id=? AND purpose='account_activation'
                                AND used_at IS NULL AND revoked_at IS NULL
                              ORDER BY id DESC LIMIT 1`).get(row.id);
      if (!rec || rec.expires_at < Date.now()) {
        return err(res, 410, 'انتهت صلاحية رمز التفعيل، تواصل مع الإدارة لإصدار رمز جديد');
      }
      if (rec.attempts >= ACTIVATION_MAX_ATTEMPTS) {
        return err(res, 429, 'تجاوزت عدد محاولات التفعيل، تواصل مع الإدارة لإصدار رمز جديد');
      }
      if (!verifyPassword(code, rec.code_hash)) {
        db.prepare('UPDATE activation_codes SET attempts=attempts+1 WHERE id=?').run(rec.id);
        audit('public', row.id, row.full_name, 'activate', row.username, 'bad_code', ip);
        return err(res, 401, 'رمز التفعيل غير صحيح');
      }
      db.prepare('UPDATE activation_codes SET used_at=? WHERE id=?').run(now(), rec.id);
      db.prepare(`UPDATE users SET activated=1, failed_logins=0, locked_until=0, updated_at=? WHERE id=?`).run(now(), row.id);
      notify('user', row.id, 'activated', 'تم تفعيل حسابك',
        `مرحبًا ${row.full_name}، تم تفعيل حسابك في وصال. رقم العميل: ${row.customer_number}`, row.id);
      audit('public', row.id, row.full_name, 'activate', row.username, 'ok', ip);
      return send(res, 200, { ok: true });
    }


    // POST /api/public/forgot-password {identifier} — request only; admin
    // sends the 6-digit code via WhatsApp. Generic response (no enumeration).
    if (method === 'POST' && pathname === '/api/public/forgot-password') {
      const b = await readJson(req);
      const identifier = normDigits(str(b.identifier || b.username || b.mobile, 64)).trim();
      if (!identifier) return err(res, 400, 'أدخل اسم المستخدم أو رقم الجوال');
      if (rateLimited('forgot', ip + ':' + identifier.toLowerCase(), 10, 15 * 60 * 1000)) {
        return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      }
      const mobile = normalizeMobile(identifier);
      const row = mobile
        ? db.prepare('SELECT * FROM users WHERE mobile=?').get(mobile)
        : db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(identifier);
      // Register for ANY existing account, whatever its status: dropping
      // the request for non-approved customers (needs_data/pending) left
      // them told "sent" with nothing in the admin app. Whether to issue
      // the code is the admin's decision, not a reason to drop silently.
      if (row) {
        db.prepare('UPDATE users SET password_reset_requested_at=?, updated_at=? WHERE id=?')
          .run(now(), now(), row.id);
        notify('admin', null, 'password_reset_request', 'طلب استعادة كلمة المرور',
          `طلب ${row.full_name} (${row.mobile}) استعادة كلمة المرور، أرسل له كود التأكيد عبر واتساب`, row.id);
        audit('public', row.id, row.full_name, 'password_reset_request', row.username, 'ok', ip);
      }
      return send(res, 200, { ok: true,
        message: 'تم إرسال طلبك إلى الإدارة، سيصلك كود تأكيد من 6 أرقام عبر واتساب' });
    }

    // POST /api/public/forgot-password/reset {identifier, code, newPassword}
    if (method === 'POST' && pathname === '/api/public/forgot-password/reset') {
      const b = await readJson(req);
      const identifier = normDigits(str(b.identifier || b.username || b.mobile, 64)).trim();
      const code = normDigits(str(b.code, 16)).replace(/\D/g, '');
      const password = typeof b.newPassword === 'string' ? b.newPassword : '';
      if (!identifier || !/^\d{6}$/.test(code)) return err(res, 400, 'أدخل كود التأكيد المكوّن من 6 أرقام');
      if (!strongPassword(password)) return err(res, 400, STRONG_MSG);
      if (rateLimited('forgot-reset', ip + ':' + identifier.toLowerCase(), 20, 15 * 60 * 1000)) {
        return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      }
      const mobile = normalizeMobile(identifier);
      const row = mobile
        ? db.prepare('SELECT * FROM users WHERE mobile=?').get(mobile)
        : db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(identifier);
      if (!row) return err(res, 401, 'كود التأكيد غير صحيح');
      const rec = db.prepare(`SELECT * FROM activation_codes
                              WHERE user_id=? AND purpose='password_reset'
                                AND used_at IS NULL AND revoked_at IS NULL
                              ORDER BY id DESC LIMIT 1`).get(row.id);
      if (!rec) return err(res, 400, 'لا يوجد كود تأكيد فعّال، اطلب الاستعادة من جديد');
      if (rec.expires_at < Date.now()) return err(res, 410, 'انتهت صلاحية كود التأكيد، اطلب الاستعادة من جديد');
      if (rec.attempts >= PHONE_VERIFY_MAX_ATTEMPTS) {
        return err(res, 429, 'تجاوزت عدد المحاولات، اطلب كودًا جديدًا');
      }
      if (!verifyPassword(code, rec.code_hash)) {
        db.prepare('UPDATE activation_codes SET attempts=attempts+1 WHERE id=?').run(rec.id);
        audit('public', row.id, row.full_name, 'password_reset_verify', row.username, 'bad_code', ip,
          { attempts: rec.attempts + 1 });
        return err(res, 401, 'كود التأكيد غير صحيح',
          { attemptsRemaining: Math.max(0, PHONE_VERIFY_MAX_ATTEMPTS - (rec.attempts + 1)) });
      }
      db.prepare('UPDATE activation_codes SET used_at=? WHERE id=?').run(now(), rec.id);
      db.prepare(`UPDATE users SET password_hash=?, password_reset_requested_at=NULL,
                  failed_logins=0, locked_until=0, updated_at=? WHERE id=?`)
        .run(hashPassword(password), now(), row.id);
      revokeAllSessions('user', row.id);
      db.prepare('DELETE FROM device_tokens WHERE user_id=?').run(row.id);
      notify('user', row.id, 'password_reset', 'تم تغيير كلمة المرور',
        'تم تعيين كلمة مرور جديدة لحسابك في وصال، سجّل الدخول بها.', row.id);
      audit('public', row.id, row.full_name, 'password_reset', row.username, 'ok', ip);
      return send(res, 200, { ok: true, message: 'تم تعيين كلمة المرور الجديدة، سجّل الدخول' });
    }

    if (method === 'POST' && pathname === '/api/public/login') {
      const b = await readJson(req);
      const identifier = str(b.identifier || b.username || b.mobile, 64);
      const password = typeof b.password === 'string' ? b.password : '';
      if (!identifier || !password) return err(res, 400, 'أدخل اسم المستخدم أو الجوال وكلمة المرور');
      if (rateLimited('user-login', ip + ':' + identifier.toLowerCase(), 30, 15 * 60 * 1000)) {
        return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      }
      const mobile = normalizeMobile(identifier);
      const row = mobile
        ? db.prepare('SELECT * FROM users WHERE mobile=?').get(mobile)
        : db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(identifier);
      if (row && isLocked(row)) {
        return err(res, 429, 'تم قفل الحساب مؤقتًا بسبب محاولات فاشلة، حاول بعد 15 دقيقة',
          { retryAfterSeconds: lockSeconds(row) });
      }
      if (!row || !verifyPassword(password, row.password_hash)) {
        if (row) registerFailedLogin('users', row.id);
        audit('public', row ? row.id : null, null, 'user_login', identifier, 'bad_credentials', ip);
        return err(res, 401, 'اسم المستخدم أو الجوال أو كلمة المرور غير صحيحة');
      }
      db.prepare('UPDATE users SET failed_logins=0, locked_until=0 WHERE id=?').run(row.id);
      const statusMessages = {
        pending: 'طلبك بانتظار رفع الهوية والمراجعة',
        verifying: 'طلبك قيد التحقق والمراجعة',
        needs_data: 'نحتاج بيانات إضافية لإكمال مراجعة حسابك',
        rejected: 'تم رفض طلب فتح الحساب، تواصل مع الإدارة',
        suspended: 'حسابك موقوف مؤقتًا، تواصل مع الإدارة',
      };
      if (row.status !== 'approved') {
        const extra = {
          accountStatus: row.status, status: row.status, statusReason: row.status_reason || null,
          requestId: row.id, whatsappUrl: WHATSAPP_URL, user: publicUser(row),
        };
        // Correct password + still needs ID upload: re-issue the scoped
        // upload token so existing customers can upload after app update.
        if (['pending', 'verifying', 'needs_data'].includes(row.status)) {
          extra.uploadToken = issueUploadToken(row.id);
        }
        return err(res, 403, statusMessages[row.status] || 'طلبك قيد المراجعة', extra);
      }
      if (!row.activated) {
        return err(res, 403, 'حسابك معتمد، فعّله أولًا برمز التفعيل المرسل إليك', {
          needsActivation: true, accountStatus: row.status,
          customerNumber: row.customer_number, whatsappUrl: WHATSAPP_URL,
        });
      }
      const sess = createSession('user', row.id, req, b, USER_SESSION_TTL_MS, row.token_version); const sid = sess.id;
      db.prepare('UPDATE users SET last_login_at=? WHERE id=?').run(now(), row.id);
      const fresh = db.prepare('SELECT * FROM users WHERE id=?').get(row.id);
      audit('user', row.id, row.full_name, 'user_login', row.username, 'ok', ip);
      return send(res, 200, {
        token: signJwt({ sub: row.id, role: 'user', tv: row.token_version, sid }, USER_SESSION_TTL_MS / 1000),
        sessionId: sid, refreshToken: sess.refreshToken, user: publicUser(fresh),
      });
    }

    // ===== user (role=user, approved+activated) =====
    if (seg[0] === 'api' && seg[1] === 'user' && pathname !== '/api/user/fee-quote' &&
        pathname !== '/api/user/auth/refresh') {
      const user = authUser(req);
      if (!user) return err(res, 401, 'غير مصرح، سجّل الدخول أولًا');

      if (method === 'GET' && pathname === '/api/user/me') {
        return send(res, 200, { user: publicUser(user), ...publicUser(user) });
      }
      if (method === 'POST' && pathname === '/api/user/logout') {
        revokeSession(user._sid);
        db.prepare('DELETE FROM device_tokens WHERE user_id=?').run(user.id);
        audit('user', user.id, user.full_name, 'logout', user.username, 'ok', ip);
        return send(res, 200, { ok: true });
      }
      if (method === 'POST' && pathname === '/api/user/logout-all') {
        const revoked = revokeAllSessions('user', user.id);
        db.prepare('DELETE FROM device_tokens WHERE user_id=?').run(user.id);
        db.prepare('UPDATE users SET token_version=token_version+1 WHERE id=?').run(user.id);
        audit('user', user.id, user.full_name, 'logout_all', user.username, 'ok', ip, { revoked });
        return send(res, 200, { ok: true, revoked });
      }
      if (method === 'GET' && pathname === '/api/user/sessions') {
        const items = db.prepare(`SELECT * FROM sessions WHERE principal_type='user' AND principal_id=?
                                  AND revoked_at IS NULL AND expires_at>? ORDER BY last_seen_at DESC`)
          .all(user.id, Date.now()).map((s) => sessionItem(s, user._sid));
        return send(res, 200, { items, lastLoginAt: user.last_login_at || null });
      }
      if (method === 'DELETE' && seg.length === 4 && seg[2] === 'sessions') {
        const s = db.prepare("SELECT * FROM sessions WHERE id=? AND principal_type='user' AND principal_id=?")
          .get(seg[3], user.id);
        if (!s) return err(res, 404, 'الجلسة غير موجودة');
        revokeSession(s.id);
        audit('user', user.id, user.full_name, 'session_revoke', s.id, 'ok', ip);
        return send(res, 200, { ok: true });
      }
      if (method === 'POST' && pathname === '/api/user/change-password') {
        const b = await readJson(req);
        const current = typeof b.currentPassword === 'string' ? b.currentPassword : '';
        const next = typeof b.newPassword === 'string' ? b.newPassword : '';
        if (!verifyPassword(current, user.password_hash)) return err(res, 401, 'كلمة المرور الحالية غير صحيحة');
        if (!strongPassword(next)) return err(res, 400, STRONG_MSG);
        if (b.confirmPassword !== undefined && b.confirmPassword !== next) return err(res, 400, 'كلمة المرور الجديدة وتأكيدها غير متطابقتين');
        db.prepare('UPDATE users SET password_hash=?, updated_at=? WHERE id=?').run(hashPassword(next), now(), user.id);
        const revoked = revokeAllSessions('user', user.id, user._sid);
        notify('user', user.id, 'security', 'تم تغيير كلمة المرور', 'تم تغيير كلمة مرور حسابك وتسجيل خروج الأجهزة الأخرى.', user.id);
        audit('user', user.id, user.full_name, 'change_password', user.username, 'ok', ip, { revoked });
        return send(res, 200, { ok: true, revokedOtherSessions: revoked });
      }
      if (method === 'POST' && pathname === '/api/user/device-tokens') {
        const b = await readJson(req);
        const token = str(b.token, 512);
        if (token.length < 10) return err(res, 400, 'رمز الجهاز غير صحيح');
        db.prepare(`INSERT INTO device_tokens(user_id,token,platform,device_id,created_at,updated_at)
                    VALUES(?,?,?,?,?,?) ON CONFLICT(token) DO UPDATE SET user_id=excluded.user_id,
                    platform=excluded.platform, device_id=excluded.device_id, updated_at=excluded.updated_at`)
          .run(user.id, token, str(b.platform, 64) || null, str(b.deviceId, 128) || null, now(), now());
        return send(res, 200, { ok: true, pushConfigured: fcm.configured() });
      }
      if (method === 'DELETE' && pathname === '/api/user/device-tokens') {
        const b = await readJson(req);
        db.prepare('DELETE FROM device_tokens WHERE user_id=? AND token=?').run(user.id, str(b.token, 512));
        return send(res, 200, { ok: true });
      }

      if (method === 'GET' && pathname === '/api/user/notifications') {
        const items = db.prepare("SELECT * FROM notifications WHERE audience='user' AND user_id=? ORDER BY id DESC LIMIT 200")
          .all(user.id).map(notificationItem);
        return send(res, 200, { items, unread: items.filter((i) => !i.read).length });
      }
      if (method === 'POST' && pathname === '/api/user/notifications/read') {
        const b = await readJson(req);
        if (Array.isArray(b.ids) && b.ids.length) {
          const ids = b.ids.slice(0, 200).map((n) => parseInt(n, 10) || 0);
          db.prepare(`UPDATE notifications SET is_read=1 WHERE audience='user' AND user_id=? AND id IN (${ids.map(() => '?').join(',')})`)
            .run(user.id, ...ids);
        } else {
          db.prepare("UPDATE notifications SET is_read=1 WHERE audience='user' AND user_id=?").run(user.id);
        }
        return send(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/user/transfers') {
        if (maintenance().enabled) return err(res, 503, maintenance().message, { maintenance: true });
        if (rateLimited('transfer', user.id, 60, 60 * 60 * 1000)) return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
        const b = await readJson(req);
        if (bank.containsSecretField(b)) return err(res, 400, bank.SECRET_FIELD_MSG);
        const idempotencyKey = str(req.headers['idempotency-key'] || b.idempotencyKey || b.clientRequestId, 128) || null;
        // Optional linked source account: must be the customer's own and
        // status=linked; fromBank/fromAccount may then be derived from it.
        let sourceAccount = null;
        const sourceAccountId = b.sourceAccountId != null ? parseInt(b.sourceAccountId, 10)
          : (b.sourceBankAccountId != null ? parseInt(b.sourceBankAccountId, 10) : null);
        if (sourceAccountId != null) {
          sourceAccount = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(sourceAccountId || 0);
          if (!sourceAccount || sourceAccount.user_id !== user.id) {
            return err(res, 400, 'الحساب البنكي المرتبط غير موجود أو لا يخصك');
          }
          sourceAccount = expireBankAccountIfNeeded(sourceAccount, ip);
          if (sourceAccount.status !== 'linked') {
            return err(res, 400, 'الحساب البنكي المرتبط غير مفعّل للتحويل، أكمل ربطه أولًا',
              { bankAccountStatus: sourceAccount.status });
          }
        }
        const fromBank = bankById(bank.normalizeBankId(b.fromBankId || (sourceAccount && sourceAccount.bank_id)));
        const toBank = bankById(bank.normalizeBankId(b.toBankId));
        if (!fromBank || !fromBank.is_active || !toBank || !toBank.is_active) {
          return err(res, 400, 'اختر البنك المرسل منه والبنك المستلم');
        }
        if (sourceAccount && sourceAccount.bank_id !== fromBank.id) {
          return err(res, 400, 'الحساب المرتبط لا ينتمي إلى البنك المرسل منه');
        }
        if (fromBank.id === toBank.id) return err(res, 400, 'يجب أن يكون البنك المستلم مختلفًا عن البنك المرسل منه');
        let fromAccount = str(b.fromAccount, 34);
        if (!fromAccount && sourceAccount) {
          try { fromAccount = bank.decryptText(sourceAccount.account_enc, DATA_KEY); }
          catch { return err(res, 500, 'تعذّر قراءة الحساب المرتبط، تواصل مع الدعم'); }
        }
        const toAccount = str(b.toAccount, 34);
        // Simplified wizard: bank+account -> bank+account + amount only.
        // Holder names are optional; sender name comes from the profile.
        const beneficiaryName = str(b.beneficiaryName, 100);
        const fromHolderName = str(b.fromHolderName, 100) ||
          (sourceAccount ? sourceAccount.holder_name : null) || user.full_name;
        // Account numbers optional for now (owner: bank -> bank + amount only);
        // validate format only when provided.
        const accountRe = /^[A-Za-z0-9][A-Za-z0-9\-]{3,33}$/;
        if (fromAccount && !accountRe.test(fromAccount)) return err(res, 400, 'رقم حسابك غير صحيح');
        if (toAccount && !accountRe.test(toAccount)) return err(res, 400, 'رقم حساب المستفيد غير صحيح');
        const amount = Number(b.amount);
        if (!Number.isFinite(amount) || round2(amount) <= 0 || amount > 100000000) return err(res, 400, 'أدخل مبلغًا صحيحًا أكبر من صفر');
        if (b.currency !== undefined && String(b.currency).toUpperCase() !== CURRENCY) {
          return err(res, 400, 'العملة المدعومة هي الريال اليمني فقط (YER)');
        }
        const note = str(b.note, 500) || null;
        const amt = round2(amount);
        // Bank-side validation (limits/maintenance) via the adapter layer.
        try {
          await adapterFor(fromBank.id).validateTransfer({
            amount: amt, currency: CURRENCY, sourceAccountId: sourceAccount ? sourceAccount.id : null,
          });
        } catch (e) {
          const mapped = bank.mapBankError(e);
          // Live mode not configured must not block the existing demo flow
          // for transfers without a linked account; with one, it must.
          if (sourceAccount || mapped.code !== 'BANK_NOT_CONFIGURED') {
            return err(res, mapped.status === 503 && mapped.code === 'BANK_NOT_CONFIGURED' ? 503 : 400,
              mapped.code === 'BANK_NOT_CONFIGURED' ? 'ربط هذا البنك غير مهيأ بعد' : mapped.message,
              { code: mapped.code });
          }
        }
        const payloadHash = sha256(JSON.stringify(sourceAccount
          ? [fromBank.id, toBank.id, fromAccount, toAccount, beneficiaryName, amt, note, sourceAccount.id]
          : [fromBank.id, toBank.id, fromAccount, toAccount, beneficiaryName, amt, note]));
        if (idempotencyKey) {
          const existing = db.prepare('SELECT * FROM transfers WHERE user_id=? AND idempotency_key=?')
            .get(user.id, idempotencyKey);
          if (existing) {
            if (existing.payload_hash !== payloadHash) {
              return err(res, 409, 'مفتاح عدم التكرار مستخدم لطلب مختلف', { reference: existing.reference });
            }
            return send(res, 200, { ...transferItem(existing, { history: true }), idempotentReplay: true });
          }
        }
        const { fee, rule, snapshot } = computeFee(fromBank.id, toBank.id, amt);
        const total = round2(amt + fee);
        const reference = newReference();
        const bankMode = sourceAccount ? sourceAccount.mode : ensureBankSettings(fromBank.id).mode;
        const info = db.prepare(`INSERT INTO transfers(reference,user_id,from_bank_id,to_bank_id,from_account,to_account,
            from_holder_name,beneficiary_name,amount,currency,fee,total,fee_rule_id,fee_snapshot,note,status,
            idempotency_key,payload_hash,source_account_id,bank_mode,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,'YER',?,?,?,?,?,'submitted',?,?,?,?,?,?)`)
          .run(reference, user.id, fromBank.id, toBank.id, fromAccount, toAccount, fromHolderName,
            beneficiaryName, amt, fee, total, rule ? rule.id : null,
            snapshot ? JSON.stringify(snapshot) : null, note, idempotencyKey, payloadHash,
            sourceAccount ? sourceAccount.id : null, bankMode, now(), now());
        const t = db.prepare('SELECT * FROM transfers WHERE id=?').get(info.lastInsertRowid);
        db.prepare(`INSERT INTO transfer_status_history(transfer_id,from_status,to_status,actor_type,actor_id,actor_name,created_at)
                    VALUES(?,NULL,'submitted','user',?,?,?)`).run(t.id, user.id, user.full_name, now());
        notify('user', user.id, 'transfer_status', TRANSFER_LABELS.submitted,
          `${TRANSFER_LABELS.submitted} ${reference}: ${amt} YER من ${fromBank.name_ar} إلى ${toBank.name_ar}. الرسوم: ${fee} YER، الإجمالي: ${total} YER.`,
          t.id, { transferId: t.id, reference, status: 'submitted' });
        notify('admin', null, 'transfer', 'طلب تحويل جديد',
          `طلب تحويل ${reference} من ${user.full_name}: ${amt} YER من ${fromBank.name_ar} إلى ${toBank.name_ar}`, t.id);
        audit('user', user.id, user.full_name, 'transfer_create', reference, 'ok', ip, { amount: amt, fee });
        return send(res, 201, transferItem(t, { history: true }));
      }
      if (method === 'GET' && pathname === '/api/user/transfers') {
        const status = url.searchParams.get('status');
        const q = (url.searchParams.get('q') || url.searchParams.get('search') || '').trim();
        const fromDate = url.searchParams.get('from'); const toDate = url.searchParams.get('to');
        let rows = db.prepare('SELECT * FROM transfers WHERE user_id=? ORDER BY id DESC LIMIT 500').all(user.id);
        if (status && status !== 'all') rows = rows.filter((t) => t.status === status);
        if (q) rows = rows.filter((t) => t.reference.toLowerCase().includes(q.toLowerCase()) ||
          t.beneficiary_name.includes(q) || t.to_account.includes(q));
        if (fromDate) rows = rows.filter((t) => t.created_at >= fromDate);
        if (toDate) rows = rows.filter((t) => t.created_at <= toDate + 'T23:59:59.999Z');
        return send(res, 200, { items: rows.slice(0, 200).map((t) => transferItem(t)) });
      }
      if (seg.length >= 4 && seg[2] === 'transfers') {
        const t = db.prepare('SELECT * FROM transfers WHERE id=? AND user_id=?').get(parseInt(seg[3], 10) || 0, user.id);
        if (!t) return err(res, 404, 'التحويل غير موجود');
        if (method === 'GET' && seg.length === 4) return send(res, 200, transferItem(t, { history: true }));
        if (method === 'POST' && seg.length === 5 && seg[4] === 'cancel') {
          if (!['submitted', 'under_review'].includes(t.status)) {
            return err(res, 409, 'لا يمكن إلغاء التحويل في حالته الحالية', { status: t.status });
          }
          const updated = await changeTransferStatus(t, 'cancelled', 'user', user.id, user.full_name, 'ألغاه العميل', ip);
          return send(res, 200, transferItem(updated, { history: true }));
        }
        if (method === 'GET' && seg.length === 5 && (seg[4] === 'receipt' || seg[4] === 'receipt.pdf' || seg[4] === 'voucher.pdf')) {
          if (t.status !== 'completed') {
            return err(res, 409, 'الإيصال الرسمي متاح فقط بعد اكتمال التحويل', {
              status: t.status, receiptAvailable: false,
            });
          }
          if (seg[4] === 'receipt') return send(res, 200, receiptData(t, user));
          return sendFile(res, 200, buildReceiptPdf(t, user), 'application/pdf', `wesal-receipt-${t.reference}.pdf`);
        }
      }

      // support (user)
      if (method === 'POST' && pathname === '/api/user/support/tickets') {
        const b = await readJson(req);
        const subject = str(b.subject, 200); const body = str(b.body || b.message, 4000);
        if (subject.length < 3 || body.length < 3) return err(res, 400, 'أدخل موضوع التذكرة وتفاصيلها');
        const info = db.prepare(`INSERT INTO support_tickets(user_id,subject,category,status,created_at,updated_at)
                                 VALUES(?,?,?,'open',?,?)`)
          .run(user.id, subject, str(b.category, 64) || 'general', now(), now());
        db.prepare(`INSERT INTO support_messages(ticket_id,sender_type,sender_id,sender_name,body,created_at)
                    VALUES(?,'user',?,?,?,?)`).run(info.lastInsertRowid, user.id, user.full_name, body, now());
        notify('admin', null, 'support_ticket', 'تذكرة دعم جديدة', `${user.full_name}: ${subject}`, info.lastInsertRowid);
        audit('user', user.id, user.full_name, 'support_ticket_create', String(info.lastInsertRowid), 'ok', ip);
        const ticket = db.prepare('SELECT * FROM support_tickets WHERE id=?').get(info.lastInsertRowid);
        return send(res, 201, ticketItem(ticket, true));
      }
      if (method === 'GET' && pathname === '/api/user/support/tickets') {
        const items = db.prepare('SELECT * FROM support_tickets WHERE user_id=? ORDER BY id DESC LIMIT 200')
          .all(user.id).map((t) => ticketItem(t, false));
        return send(res, 200, { items });
      }
      if (seg.length >= 5 && seg[2] === 'support' && seg[3] === 'tickets') {
        const ticket = db.prepare('SELECT * FROM support_tickets WHERE id=? AND user_id=?')
          .get(parseInt(seg[4], 10) || 0, user.id);
        if (!ticket) return err(res, 404, 'التذكرة غير موجودة');
        if (method === 'GET' && seg.length === 5) return send(res, 200, ticketItem(ticket, true));
        if (method === 'POST' && seg.length === 6 && seg[5] === 'messages') {
          if (ticket.status === 'closed') return err(res, 409, 'التذكرة مغلقة');
          const b = await readJson(req);
          const body = str(b.body || b.message, 4000);
          if (body.length < 1) return err(res, 400, 'أدخل نص الرسالة');
          db.prepare(`INSERT INTO support_messages(ticket_id,sender_type,sender_id,sender_name,body,created_at)
                      VALUES(?,'user',?,?,?,?)`).run(ticket.id, user.id, user.full_name, body, now());
          db.prepare("UPDATE support_tickets SET status='open', updated_at=? WHERE id=?").run(now(), ticket.id);
          notify('admin', null, 'support_message', 'رد جديد على تذكرة دعم', `${user.full_name}: ${ticket.subject}`, ticket.id);
          return send(res, 201, ticketItem(db.prepare('SELECT * FROM support_tickets WHERE id=?').get(ticket.id), true));
        }
      }
      return err(res, 404, 'المسار غير موجود');
    }

    // ===== customer bank accounts (linked bank accounts; demo authorization) =====
    if (seg[0] === 'api' && seg[1] === 'bank-accounts') {
      const user = authUser(req);
      if (!user) return err(res, 401, 'غير مصرح، سجّل الدخول أولًا');
      const actor = { type: 'user', id: user.id, name: user.full_name };

      if (method === 'GET' && seg.length === 2) {
        let rows = db.prepare('SELECT * FROM bank_accounts WHERE user_id=? ORDER BY id DESC').all(user.id);
        rows = rows.map((r) => expireBankAccountIfNeeded(r, ip));
        const banks = activeBanks().map((b) => {
          const settings = ensureBankSettings(b.id);
          const mine = rows.filter((r) => r.bank_id === b.id && r.status !== 'unlinked');
          return {
            ...bankItem(b),
            integration: {
              mode: settings.mode, demo: settings.mode === 'demo',
              connectionStatus: bankConnectionStatus(settings),
              maintenance: !!settings.maintenance,
              maintenanceMessage: settings.maintenance_message || null,
            },
            linkStatus: mine.length ? mine[0].status : 'not_linked',
          };
        });
        return send(res, 200, { accounts: rows.map((r) => bankAccountItem(r)), banks });
      }

      if (method === 'POST' && seg.length === 2) {
        if (rateLimited('bank-link', user.id + ':' + ip, 10, 60 * 60 * 1000)) {
          bankLinkFailure(user, null, 'rate_limited', ip);
          return err(res, 429, 'محاولات ربط كثيرة، حاول لاحقًا');
        }
        const b = await readJson(req);
        const bankId = bank.normalizeBankId(b.bankId || b.bank_id);
        if (bank.containsSecretField(b)) {
          bankLinkFailure(user, bankId || null, 'secret_field_rejected', ip);
          return err(res, 400, bank.SECRET_FIELD_MSG, { code: 'SECRET_FIELD_REJECTED' });
        }
        const bankRow = bankById(bankId);
        if (!bankRow || !bankRow.is_active) {
          bankLinkFailure(user, bankId || null, 'invalid_bank', ip);
          return err(res, 400, 'اختر بنكًا صحيحًا');
        }
        const settings = ensureBankSettings(bankId);
        if (settings.maintenance) {
          bankLinkFailure(user, bankId, 'bank_maintenance', ip);
          return err(res, 503, settings.maintenance_message || 'ربط هذا البنك متوقف مؤقتًا للصيانة');
        }
        const accountNumber = bank.normalizeAccountNumber(b.accountNumber || b.account_number);
        const holderName = str(b.holderName || b.holder_name, 100);
        const customerNumber = b.customerNumber != null && String(b.customerNumber).trim() !== ''
          ? bank.normalizeAccountNumber(b.customerNumber) : null;
        if (!bank.validAccountNumber(accountNumber)) {
          bankLinkFailure(user, bankId, 'invalid_account_number', ip);
          return err(res, 400, 'رقم الحساب غير صحيح');
        }
        if (holderName.length < 2) {
          bankLinkFailure(user, bankId, 'invalid_holder_name', ip);
          return err(res, 400, 'أدخل اسم صاحب الحساب كما هو لدى البنك');
        }
        if (customerNumber && !/^[A-Z0-9]{4,34}$/.test(customerNumber)) {
          bankLinkFailure(user, bankId, 'invalid_customer_number', ip);
          return err(res, 400, 'رقم العميل لدى البنك غير صحيح');
        }
        const hash = bank.accountHash(bankId, accountNumber);
        const duplicate = db.prepare(`SELECT * FROM bank_accounts WHERE user_id=? AND bank_id=? AND account_hash=?
                                      AND status NOT IN ('unlinked','rejected','link_failed')`)
          .get(user.id, bankId, hash);
        if (duplicate) {
          bankLinkFailure(user, bankId, 'duplicate_account', ip, duplicate);
          return err(res, 409, 'هذا الحساب مرتبط مسبقًا أو قيد الربط', {
            bankAccountId: duplicate.id, status: duplicate.status,
          });
        }
        // Adapter verifies ownership / starts linking (demo: verifying;
        // live unconfigured: throws, recorded as link_failed).
        let linkResult = null; let linkError = null;
        try {
          linkResult = await adapterFor(bankId).linkAccount({ accountNumber, holderName, customerNumber });
        } catch (e) { linkError = bank.mapBankError(e); }
        const status = linkError ? 'link_failed'
          : (linkResult.status && bank.BANK_ACCOUNT_STATUSES.includes(linkResult.status)
            ? linkResult.status : 'verifying');
        let info;
        try {
          info = db.prepare(`INSERT INTO bank_accounts(user_id,bank_id,account_enc,account_hash,account_masked,
              holder_name,customer_number_masked,status,verification_state,mode,reject_reason,created_at,updated_at)
              VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(user.id, bankId, bank.encryptText(accountNumber, DATA_KEY), hash,
              bank.maskAccountNumber(accountNumber), holderName,
              customerNumber ? bank.maskAccountNumber(customerNumber) : null,
              status, linkError ? 'failed' : (linkResult.verificationState || 'pending'),
              settings.mode, linkError ? linkError.message : null, now(), now());
        } catch (e) {
          bankLinkFailure(user, bankId, 'duplicate_account', ip);
          return err(res, 409, 'هذا الحساب مرتبط مسبقًا أو قيد الربط');
        }
        let row = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(info.lastInsertRowid);
        bankLinkEvent(row, 'link_requested', actor, ip, { fromStatus: 'not_linked' });
        if (linkError) {
          bankLinkEvent(row, 'link_failed', actor, ip, { reason: linkError.message, result: linkError.code });
          return err(res, linkError.status === 503 ? 503 : 400,
            linkError.code === 'BANK_NOT_CONFIGURED' ? 'ربط هذا البنك غير مهيأ بعد' : linkError.message,
            { code: linkError.code, account: bankAccountItem(row) });
        }
        bankLinkEvent(row, status === 'pending_bank_approval' ? 'pending_bank_approval' : 'verifying',
          actor, ip, { fromStatus: 'link_requested' });
        row = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(row.id);
        const item = bankAccountItem(row);
        return send(res, 201, { ...item, account: item });
      }

      if (seg.length >= 3) {
        let row = db.prepare('SELECT * FROM bank_accounts WHERE id=? AND user_id=?')
          .get(parseInt(seg[2], 10) || 0, user.id);
        if (!row) return err(res, 404, 'الحساب البنكي المرتبط غير موجود');
        row = expireBankAccountIfNeeded(row, ip);
        if (method === 'GET' && seg.length === 3) {
          const item = bankAccountItem(row);
          return send(res, 200, { ...item, account: item });
        }
        if (method === 'POST' && seg.length === 4 && seg[3] === 'confirm-demo') {
          const b = await readJson(req);
          if (bank.containsSecretField(b)) {
            bankLinkFailure(user, row.bank_id, 'secret_field_rejected', ip, row);
            return err(res, 400, bank.SECRET_FIELD_MSG, { code: 'SECRET_FIELD_REJECTED' });
          }
          if (row.mode !== 'demo' || ensureBankSettings(row.bank_id).mode !== 'demo') {
            return err(res, 409, 'التأكيد التجريبي متاح فقط في الوضع التجريبي');
          }
          if (!['verifying', 'link_requested', 'pending_bank_approval', 'needs_reverify', 'auth_expired'].includes(row.status)) {
            return err(res, 409, 'لا يمكن تأكيد ربط هذا الحساب في حالته الحالية', { status: row.status });
          }
          // Simulated bank authorization — no PIN is involved, ever.
          const authorization = await adapterFor(row.bank_id).pinAuthorize({});
          const issued = await issueBankToken(row);
          db.prepare(`UPDATE bank_accounts SET status='linked', verification_state='verified',
                      auth_token_hash=?, auth_expires_at=?, linked_at=?, reject_reason=NULL, updated_at=? WHERE id=?`)
            .run(issued.authTokenHash, issued.authExpiresAt, now(), now(), row.id);
          row = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(row.id);
          bankLinkEvent(row, 'linked', actor, ip, { authorizationId: authorization.authorizationId });
          const item = bankAccountItem(row);
          return send(res, 200, {
            ...item, account: item,
            demoAuthorization: {
              authorized: true, demo: true, authorizationId: authorization.authorizationId,
              watermark: bank.DEMO_WATERMARK,
            },
          });
        }
        if (method === 'POST' && seg.length === 4 && seg[3] === 'reverify') {
          const b = await readJson(req);
          if (bank.containsSecretField(b)) {
            bankLinkFailure(user, row.bank_id, 'secret_field_rejected', ip, row);
            return err(res, 400, bank.SECRET_FIELD_MSG, { code: 'SECRET_FIELD_REJECTED' });
          }
          if (row.status === 'unlinked' || row.status === 'suspended') {
            return err(res, 409, 'لا يمكن إعادة التحقق من هذا الحساب في حالته الحالية', { status: row.status });
          }
          const fromStatus = row.status;
          const next = row.mode === 'demo' ? 'verifying' : 'pending_bank_approval';
          db.prepare(`UPDATE bank_accounts SET status=?, verification_state=?, updated_at=? WHERE id=?`)
            .run(next, row.mode === 'demo' ? 'pending_demo_authorization' : 'pending_bank_approval', now(), row.id);
          row = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(row.id);
          bankLinkEvent(row, 'needs_reverify', actor, ip, { fromStatus });
          bankLinkEvent(row, next === 'verifying' ? 'verifying' : 'pending_bank_approval', actor, ip, { fromStatus });
          const item = bankAccountItem(row);
          return send(res, 200, { ...item, account: item });
        }
        if (method === 'DELETE' && seg.length === 3) {
          try { await adapterFor(row.bank_id).revokeToken(); } catch { /* local revoke still applies */ }
          const fromStatus = row.status;
          db.prepare(`UPDATE bank_accounts SET status='unlinked', verification_state='unlinked',
                      auth_token_hash=NULL, auth_expires_at=NULL, updated_at=? WHERE id=?`)
            .run(now(), row.id);
          row = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(row.id);
          bankLinkEvent(row, 'unlinked', actor, ip, { fromStatus, tokenRevoked: true });
          const item = bankAccountItem(row);
          return send(res, 200, { ok: true, tokenRevoked: true, ...item, account: item });
        }
      }
      return err(res, 404, 'المسار غير موجود');
    }

    // ===== bank webhooks (HMAC-SHA256 signed; invalid signature -> 401) =====
    if (method === 'POST' && seg.length === 4 && seg[0] === 'api' && seg[1] === 'webhooks' && seg[2] === 'bank') {
      const bankId = bank.normalizeBankId(seg[3]);
      if (rateLimited('bank-webhook', ip + ':' + bankId, 120, 60 * 1000)) {
        return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      }
      const raw = await readBody(req, 128 * 1024);
      const settings = bankById(bankId) ? ensureBankSettings(bankId) : null;
      let secret = null;
      if (settings && settings.webhook_secret_enc) {
        try { secret = bank.decryptText(settings.webhook_secret_enc, DATA_KEY); } catch { secret = null; }
      }
      const signature = req.headers['x-wesal-signature'] || '';
      if (!secret || !bank.verifyWebhookSignature(secret, raw, signature)) {
        recordBankEvent({
          bankId, eventType: 'webhook_signature_invalid', actorType: 'bank',
          actorName: bankId, details: { reason: secret ? 'bad_signature' : 'no_secret_configured' }, ip,
        });
        audit('bank', bankId, bankId, 'bank_webhook_signature_invalid', bankId, 'unauthorized', ip);
        return err(res, 401, 'توقيع الويب هوك غير صحيح');
      }
      let payload = {};
      try { payload = raw.length ? JSON.parse(raw.toString('utf8')) : {}; }
      catch { return err(res, 400, 'بيانات غير صحيحة'); }
      const eventType = str(payload.type || payload.event || 'webhook_received', 64);
      let accountRow = null;
      const accountId = parseInt(payload.bankAccountId || payload.accountId, 10);
      if (accountId) {
        accountRow = db.prepare('SELECT * FROM bank_accounts WHERE id=? AND bank_id=?').get(accountId, bankId);
      }
      const nextStatus = str(payload.status, 32);
      if (accountRow && bank.BANK_ACCOUNT_STATUSES.includes(nextStatus) &&
          ['linked', 'suspended', 'rejected', 'auth_expired', 'needs_reverify', 'pending_bank_approval'].includes(nextStatus)) {
        const fromStatus = accountRow.status;
        db.prepare('UPDATE bank_accounts SET status=?, updated_at=? WHERE id=?').run(nextStatus, now(), accountRow.id);
        accountRow = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(accountRow.id);
        bankLinkEvent(accountRow, nextStatus, { type: 'bank', id: bankId, name: bankId }, ip,
          { fromStatus, webhookEvent: eventType });
      } else {
        recordBankEvent({
          accountId: accountRow ? accountRow.id : null,
          userId: accountRow ? accountRow.user_id : null, bankId,
          eventType: 'webhook_received', actorType: 'bank', actorId: bankId, actorName: bankId,
          details: { webhookEvent: eventType }, ip,
        });
        audit('bank', bankId, bankId, 'bank_webhook_received', bankId, 'ok', ip, { webhookEvent: eventType });
      }
      return send(res, 200, { ok: true, received: true, bankId, demo: settings.mode === 'demo' });
    }

    // ===== refresh tokens (session persists across app updates) =====
    if (method === 'POST' && (pathname === '/api/admin/auth/refresh' || pathname === '/api/auth/refresh' ||
        pathname === '/api/user/auth/refresh')) {
      const principalType = pathname.startsWith('/api/admin/') ? 'employee' : 'user';
      if (rateLimited('refresh', ip, 60, 15 * 60 * 1000)) return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      const b = await readJson(req);
      const rotated = rotateRefresh(typeof b.refreshToken === 'string' ? b.refreshToken : '', principalType);
      if (!rotated) return err(res, 401, 'انتهت الجلسة — سجّل الدخول من جديد', { code: 'REFRESH_INVALID' });
      const pr = rotated.principal;
      if (principalType === 'employee') {
        return send(res, 200, {
          token: signJwt({ sub: pr.id, role: 'employee', tv: pr.token_version, sid: rotated.session.id },
            EMPLOYEE_SESSION_TTL_MS / 1000),
          refreshToken: rotated.refreshToken, sessionId: rotated.session.id,
          employee: employeeItem(pr), admin: employeeItem(pr),
          mustChangePassword: !!pr.must_change_password,
        });
      }
      return send(res, 200, {
        token: signJwt({ sub: pr.id, role: 'user', tv: pr.token_version, sid: rotated.session.id },
          USER_SESSION_TTL_MS / 1000),
        refreshToken: rotated.refreshToken, sessionId: rotated.session.id,
        user: publicUser(pr),
      });
    }

    // ===== admin setup/login (first-run master admin; credentials entered by owner, never hardcoded) =====
    if (method === 'POST' && pathname === '/api/admin/setup') {
      if (rateLimited('admin-setup', ip, 10, 15 * 60 * 1000)) return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      const b = await readJson(req);
      // Optional owner setup token (env): timing-safe compare when configured.
      const setupToken = (process.env.WESAL_SETUP_TOKEN || '').trim();
      if (setupToken) {
        const presented = String(req.headers['x-setup-token'] || b.setupToken || '');
        const a = Buffer.from(sha256(presented));
        const bb = Buffer.from(sha256(setupToken));
        if (!presented || a.length !== bb.length || !crypto.timingSafeEqual(a, bb)) {
          return err(res, 403, 'رمز الإعداد غير صحيح', { code: 'SETUP_TOKEN_INVALID' });
        }
      }
      // Fail closed: backup configured but restore failed -> never serve a
      // fresh setup on an empty DB (that would be a takeover of the real one).
      if (persistence.isRestoreFailed()) {
        return err(res, 503, 'تعذّرت استعادة النسخة الاحتياطية، الإعداد موقوف مؤقتًا', { code: 'RESTORE_FAILED' });
      }
      const username = str(b.username, 50);
      const fullName = str(b.fullName, 100);
      const password = typeof b.password === 'string' ? b.password : '';
      if (!validUsername(username)) return err(res, 400, 'اسم المستخدم: 3-30 حرفًا (حروف وأرقام و _ . -)');
      if (!strongPassword(password)) return err(res, 400, STRONG_MSG);
      // Atomic: emptiness re-checked inside the INSERT itself, after body
      // parse — two concurrent setups cannot both win.
      const info = db.prepare(`INSERT INTO employees(username,full_name,password_hash,role,must_change_password,created_at,updated_at,last_login_at)
                               SELECT ?,?,?,'super_admin',1,?,?,?
                               WHERE NOT EXISTS (SELECT 1 FROM employees)`)
        .run(username, fullName, hashPassword(password), now(), now(), now());
      if (!info.changes) return err(res, 409, 'تم إعداد حساب الإدارة مسبقًا');
      const emp = db.prepare('SELECT * FROM employees WHERE id=?').get(info.lastInsertRowid);
      const sess = createSession('employee', emp.id, req, b, EMPLOYEE_SESSION_TTL_MS, emp.token_version); const sid = sess.id;
      audit('employee', emp.id, username, 'admin_setup', username, 'ok', ip);
      return send(res, 201, {
        token: signJwt({ sub: emp.id, role: 'employee', tv: emp.token_version, sid }, EMPLOYEE_SESSION_TTL_MS / 1000),
        sessionId: sid, refreshToken: sess.refreshToken, employee: employeeItem(emp), admin: employeeItem(emp),
        mustChangePassword: true,
      });
    }
    if (method === 'POST' && pathname === '/api/admin/login') {
      const b = await readJson(req);
      const username = str(b.username, 50);
      const password = typeof b.password === 'string' ? b.password : '';
      if (!username || !password) return err(res, 400, 'أدخل اسم المستخدم وكلمة المرور');
      if (rateLimited('admin-login', ip + ':' + username.toLowerCase(), 30, 15 * 60 * 1000)) {
        return err(res, 429, 'محاولات كثيرة، حاول لاحقًا');
      }
      const emp = db.prepare('SELECT * FROM employees WHERE username=? COLLATE NOCASE').get(username);
      if (emp && isLocked(emp)) {
        return err(res, 429, 'تم قفل حساب الإدارة مؤقتًا بسبب محاولات فاشلة، حاول بعد 15 دقيقة',
          { retryAfterSeconds: lockSeconds(emp) });
      }
      if (!emp || !emp.is_active || !verifyPassword(password, emp.password_hash)) {
        if (emp && emp.is_active) registerFailedLogin('employees', emp.id);
        audit('employee', emp ? emp.id : null, username, 'admin_login', username, 'bad_credentials', ip);
        return err(res, 401, 'اسم المستخدم أو كلمة المرور غير صحيحة');
      }
      db.prepare('UPDATE employees SET failed_logins=0, locked_until=0, last_login_at=?, updated_at=? WHERE id=?')
        .run(now(), now(), emp.id);
      const sess = createSession('employee', emp.id, req, b, EMPLOYEE_SESSION_TTL_MS, emp.token_version); const sid = sess.id;
      const fresh = db.prepare('SELECT * FROM employees WHERE id=?').get(emp.id);
      audit('employee', emp.id, username, 'admin_login', username, 'ok', ip);
      return send(res, 200, {
        token: signJwt({ sub: emp.id, role: 'employee', tv: emp.token_version, sid }, EMPLOYEE_SESSION_TTL_MS / 1000),
        sessionId: sid, refreshToken: sess.refreshToken, employee: employeeItem(fresh), admin: employeeItem(fresh),
        mustChangePassword: !!fresh.must_change_password,
      });
    }

    // ===== admin / employees (RBAC enforced per endpoint) =====
    if (seg[0] === 'api' && seg[1] === 'admin') {
      const emp = authEmployee(req);
      if (!emp) return err(res, 401, 'غير مصرح، سجّل دخول الإدارة أولًا');
      const need = (perm) => {
        if (hasPerm(emp, perm)) return false;
        err(res, 403, 'ليس لديك صلاحية تنفيذ هذا الإجراء', { code: 'FORBIDDEN', permission: perm, role: emp.role });
        return true;
      };
      // forced password change after first login (master admin + new employees)
      const passwordExempt = ['/api/admin/me', '/api/admin/change-password', '/api/admin/logout', '/api/admin/device-tokens'];
      if (emp.must_change_password && !passwordExempt.includes(pathname)) {
        return err(res, 403, 'يجب تغيير كلمة المرور أولًا', { code: 'PASSWORD_CHANGE_REQUIRED', mustChangePassword: true });
      }

      if (method === 'GET' && pathname === '/api/admin/health') {
        if (need('settings.manage')) return;
        return send(res, 200, {
          service: 'wesal-server', status: 'ok', version: VERSION, demo: true,
          backup: persistence.getStatus(),
          push: { configured: fcm.configured(),
            userDevices: db.prepare('SELECT COUNT(*) n FROM device_tokens WHERE length(token)>40').get().n,
            adminDevices: db.prepare('SELECT COUNT(*) n FROM employee_device_tokens WHERE length(token)>40').get().n,
            last: fcm.getLastResult(), key: fcm.keyInfo ? fcm.keyInfo() : null },
        });
      }
      if (method === 'GET' && pathname === '/api/admin/me') {
        return send(res, 200, { employee: employeeItem(emp), admin: employeeItem(emp), ...employeeItem(emp) });
      }
      if (method === 'POST' && pathname === '/api/admin/device-tokens') {
        const b = await readJson(req);
        const token = str(b.token, 512);
        if (token.length < 10) return err(res, 400, 'رمز الجهاز غير صحيح');
        db.prepare(`INSERT INTO employee_device_tokens(employee_id,token,platform,device_id,created_at,updated_at)
                    VALUES(?,?,?,?,?,?) ON CONFLICT(token) DO UPDATE SET employee_id=excluded.employee_id,
                    platform=excluded.platform, device_id=excluded.device_id, updated_at=excluded.updated_at`)
          .run(emp.id, token, str(b.platform, 64) || null, str(b.deviceId, 128) || null, now(), now());
        return send(res, 200, { ok: true, pushConfigured: fcm.configured() });
      }
      if (method === 'POST' && pathname === '/api/admin/notifications/test-push') {
        const tokens = db.prepare(
          'SELECT token FROM employee_device_tokens WHERE employee_id=? AND length(token)>40')
          .all(emp.id).map((r) => r.token);
        const result = await fcm.sendToTokens(tokens, {
          title: 'وصال — إشعار تجريبي',
          body: 'هذا إشعار تجريبي من لوحة إدارة وصال',
          data: { type: 'test' },
        }, (dead) => db.prepare('DELETE FROM employee_device_tokens WHERE token=?').run(dead));
        audit('employee', emp.id, emp.username, 'test_push', 'fcm', result.sent ? 'ok' : 'skipped', ip, result);
        return send(res, 200, { ok: true, ...result });
      }
      if (method === 'POST' && pathname === '/api/admin/logout') {
        revokeSession(emp._sid);
        db.prepare('DELETE FROM employee_device_tokens WHERE employee_id=?').run(emp.id);
        audit('employee', emp.id, emp.username, 'logout', emp.username, 'ok', ip);
        return send(res, 200, { ok: true });
      }
      if (method === 'POST' && pathname === '/api/admin/logout-all') {
        const revoked = revokeAllSessions('employee', emp.id);
        db.prepare('DELETE FROM employee_device_tokens WHERE employee_id=?').run(emp.id);
        db.prepare('UPDATE employees SET token_version=token_version+1 WHERE id=?').run(emp.id);
        audit('employee', emp.id, emp.username, 'logout_all', emp.username, 'ok', ip, { revoked });
        return send(res, 200, { ok: true, revoked });
      }
      if (method === 'GET' && pathname === '/api/admin/sessions') {
        const items = db.prepare(`SELECT * FROM sessions WHERE principal_type='employee' AND principal_id=?
                                  AND revoked_at IS NULL AND expires_at>? ORDER BY last_seen_at DESC`)
          .all(String(emp.id), Date.now()).map((s) => sessionItem(s, emp._sid));
        return send(res, 200, { items, lastLoginAt: emp.last_login_at || null });
      }
      if (method === 'DELETE' && seg.length === 4 && seg[2] === 'sessions') {
        const s = db.prepare("SELECT * FROM sessions WHERE id=? AND principal_type='employee' AND principal_id=?")
          .get(seg[3], String(emp.id));
        if (!s) return err(res, 404, 'الجلسة غير موجودة');
        revokeSession(s.id);
        return send(res, 200, { ok: true });
      }
      if (method === 'POST' && pathname === '/api/admin/change-password') {
        const b = await readJson(req);
        const current = typeof b.currentPassword === 'string' ? b.currentPassword : '';
        const next = typeof b.newPassword === 'string' ? b.newPassword : '';
        if (!verifyPassword(current, emp.password_hash)) return err(res, 401, 'كلمة المرور الحالية غير صحيحة');
        if (!strongPassword(next)) return err(res, 400, STRONG_MSG);
        if (next === current) return err(res, 400, 'كلمة المرور الجديدة يجب أن تختلف عن الحالية');
        if (b.confirmPassword !== undefined && b.confirmPassword !== next) return err(res, 400, 'كلمة المرور الجديدة وتأكيدها غير متطابقتين');
        db.prepare('UPDATE employees SET password_hash=?, must_change_password=0, updated_at=? WHERE id=?')
          .run(hashPassword(next), now(), emp.id);
        const revoked = revokeAllSessions('employee', emp.id, emp._sid);
        audit('employee', emp.id, emp.username, 'change_password', emp.username, 'ok', ip, { revoked });
        return send(res, 200, { ok: true, revokedOtherSessions: revoked });
      }

      if (method === 'GET' && pathname === '/api/admin/dashboard') {
        if (need('dashboard.view')) return;
        const one = (sql, ...args) => db.prepare(sql).get(...args).n;
        const byStatus = (table, statuses) => Object.fromEntries(statuses.map((s) =>
          [s, one(`SELECT COUNT(*) n FROM ${table} WHERE status=?`, s)]));
        const sums = db.prepare(`SELECT COALESCE(SUM(amount),0) amount, COALESCE(SUM(fee),0) fees, COALESCE(SUM(total),0) total
                                 FROM transfers WHERE status='completed'`).get();
        const today = new Date().toISOString().slice(0, 10);
        const last7Days = [];
        for (let i = 6; i >= 0; i--) {
          const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
          const row = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) amount FROM transfers
                                  WHERE substr(created_at,1,10)=?`).get(d);
          last7Days.push({ date: d, transfers: row.n, amount: row.amount });
        }
        const bankPairs = db.prepare(`SELECT from_bank_id, to_bank_id, COUNT(*) n, COALESCE(SUM(amount),0) amount
                                      FROM transfers GROUP BY from_bank_id, to_bank_id ORDER BY n DESC LIMIT 10`).all()
          .map((r) => ({
            fromBankId: r.from_bank_id, fromBankName: (bankById(r.from_bank_id) || {}).name_ar || r.from_bank_id,
            toBankId: r.to_bank_id, toBankName: (bankById(r.to_bank_id) || {}).name_ar || r.to_bank_id,
            count: r.n, amount: r.amount,
          }));
        return send(res, 200, {
          accountsByStatus: byStatus('users', ACCOUNT_STATUSES),
          transfersByStatus: byStatus('transfers', TRANSFER_STATUSES),
          pendingRequests: one("SELECT COUNT(*) n FROM users WHERE status IN ('pending','verifying','needs_data')"),
          pendingReview: one("SELECT COUNT(*) n FROM users WHERE status='verifying'"),
          pendingTransfers: one("SELECT COUNT(*) n FROM transfers WHERE status IN ('submitted','under_review')"),
          totalUsers: one("SELECT COUNT(*) n FROM users WHERE status='approved'"),
          totalCustomers: one('SELECT COUNT(*) n FROM users'),
          totalTransfers: one('SELECT COUNT(*) n FROM transfers'),
          completedAmount: round2(sums.amount), completedFees: round2(sums.fees), completedTotal: round2(sums.total),
          currency: CURRENCY,
          todayTransfers: one('SELECT COUNT(*) n FROM transfers WHERE substr(created_at,1,10)=?', today),
          todayRegistrations: one('SELECT COUNT(*) n FROM users WHERE substr(created_at,1,10)=?', today),
          openTickets: one("SELECT COUNT(*) n FROM support_tickets WHERE status='open'"),
          unreadNotifications: one("SELECT COUNT(*) n FROM notifications WHERE audience='admin' AND is_read=0"),
          charts: { last7Days, bankPairs },
          maintenance: maintenance(), appVersion: appVersionInfo(), demo: true,
        });
      }

      // ----- customers center (account-requests = legacy alias) -----
      if (method === 'GET' && (pathname === '/api/admin/customers' || pathname === '/api/admin/account-requests')) {
        if (need('customers.view')) return;
        const status = url.searchParams.get('status');
        const q = (url.searchParams.get('q') || url.searchParams.get('search') || '').trim().toLowerCase();
        let rows = db.prepare('SELECT * FROM users ORDER BY created_at DESC LIMIT 500').all();
        if (status) rows = rows.filter((r) => r.status === status);
        if (q) rows = rows.filter((r) => [r.full_name, r.mobile, r.username, r.customer_number || '']
          .some((v) => String(v).toLowerCase().includes(q)));
        return send(res, 200, { items: rows.slice(0, 200).map(customerItem) });
      }
      if (seg.length >= 4 && (seg[2] === 'customers' || seg[2] === 'account-requests')) {
        const row = db.prepare('SELECT * FROM users WHERE id=?').get(seg[3]);
        if (!row) return err(res, 404, 'العميل غير موجود');
        if (method === 'GET' && seg.length === 4) {
          if (need('customers.view')) return;
          const documents = db.prepare('SELECT id,doc_type,mime,size,created_at,(data IS NOT NULL) AS available FROM documents WHERE user_id=? ORDER BY id DESC')
            .all(row.id).map((d) => ({ id: d.id, docType: d.doc_type, mime: d.mime, size: d.size, createdAt: d.created_at, available: !!d.available }));
          const notes = db.prepare('SELECT * FROM customer_notes WHERE user_id=? ORDER BY id DESC').all(row.id)
            .map((n) => ({ id: n.id, employeeName: n.employee_name, note: n.note, createdAt: n.created_at }));
          const transfers = db.prepare('SELECT * FROM transfers WHERE user_id=? ORDER BY id DESC LIMIT 50')
            .all(row.id).map((t) => transferItem(t, { maskAccounts: true }));
          return send(res, 200, { customer: customerItem(row), documents, notes, transfers });
        }
        if (method === 'GET' && seg.length === 5 && seg[4] === 'document') {
          if (need('customers.documents')) return;
          const doc = db.prepare('SELECT * FROM documents WHERE user_id=? AND data IS NOT NULL ORDER BY id DESC LIMIT 1').get(row.id);
          if (!doc) return err(res, 404, 'لا توجد وثيقة هوية لهذا العميل');
          audit('employee', emp.id, emp.username, 'document_view', row.id, 'ok', ip);
          const data = Buffer.from(doc.data);
          res.writeHead(200, {
            'Content-Type': doc.mime || 'application/octet-stream', 'Content-Length': data.length,
            'Content-Disposition': 'inline', 'Access-Control-Allow-Origin': '*',
            'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store',
          });
          return res.end(data);
        }
        if (method === 'GET' && seg.length === 6 && seg[4] === 'documents') {
          if (need('customers.documents')) return;
          const doc = db.prepare('SELECT * FROM documents WHERE id=? AND user_id=?')
            .get(parseInt(seg[5], 10) || 0, row.id);
          const data = doc && doc.data ? Buffer.from(doc.data)
            : (doc && doc.file_path && fs.existsSync(doc.file_path) ? fs.readFileSync(doc.file_path) : null);
          if (!data) return err(res, 404, 'الوثيقة غير موجودة');
          audit('employee', emp.id, emp.username, 'document_view', row.id, 'ok', ip, { documentId: doc.id });
          res.writeHead(200, {
            'Content-Type': doc.mime || 'application/octet-stream', 'Content-Length': data.length,
            'Content-Disposition': 'inline', 'Access-Control-Allow-Origin': '*',
            'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store',
          });
          return res.end(data);
        }
        if (method === 'POST' && seg.length === 5 && seg[4] === 'notes') {
          if (need('customers.notes')) return;
          const b = await readJson(req);
          const note = str(b.note, 2000);
          if (!note) return err(res, 400, 'أدخل نص الملاحظة');
          db.prepare('INSERT INTO customer_notes(user_id,employee_id,employee_name,note,created_at) VALUES(?,?,?,?,?)')
            .run(row.id, emp.id, emp.username, note, now());
          audit('employee', emp.id, emp.username, 'customer_note', row.id, 'ok', ip);
          return send(res, 201, { ok: true });
        }

        // POST /api/admin/customers/:id/password-reset-code — issue 6-digit
        // reset code; admin sends via returned WhatsApp link. Hashed only.
        if (method === 'POST' && seg.length === 5 && seg[4] === 'password-reset-code') {
          if (need('customers.reset_code')) return; // admin+super only, NOT reviewer
          const freshRow = db.prepare('SELECT * FROM users WHERE id=?').get(row.id) || row;
          if (!freshRow.password_reset_requested_at) {
            return err(res, 409, 'لا يوجد طلب استعادة كلمة مرور من هذا العميل',
              { code: 'NO_RESET_REQUEST' });
          }
          const issued = issueActivationCode(row.id, emp.username, 'password_reset');
          audit('employee', emp.id, emp.username, 'password_reset_issue', row.id, 'ok', ip);
          const message = `كود تأكيد استعادة كلمة مرور وصال: ${issued.code}`;
          return send(res, 200, {
            ok: true, code: issued.code,
            whatsappLink: `https://wa.me/${row.mobile.replace(/\D/g, '')}?text=${encodeURIComponent(message)}`,
            expiresAt: issued.expiresAt,
          });
        }
        // POST /api/admin/customers/:id/phone-verification — issue a 6-digit
        // phone code (10 min) BEFORE account approval; admin sends it via
        // the returned WhatsApp link. Code shown once here, stored hashed.
        if (method === 'POST' && seg.length === 5 && seg[4] === 'phone-verification') {
          if (!hasPerm(emp, 'customers.review') && !hasPerm(emp, 'activation.manage')) {
            return err(res, 403, 'ليس لديك صلاحية تنفيذ هذا الإجراء',
              { code: 'FORBIDDEN', permission: 'customers.review', role: emp.role });
          }
          if (row.phone_verified) {
            return err(res, 409, 'رقم جوال العميل موثّق مسبقًا', { phoneVerified: true });
          }
          if (!['pending', 'verifying', 'needs_data', 'approved'].includes(row.status)) {
            return err(res, 409, 'لا يمكن إصدار كود تحقق لهذا العميل في حالته الحالية',
              { accountStatus: row.status });
          }
          const issued = issueActivationCode(row.id, emp.username, 'phone_verification');
          db.prepare('UPDATE users SET phone_verify_requested_at=?, updated_at=? WHERE id=?')
            .run(now(), now(), row.id);
          notify('user', row.id, 'phone_verification', 'تحقق من رقم جوالك',
            'سيصلك كود التحقق من رقم جوالك عبر واتساب، أدخله في التطبيق خلال 10 دقائق.', row.id);
          audit('employee', emp.id, emp.username, 'phone_verification_issue', row.id, 'ok', ip);
          const message = `كود تفعيل تطبيق وصال: ${issued.code}`;
          return send(res, 200, {
            ok: true, code: issued.code,
            whatsappLink: `https://wa.me/${row.mobile.replace(/\D/g, '')}?text=${encodeURIComponent(message)}`,
            expiresAt: issued.expiresAt, phoneVerified: false, phoneVerificationPending: true,
          });
        }
        if (method === 'DELETE' && seg.length === 4) {
          if (need('customers.delete')) return; // admin+super only, NOT reviewer
          const docs = db.prepare('SELECT file_path FROM documents WHERE user_id=?').all(row.id);
          const del = (sql) => { try { db.prepare(sql).run(row.id); } catch { /* table may not exist */ } };
          del('DELETE FROM transfer_status_history WHERE transfer_id IN (SELECT id FROM transfers WHERE user_id=?)');
          del('DELETE FROM transfers WHERE user_id=?');
          del('DELETE FROM support_messages WHERE ticket_id IN (SELECT id FROM support_tickets WHERE user_id=?)');
          del('DELETE FROM support_tickets WHERE user_id=?');
          del('DELETE FROM bank_link_events WHERE user_id=?');
          del('DELETE FROM bank_accounts WHERE user_id=?');
          del('DELETE FROM documents WHERE user_id=?');
          del('DELETE FROM customer_notes WHERE user_id=?');
          del('DELETE FROM activation_codes WHERE user_id=?');
          del('DELETE FROM device_tokens WHERE user_id=?');
          del("DELETE FROM notifications WHERE audience='user' AND user_id=?");
          try { db.prepare("DELETE FROM sessions WHERE principal_type='user' AND principal_id=?").run(String(row.id)); } catch {}
          db.prepare('DELETE FROM users WHERE id=?').run(row.id);
          for (const d of docs) { try { if (d.file_path) fs.unlinkSync(d.file_path); } catch {} }
          audit('employee', emp.id, emp.username, 'customer_delete', row.id, 'ok', ip,
            { fullName: row.full_name, mobile: row.mobile, customerNumber: row.customer_number });
          return send(res, 200, { ok: true, deleted: true });
        }
        // status change / approve / reject / suspend / needs-data / verifying
        const statusAction = seg.length === 5
          ? { status: null, approve: 'approved', reject: 'rejected', suspend: 'suspended',
              'needs-data': 'needs_data', verifying: 'verifying', reactivate: 'approved' }[seg[4]]
          : undefined;
        if (method === 'POST' && statusAction !== undefined) {
          if (need('customers.review')) return;
          const b = await readJson(req);
          const row = db.prepare('SELECT * FROM users WHERE id=?').get(seg[3]); // re-read after body parse
          if (!row) return err(res, 404, 'العميل غير موجود');
          const next = statusAction || str(b.status, 32);
          const reason = str(b.reason, 500) || null;
          if (!ACCOUNT_STATUSES.includes(next)) return err(res, 400, 'حالة الحساب غير صحيحة');
          const sides = docSides(row.id);
          if (next === 'approved' && !sides.hasDocument) {
            return err(res, 409, 'لا يمكن اعتماد الحساب قبل رفع وجهي الهوية (الأمامي والخلفي)', sides);
          }
          if (next === 'approved' && row.status === 'approved' && row.activated && seg[4] !== 'reactivate') {
            return err(res, 409, 'الحساب معتمد ومفعّل مسبقًا');
          }
          let activation = null;
          let customerNumber = row.customer_number;
          if (next === 'approved') customerNumber = customerNumber || newCustomerNumber();
          const cas = db.prepare(`UPDATE users SET status=?, status_reason=?, customer_number=?,
                      approved_at=CASE WHEN ?='approved' THEN COALESCE(approved_at,?) ELSE approved_at END,
                      updated_at=? WHERE id=? AND status=?`)
            .run(next, reason, customerNumber, next, now(), now(), row.id, row.status);
          if (!cas.changes) return err(res, 409, 'تغيّرت حالة العميل أثناء التنفيذ، حدّث وحاول مرة أخرى');
          if (next === 'approved' && !row.activated) activation = issueActivationCode(row.id, emp.username);
          if (next === 'suspended' || next === 'rejected') revokeAllSessions('user', row.id);
          const labels = {
            approved: 'تم اعتماد حسابك', rejected: 'تم رفض طلب فتح الحساب',
            suspended: 'تم إيقاف حسابك مؤقتًا', needs_data: 'نحتاج بيانات إضافية',
            verifying: 'حسابك قيد التحقق', pending: 'طلبك قيد الانتظار',
          };
          notify('user', row.id, 'account_status', labels[next],
            (next === 'approved'
              ? `مبروك ${row.full_name}، تم اعتماد حسابك في وصال. رقم العميل: ${customerNumber}.` +
                (activation ? ' فعّل حسابك برمز التفعيل المرسل إليك عبر واتساب.' : '')
              : `${labels[next]}.${reason ? ' السبب: ' + reason : ''} تواصل معنا عبر واتساب: ${WHATSAPP_URL}`),
            row.id, { accountStatus: next });
          audit('employee', emp.id, emp.username, 'customer_status', row.id, next, ip, { from: row.status });
          const out = { ok: true, status: next, accountStatus: next, customerNumber,
            // Explicit so the admin app never composes a WhatsApp message
            // with an empty code when re-approving an activated account.
            activated: !!row.activated, activationIssued: !!activation };
          if (next === 'approved' && row.activated) {
            out.message = 'الحساب مفعّل مسبقًا، لا يحتاج رمز تفعيل — يسجّل العميل الدخول مباشرة';
          }
          if (activation) {
            out.activationCode = activation.code; // shown once to the employee; stored hashed only
            out.activationExpiresAt = activation.expiresAt;
            const message =
              `مرحبًا ${row.full_name}، تم اعتماد حسابك في وصال ✅\n` +
              `رقم العميل: ${customerNumber}\nاسم المستخدم: ${row.username}\nرمز التفعيل: ${activation.code}\n` +
              'فعّل حسابك من التطبيق خلال 24 ساعة. لا تشارك رمز التفعيل مع أي شخص.';
            out.whatsappLink = `https://wa.me/${row.mobile.replace('+', '')}?text=${encodeURIComponent(message)}`;
          }
          return send(res, 200, out);
        }
      }

      // ----- transfers center -----
      if (method === 'GET' && pathname === '/api/admin/transfers') {
        if (need('transfers.view')) return;
        const status = url.searchParams.get('status');
        const q = (url.searchParams.get('q') || url.searchParams.get('search') || '').trim().toLowerCase();
        let rows = db.prepare('SELECT * FROM transfers ORDER BY id DESC LIMIT 500').all();
        if (status && status !== 'all') rows = rows.filter((t) => t.status === status);
        if (q) rows = rows.filter((t) => t.reference.toLowerCase().includes(q) || t.beneficiary_name.toLowerCase().includes(q));
        const reconciliation = {};
        for (const s of TRANSFER_STATUSES) {
          const r = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) amount, COALESCE(SUM(fee),0) fees, COALESCE(SUM(total),0) total
                                FROM transfers WHERE status=?`).get(s);
          reconciliation[s] = { count: r.n, amount: round2(r.amount), fees: round2(r.fees), total: round2(r.total) };
        }
        return send(res, 200, {
          items: rows.slice(0, 200).map((t) => transferItem(t, { user: true, maskAccounts: true })),
          reconciliation, currency: CURRENCY,
        });
      }
      if (method === 'GET' && pathname === '/api/admin/transfers/reconciliation') {
        if (need('transfers.view')) return;
        const reconciliation = {};
        for (const s of TRANSFER_STATUSES) {
          const r = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) amount, COALESCE(SUM(fee),0) fees, COALESCE(SUM(total),0) total
                                FROM transfers WHERE status=?`).get(s);
          reconciliation[s] = { count: r.n, amount: round2(r.amount), fees: round2(r.fees), total: round2(r.total) };
        }
        return send(res, 200, { reconciliation, ...reconciliation, currency: CURRENCY });
      }
      if (seg.length >= 4 && seg[2] === 'transfers') {
        const t = db.prepare('SELECT * FROM transfers WHERE id=?').get(parseInt(seg[3], 10) || 0);
        if (!t) return err(res, 404, 'التحويل غير موجود');
        const fullAccounts = hasPerm(emp, 'transfers.execute') ||
          emp.role === 'admin' || emp.role === 'super_admin';
        if (method === 'GET' && seg.length === 4) {
          if (need('transfers.view')) return;
          return send(res, 200, transferItem(t,
            { history: true, user: true, maskAccounts: !fullAccounts }));
        }
        if (method === 'GET' && seg.length === 5 && (seg[4] === 'receipt' || seg[4] === 'receipt.pdf')) {
          if (need('transfers.view')) return;
          if (t.status !== 'completed') {
            return err(res, 409, 'الإيصال الرسمي متاح فقط بعد اكتمال التحويل', { status: t.status, receiptAvailable: false });
          }
          const owner = db.prepare('SELECT * FROM users WHERE id=?').get(t.user_id);
          if (seg[4] === 'receipt') return send(res, 200, receiptData(t, owner));
          return sendFile(res, 200, buildReceiptPdf(t, owner), 'application/pdf', `wesal-receipt-${t.reference}.pdf`);
        }
        if (method === 'POST' && seg.length === 5 && seg[4] === 'assign') {
          if (need('transfers.assign')) return;
          const b = await readJson(req);
          const assigneeId = b.employeeId === null ? null : parseInt(b.employeeId, 10);
          if (assigneeId !== null) {
            const assignee = db.prepare('SELECT * FROM employees WHERE id=? AND is_active=1').get(assigneeId);
            if (!assignee) return err(res, 404, 'الموظف غير موجود');
          }
          db.prepare('UPDATE transfers SET assigned_to=?, updated_at=? WHERE id=?').run(assigneeId, now(), t.id);
          audit('employee', emp.id, emp.username, 'transfer_assign', t.reference, 'ok', ip, { assignedTo: assigneeId });
          return send(res, 200, transferItem(db.prepare('SELECT * FROM transfers WHERE id=?').get(t.id),
            { history: true, user: true, maskAccounts: !fullAccounts }));
        }
        if (method === 'POST' && seg.length === 5 && seg[4] === 'status') {
          const b = await readJson(req);
          const t = db.prepare('SELECT * FROM transfers WHERE id=?').get(parseInt(seg[3], 10) || 0);
          if (!t) return err(res, 404, 'التحويل غير موجود');
          const next = str(b.status, 32);
          if (!TRANSFER_STATUSES.includes(next) || next === 'submitted') return err(res, 400, 'حالة التحويل غير صحيحة');
          const perm = ['executing', 'completed', 'failed'].includes(next) ? 'transfers.execute' : 'transfers.review';
          if (need(perm)) return;
          if (!(TRANSFER_TRANSITIONS[t.status] || []).includes(next)) {
            return err(res, 409, 'لا يمكن تغيير حالة التحويل من حالته الحالية إلى الحالة المطلوبة',
              { status: t.status, allowed: TRANSFER_TRANSITIONS[t.status] || [] });
          }
          const updated = await changeTransferStatus(t, next, 'employee', emp.id, emp.username,
            str(b.note || b.reason, 500) || null, ip);
          return send(res, 200, transferItem(updated,
            { history: true, user: true, maskAccounts: !fullAccounts }));
        }
      }

      // ----- linked bank accounts + bank integration (masked only) -----
      if (method === 'GET' && pathname === '/api/admin/bank-accounts') {
        if (need('bank_accounts')) return;
        const status = url.searchParams.get('status');
        const q = (url.searchParams.get('q') || url.searchParams.get('search') || '').trim().toLowerCase();
        let rows = db.prepare('SELECT * FROM bank_accounts ORDER BY id DESC LIMIT 500').all();
        rows = rows.map((r) => expireBankAccountIfNeeded(r, ip));
        if (status) rows = rows.filter((r) => r.status === status);
        if (q) {
          rows = rows.filter((r) => {
            const u = db.prepare('SELECT full_name,mobile,username FROM users WHERE id=?').get(r.user_id);
            return [r.holder_name, r.account_masked, r.customer_number_masked || '', r.bank_id,
              u ? u.full_name : '', u ? u.mobile : '', u ? u.username : '']
              .join(' ').toLowerCase().includes(q);
          });
        }
        const counts = {};
        for (const s of bank.BANK_ACCOUNT_STATUSES) {
          counts[s] = db.prepare('SELECT COUNT(*) n FROM bank_accounts WHERE status=?').get(s).n;
        }
        return send(res, 200, { items: rows.slice(0, 200).map((r) => bankAccountItem(r, { admin: true })), counts });
      }
      if (method === 'POST' && seg.length === 5 && seg[2] === 'bank-accounts' &&
          ['approve', 'reject', 'suspend', 'reactivate', 'unlink', 'reverify'].includes(seg[4])) {
        if (need('bank_accounts')) return;
        let row = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(parseInt(seg[3], 10) || 0);
        if (!row) return err(res, 404, 'الحساب البنكي المرتبط غير موجود');
        row = expireBankAccountIfNeeded(row, ip);
        const b = await readJson(req);
        if (bank.containsSecretField(b)) return err(res, 400, bank.SECRET_FIELD_MSG);
        const reason = str(b.reason || b.note, 500) || null;
        const action = seg[4];
        const actor = { type: 'employee', id: emp.id, name: emp.username };
        const fromStatus = row.status;
        const invalid = () => err(res, 409, 'لا يمكن تنفيذ هذا الإجراء على الحساب في حالته الحالية', { status: row.status });
        try {
          if (action === 'approve') {
            if (!['verifying', 'link_requested', 'pending_bank_approval', 'needs_reverify', 'auth_expired'].includes(row.status)) return invalid();
            const issued = await issueBankToken(row);
            db.prepare(`UPDATE bank_accounts SET status='linked', verification_state='verified',
                        auth_token_hash=?, auth_expires_at=?, linked_at=?, reject_reason=NULL, updated_at=? WHERE id=?`)
              .run(issued.authTokenHash, issued.authExpiresAt, now(), now(), row.id);
          } else if (action === 'reject') {
            if (['linked', 'unlinked', 'rejected'].includes(row.status)) return invalid();
            try { await adapterFor(row.bank_id).revokeToken(); } catch { /* local revoke still applies */ }
            db.prepare(`UPDATE bank_accounts SET status='rejected', verification_state='rejected',
                        auth_token_hash=NULL, auth_expires_at=NULL, reject_reason=?, updated_at=? WHERE id=?`)
              .run(reason || 'رفضت الإدارة طلب الربط', now(), row.id);
          } else if (action === 'suspend') {
            if (!['linked', 'verifying', 'pending_bank_approval', 'needs_reverify'].includes(row.status)) return invalid();
            try { await adapterFor(row.bank_id).revokeToken(); } catch { /* local revoke still applies */ }
            db.prepare(`UPDATE bank_accounts SET status='suspended', verification_state='suspended',
                        auth_token_hash=NULL, auth_expires_at=NULL, reject_reason=?, updated_at=? WHERE id=?`)
              .run(reason, now(), row.id);
          } else if (action === 'reactivate') {
            if (row.status !== 'suspended') return invalid();
            if (row.linked_at) {
              const issued = await issueBankToken(row);
              db.prepare(`UPDATE bank_accounts SET status='linked', verification_state='verified',
                          auth_token_hash=?, auth_expires_at=?, reject_reason=NULL, updated_at=? WHERE id=?`)
                .run(issued.authTokenHash, issued.authExpiresAt, now(), row.id);
            } else {
              db.prepare(`UPDATE bank_accounts SET status='verifying', verification_state='pending',
                          reject_reason=NULL, updated_at=? WHERE id=?`).run(now(), row.id);
            }
          } else if (action === 'unlink') {
            if (row.status === 'unlinked') return invalid();
            try { await adapterFor(row.bank_id).revokeToken(); } catch { /* local revoke still applies */ }
            db.prepare(`UPDATE bank_accounts SET status='unlinked', verification_state='unlinked',
                        auth_token_hash=NULL, auth_expires_at=NULL, updated_at=? WHERE id=?`).run(now(), row.id);
          } else if (action === 'reverify') {
            if (['unlinked', 'rejected', 'link_failed'].includes(row.status)) return invalid();
            db.prepare(`UPDATE bank_accounts SET status='needs_reverify', verification_state='needs_reverify',
                        updated_at=? WHERE id=?`).run(now(), row.id);
          }
        } catch (e) {
          const mapped = bank.mapBankError(e);
          return err(res, mapped.status, mapped.code === 'BANK_NOT_CONFIGURED'
            ? 'ربط هذا البنك غير مهيأ بعد' : mapped.message, { code: mapped.code });
        }
        row = db.prepare('SELECT * FROM bank_accounts WHERE id=?').get(row.id);
        const eventType = { approve: 'linked', reject: 'rejected', suspend: 'suspended',
          reactivate: 'reactivated', unlink: 'unlinked', reverify: 'needs_reverify' }[action];
        bankLinkEvent(row, eventType, actor, ip, { fromStatus, reason, adminAction: action });
        const item = bankAccountItem(row, { admin: true });
        return send(res, 200, { ok: true, ...item, account: item });
      }
      if (method === 'GET' && pathname === '/api/admin/bank-events') {
        if (need('bank_accounts')) return;
        const accountId = parseInt(url.searchParams.get('bankAccountId'), 10);
        const eventType = url.searchParams.get('eventType');
        const bankId = url.searchParams.get('bankId');
        let rows = db.prepare('SELECT * FROM bank_link_events ORDER BY id DESC LIMIT 500').all();
        if (accountId) rows = rows.filter((e) => e.bank_account_id === accountId);
        if (eventType) rows = rows.filter((e) => e.event_type === eventType);
        if (bankId) rows = rows.filter((e) => e.bank_id === bank.normalizeBankId(bankId));
        return send(res, 200, { items: rows.slice(0, 200).map(bankEventItem) });
      }
      if (method === 'GET' && pathname === '/api/admin/bank-integration') {
        if (need('bank_accounts')) return;
        const items = db.prepare('SELECT * FROM banks ORDER BY sort_order, name_ar').all()
          .map((b) => bankSettingsItem(ensureBankSettings(b.id)));
        return send(res, 200, { items, banks: items });
      }
      if ((method === 'PUT' || method === 'PATCH') &&
          (pathname === '/api/admin/bank-integration' ||
           (seg.length === 4 && seg[2] === 'bank-integration'))) {
        if (need('bank_accounts')) return;
        const b = await readJson(req);
        const updates = Array.isArray(b.banks) ? b.banks
          : (Array.isArray(b.items) ? b.items
            : [{ ...b, bankId: seg.length === 4 ? seg[3] : (b.bankId || b.bank_id) }]);
        const results = [];
        for (const u of updates) {
          const bankId = bank.normalizeBankId(u.bankId || u.bank_id);
          if (!bankById(bankId)) return err(res, 400, 'اختر بنكًا صحيحًا');
          const current = ensureBankSettings(bankId);
          const mode = u.mode !== undefined ? str(u.mode, 16) : current.mode;
          if (!['demo', 'live'].includes(mode)) return err(res, 400, 'وضع الربط يجب أن يكون demo أو live');
          let limits = parseLimits(current);
          if (u.limits !== undefined) {
            if (!u.limits || typeof u.limits !== 'object' || Array.isArray(u.limits)) {
              return err(res, 400, 'حدود الربط غير صحيحة');
            }
            limits = {};
            for (const [k, v] of Object.entries(u.limits)) {
              const n = Number(v);
              if (!Number.isFinite(n) || n < 0) return err(res, 400, 'حدود الربط يجب أن تكون أرقامًا موجبة');
              limits[str(k, 64)] = n;
            }
          }
          const apiBaseUrl = u.apiBaseUrl !== undefined ? (str(u.apiBaseUrl, 500) || null) : current.api_base_url;
          if (apiBaseUrl && !/^https?:\/\/[^\s]+$/.test(apiBaseUrl)) return err(res, 400, 'رابط واجهة البنك غير صحيح');
          // Webhook secret is write-only: stored encrypted, never returned.
          let secretEnc = current.webhook_secret_enc;
          if (u.webhookSecret === null) secretEnc = null;
          else if (typeof u.webhookSecret === 'string' && u.webhookSecret.length) {
            if (u.webhookSecret.length < 16) return err(res, 400, 'سر الويب هوك يجب أن يكون 16 حرفًا على الأقل');
            secretEnc = bank.encryptText(u.webhookSecret, DATA_KEY);
          }
          db.prepare(`UPDATE bank_integration_settings SET mode=?, limits=?, maintenance=?,
                      maintenance_message=?, webhook_secret_enc=?, api_base_url=?, updated_at=? WHERE bank_id=?`)
            .run(mode, JSON.stringify(limits),
              u.maintenance !== undefined ? (u.maintenance ? 1 : 0) : current.maintenance,
              u.maintenanceMessage !== undefined ? (str(u.maintenanceMessage, 500) || null) : current.maintenance_message,
              secretEnc, apiBaseUrl, now(), bankId);
          const fresh = ensureBankSettings(bankId);
          db.prepare('UPDATE bank_integration_settings SET connection_status=? WHERE bank_id=?')
            .run(bankConnectionStatus(fresh), bankId);
          audit('employee', emp.id, emp.username, 'bank_integration_update', bankId, 'ok', ip,
            { mode, maintenance: !!fresh.maintenance, webhookSecretSet: !!secretEnc });
          recordBankEvent({
            bankId, eventType: 'integration_settings_updated', actorType: 'employee',
            actorId: emp.id, actorName: emp.username, details: { mode }, ip,
          });
          results.push(bankSettingsItem(ensureBankSettings(bankId)));
        }
        return send(res, 200, { ok: true, items: results, banks: results, ...(results[0] || {}) });
      }

      // ----- banks management -----
      if (pathname === '/api/admin/banks' && method === 'GET') {
        const rows = db.prepare('SELECT * FROM banks ORDER BY sort_order, name_ar').all();
        return send(res, 200, { items: rows.map(bankItem) });
      }
      if (pathname === '/api/admin/banks' && method === 'POST') {
        if (need('banks.manage')) return;
        const b = await readJson(req);
        const nameAr = str(b.nameAr || b.name, 100);
        let id = str(b.id, 48).toLowerCase().replace(/[^a-z0-9\-]/g, '');
        if (!nameAr) return err(res, 400, 'أدخل اسم البنك');
        if (!id) id = 'bank-' + crypto.randomBytes(3).toString('hex');
        if (bankById(id)) return err(res, 409, 'معرّف البنك مستخدم مسبقًا');
        db.prepare(`INSERT INTO banks(id,name_ar,name_en,initials,color,is_active,sort_order,created_at,updated_at)
                    VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(id, nameAr, str(b.nameEn, 100), str(b.initials, 8) || nameAr.slice(0, 2),
            str(b.color, 16) || '#4B0082', b.active === false ? 0 : 1,
            Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : 99, now(), now());
        audit('employee', emp.id, emp.username, 'bank_create', id, 'ok', ip);
        return send(res, 201, bankItem(bankById(id)));
      }
      if (seg.length === 4 && seg[2] === 'banks' && (method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
        if (need('banks.manage')) return;
        const bank = bankById(seg[3]);
        if (!bank) return err(res, 404, 'البنك غير موجود');
        if (method === 'DELETE') {
          db.prepare('UPDATE banks SET is_active=0, updated_at=? WHERE id=?').run(now(), bank.id);
          audit('employee', emp.id, emp.username, 'bank_deactivate', bank.id, 'ok', ip);
          return send(res, 200, { ok: true, active: false });
        }
        const b = await readJson(req);
        db.prepare(`UPDATE banks SET name_ar=?, name_en=?, initials=?, color=?, is_active=?, sort_order=?, updated_at=? WHERE id=?`)
          .run(str(b.nameAr || b.name, 100) || bank.name_ar,
            b.nameEn !== undefined ? str(b.nameEn, 100) : bank.name_en,
            b.initials !== undefined ? str(b.initials, 8) : bank.initials,
            b.color !== undefined ? str(b.color, 16) : bank.color,
            b.active !== undefined ? (b.active ? 1 : 0) : bank.is_active,
            b.sortOrder !== undefined && Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : bank.sort_order,
            now(), bank.id);
        audit('employee', emp.id, emp.username, 'bank_update', bank.id, 'ok', ip);
        return send(res, 200, bankItem(bankById(bank.id)));
      }

      // ----- fee rules management (applies to new orders only; snapshot on order) -----
      const parseFeeRule = (b, base) => {
        const num = (v, def) => (v === undefined || v === null || v === '' ? def : Number(v));
        const rule = {
          name: b.name !== undefined ? str(b.name, 100) : (base ? base.name : ''),
          fromBankId: b.fromBankId !== undefined ? (b.fromBankId || null) : (base ? base.from_bank_id : null),
          toBankId: b.toBankId !== undefined ? (b.toBankId || null) : (base ? base.to_bank_id : null),
          amountMin: num(b.amountMin !== undefined ? b.amountMin : b.minAmount, base ? base.amount_min : 0),
          amountMax: num(b.amountMax !== undefined ? b.amountMax : b.maxAmount, base ? base.amount_max : null),
          fixedFee: num(b.fixedFee, base ? base.fixed_fee : 0),
          percent: num(b.percent, base ? base.percent : 0),
          minFee: num(b.minFee, base ? base.min_fee : 0),
          maxFee: num(b.maxFee, base ? base.max_fee : null),
          priority: num(b.priority, base ? base.priority : 0),
          active: b.active !== undefined ? !!b.active : (base ? !!base.is_active : true),
        };
        const bad = [rule.amountMin, rule.fixedFee, rule.percent, rule.minFee, rule.priority]
          .some((v) => !Number.isFinite(v) || v < 0) ||
          (rule.amountMax !== null && (!Number.isFinite(rule.amountMax) || rule.amountMax < rule.amountMin)) ||
          (rule.maxFee !== null && (!Number.isFinite(rule.maxFee) || rule.maxFee < 0)) ||
          (rule.maxFee !== null && rule.maxFee > 0 && rule.minFee > rule.maxFee) ||
          rule.percent > 100 ||
          (rule.fromBankId && !bankById(rule.fromBankId)) ||
          (rule.toBankId && !bankById(rule.toBankId));
        return bad ? null : rule;
      };
      if (pathname === '/api/admin/fee-rules' && method === 'GET') {
        if (need('fees.view')) return;
        const rows = db.prepare('SELECT * FROM fee_rules ORDER BY priority DESC, id DESC').all();
        return send(res, 200, { items: rows.map(feeRuleItem), currency: CURRENCY });
      }
      if (pathname === '/api/admin/fee-rules' && method === 'POST') {
        if (need('fees.manage')) return;
        const rule = parseFeeRule(await readJson(req), null);
        if (!rule) return err(res, 400, 'بيانات قاعدة الرسوم غير صحيحة');
        const info = db.prepare(`INSERT INTO fee_rules(name,from_bank_id,to_bank_id,amount_min,amount_max,fixed_fee,percent,min_fee,max_fee,priority,is_active,created_at,updated_at)
                                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(rule.name, rule.fromBankId, rule.toBankId, rule.amountMin, rule.amountMax, rule.fixedFee,
            rule.percent, rule.minFee, rule.maxFee, rule.priority, rule.active ? 1 : 0, now(), now());
        audit('employee', emp.id, emp.username, 'fee_rule_create', String(info.lastInsertRowid), 'ok', ip);
        return send(res, 201, feeRuleItem(db.prepare('SELECT * FROM fee_rules WHERE id=?').get(info.lastInsertRowid)));
      }
      if (seg.length === 4 && seg[2] === 'fee-rules' && (method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
        if (need('fees.manage')) return;
        const existing = db.prepare('SELECT * FROM fee_rules WHERE id=?').get(parseInt(seg[3], 10) || 0);
        if (!existing) return err(res, 404, 'قاعدة الرسوم غير موجودة');
        if (method === 'DELETE') {
          db.prepare('UPDATE fee_rules SET is_active=0, updated_at=? WHERE id=?').run(now(), existing.id);
          audit('employee', emp.id, emp.username, 'fee_rule_deactivate', String(existing.id), 'ok', ip);
          return send(res, 200, { ok: true, active: false });
        }
        const rule = parseFeeRule(await readJson(req), existing);
        if (!rule) return err(res, 400, 'بيانات قاعدة الرسوم غير صحيحة');
        db.prepare(`UPDATE fee_rules SET name=?,from_bank_id=?,to_bank_id=?,amount_min=?,amount_max=?,fixed_fee=?,
                    percent=?,min_fee=?,max_fee=?,priority=?,is_active=?,updated_at=? WHERE id=?`)
          .run(rule.name, rule.fromBankId, rule.toBankId, rule.amountMin, rule.amountMax, rule.fixedFee,
            rule.percent, rule.minFee, rule.maxFee, rule.priority, rule.active ? 1 : 0, now(), existing.id);
        audit('employee', emp.id, emp.username, 'fee_rule_update', String(existing.id), 'ok', ip);
        return send(res, 200, feeRuleItem(db.prepare('SELECT * FROM fee_rules WHERE id=?').get(existing.id)));
      }

      // ----- ads center -----
      const parseAd = (b, base) => {
        const ad = {
          title: b.title !== undefined ? str(b.title, 200) : (base ? base.title : ''),
          body: b.body !== undefined ? str(b.body, 2000) : (base ? base.body : ''),
          mediaType: b.mediaType !== undefined ? str(b.mediaType, 16) : (base ? base.media_type : 'text'),
          mediaUrl: b.mediaUrl !== undefined ? (str(b.mediaUrl, 1000) || null) : (base ? base.media_url : null),
          linkUrl: b.linkUrl !== undefined ? (str(b.linkUrl, 1000) || null) : (base ? base.link_url : null),
          placement: b.placement !== undefined ? str(b.placement, 32) : (base ? base.placement : 'home'),
          startsAt: b.startsAt !== undefined ? (b.startsAt || null) : (base ? base.starts_at : null),
          endsAt: b.endsAt !== undefined ? (b.endsAt || null) : (base ? base.ends_at : null),
          active: b.active !== undefined ? !!b.active : (base ? !!base.is_active : true),
          priority: b.priority !== undefined ? Number(b.priority) : (base ? base.priority : 0),
        };
        // Admin may not send mediaType: infer it from the uploaded file URL.
        if (ad.mediaUrl) ad.mediaType = inferMediaType(ad.mediaUrl, ad.mediaType);
        const urlOk = (u) => !u || /^https?:\/\//i.test(u) || /^\/api\/public\/ads-media\/[A-Za-z0-9._-]+$/.test(u);
        if ((!ad.title && !ad.mediaUrl) || !['image', 'video', 'text'].includes(ad.mediaType) ||
            !['home', 'transfer_success'].includes(ad.placement) || // never login/password/bank-data screens
            !urlOk(ad.mediaUrl) || !urlOk(ad.linkUrl) ||
            (ad.startsAt && ad.endsAt && ad.startsAt > ad.endsAt) ||
            !Number.isFinite(ad.priority)) return null;
        return ad;
      };
      if (pathname === '/api/admin/ads/upload' && method === 'POST') {
        if (need('ads.manage')) return;
        const buf = await readBody(req, 50 * 1024 * 1024);
        if (!buf.length) return err(res, 400, 'لم يتم استلام الملف');
        const img = sniffImage(buf);
        const isMp4 = buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp';
        const isWebm = buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
        const media = img ? { ...img, mediaType: 'image' }
          : isMp4 ? { mime: 'video/mp4', ext: 'mp4', mediaType: 'video' }
          : isWebm ? { mime: 'video/webm', ext: 'webm', mediaType: 'video' } : null;
        if (!media) return err(res, 400, 'الملف غير مدعوم — ارفع صورة JPEG/PNG/WebP أو فيديو MP4/WebM');
        let outBuf = buf, outMime = media.mime, outExt = media.ext;
        if (media.mediaType === 'image') {
          const opt = await optimizeAdImage(buf);
          if (opt) { outBuf = opt; outMime = 'image/webp'; outExt = 'webp'; }
        }
        const adsDir = path.join(DATA_DIR, 'ads-media');
        fs.mkdirSync(adsDir, { recursive: true });
        const fileName = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${outExt}`;
        fs.writeFileSync(path.join(adsDir, fileName), outBuf);
        db.prepare('INSERT OR REPLACE INTO ad_media(name,mime,data) VALUES(?,?,?)').run(fileName, outMime, outBuf);
        audit('employee', emp.id, emp.username, 'ad_media_upload', fileName, 'ok', ip,
          { mediaType: media.mediaType, size: outBuf.length, originalSize: buf.length });
        return send(res, 201, {
          ok: true, url: `/api/public/ads-media/${fileName}`,
          mediaUrl: `/api/public/ads-media/${fileName}`,
          mediaType: media.mediaType, mime: outMime, size: outBuf.length, originalSize: buf.length,
        });
      }
      if (pathname === '/api/admin/ads' && method === 'GET') {
        if (need('ads.view')) return;
        const rows = db.prepare('SELECT * FROM ads ORDER BY priority DESC, id DESC').all();
        return send(res, 200, { items: rows.map(adItem) });
      }
      if (pathname === '/api/admin/ads' && method === 'POST') {
        if (need('ads.manage')) return;
        const ad = parseAd(await readJson(req), null);
        if (!ad) return err(res, 400, 'بيانات الإعلان غير صحيحة (المواضع المسموحة: home أو transfer_success فقط)');
        const info = db.prepare(`INSERT INTO ads(title,body,media_type,media_url,link_url,placement,starts_at,ends_at,is_active,priority,created_at,updated_at)
                                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(ad.title, ad.body, ad.mediaType, ad.mediaUrl, ad.linkUrl, ad.placement,
            ad.startsAt, ad.endsAt, ad.active ? 1 : 0, ad.priority, now(), now());
        audit('employee', emp.id, emp.username, 'ad_create', String(info.lastInsertRowid), 'ok', ip);
        return send(res, 201, adItem(db.prepare('SELECT * FROM ads WHERE id=?').get(info.lastInsertRowid)));
      }
      if (seg.length === 4 && seg[2] === 'ads' && (method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
        if (need('ads.manage')) return;
        const existing = db.prepare('SELECT * FROM ads WHERE id=?').get(parseInt(seg[3], 10) || 0);
        if (!existing) return err(res, 404, 'الإعلان غير موجود');
        if (method === 'DELETE') {
          db.prepare('DELETE FROM ads WHERE id=?').run(existing.id);
          audit('employee', emp.id, emp.username, 'ad_delete', String(existing.id), 'ok', ip);
          return send(res, 200, { ok: true });
        }
        const ad = parseAd(await readJson(req), existing);
        if (!ad) return err(res, 400, 'بيانات الإعلان غير صحيحة');
        db.prepare(`UPDATE ads SET title=?,body=?,media_type=?,media_url=?,link_url=?,placement=?,starts_at=?,ends_at=?,is_active=?,priority=?,updated_at=? WHERE id=?`)
          .run(ad.title, ad.body, ad.mediaType, ad.mediaUrl, ad.linkUrl, ad.placement,
            ad.startsAt, ad.endsAt, ad.active ? 1 : 0, ad.priority, now(), existing.id);
        audit('employee', emp.id, emp.username, 'ad_update', String(existing.id), 'ok', ip);
        return send(res, 200, adItem(db.prepare('SELECT * FROM ads WHERE id=?').get(existing.id)));
      }

      // ----- support center + FAQ -----
      if (method === 'GET' && pathname === '/api/admin/support/tickets') {
        if (need('support.view')) return;
        const status = url.searchParams.get('status');
        let rows = db.prepare('SELECT * FROM support_tickets ORDER BY updated_at DESC LIMIT 300').all();
        if (status && status !== 'all') rows = rows.filter((t) => t.status === status);
        return send(res, 200, { items: rows.map((t) => ticketItem(t, false)) });
      }
      if (seg.length >= 5 && seg[2] === 'support' && seg[3] === 'tickets') {
        const ticket = db.prepare('SELECT * FROM support_tickets WHERE id=?').get(parseInt(seg[4], 10) || 0);
        if (!ticket) return err(res, 404, 'التذكرة غير موجودة');
        if (method === 'GET' && seg.length === 5) {
          if (need('support.view')) return;
          return send(res, 200, ticketItem(ticket, true));
        }
        if (method === 'POST' && seg.length === 6 && seg[5] === 'messages') {
          if (need('support.reply')) return;
          const b = await readJson(req);
          const body = str(b.body || b.message, 4000);
          if (!body) return err(res, 400, 'أدخل نص الرد');
          db.prepare(`INSERT INTO support_messages(ticket_id,sender_type,sender_id,sender_name,body,created_at)
                      VALUES(?,'employee',?,?,?,?)`).run(ticket.id, String(emp.id), emp.full_name || emp.username, body, now());
          db.prepare("UPDATE support_tickets SET status='answered', updated_at=? WHERE id=?").run(now(), ticket.id);
          notify('user', ticket.user_id, 'support_reply', 'رد جديد من الدعم',
            `تم الرد على تذكرتك: ${ticket.subject}`, ticket.id, { ticketId: ticket.id });
          audit('employee', emp.id, emp.username, 'support_reply', String(ticket.id), 'ok', ip);
          return send(res, 201, ticketItem(db.prepare('SELECT * FROM support_tickets WHERE id=?').get(ticket.id), true));
        }
        if (method === 'POST' && seg.length === 6 && seg[5] === 'status') {
          if (need('support.reply')) return;
          const b = await readJson(req);
          const next = str(b.status, 32);
          if (!['open', 'answered', 'closed'].includes(next)) return err(res, 400, 'حالة التذكرة غير صحيحة');
          db.prepare('UPDATE support_tickets SET status=?, updated_at=? WHERE id=?').run(next, now(), ticket.id);
          audit('employee', emp.id, emp.username, 'support_status', String(ticket.id), next, ip);
          return send(res, 200, ticketItem(db.prepare('SELECT * FROM support_tickets WHERE id=?').get(ticket.id), true));
        }
      }
      if (pathname === '/api/admin/faq' && method === 'GET') {
        if (need('support.view')) return;
        const items = db.prepare('SELECT * FROM faqs ORDER BY sort_order, id').all()
          .map((f) => ({ id: f.id, question: f.question, answer: f.answer, sortOrder: f.sort_order, active: !!f.is_active }));
        return send(res, 200, { items });
      }
      if (pathname === '/api/admin/faq' && method === 'POST') {
        if (need('faq.manage')) return;
        const b = await readJson(req);
        const question = str(b.question, 500); const answer = str(b.answer, 4000);
        if (!question || !answer) return err(res, 400, 'أدخل السؤال والإجابة');
        const info = db.prepare('INSERT INTO faqs(question,answer,sort_order,is_active,created_at,updated_at) VALUES(?,?,?,?,?,?)')
          .run(question, answer, Number(b.sortOrder) || 0, b.active === false ? 0 : 1, now(), now());
        audit('employee', emp.id, emp.username, 'faq_create', String(info.lastInsertRowid), 'ok', ip);
        return send(res, 201, { id: info.lastInsertRowid, question, answer });
      }
      if (seg.length === 4 && seg[2] === 'faq' && (method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
        if (need('faq.manage')) return;
        const existing = db.prepare('SELECT * FROM faqs WHERE id=?').get(parseInt(seg[3], 10) || 0);
        if (!existing) return err(res, 404, 'السؤال غير موجود');
        if (method === 'DELETE') {
          db.prepare('DELETE FROM faqs WHERE id=?').run(existing.id);
          audit('employee', emp.id, emp.username, 'faq_delete', String(existing.id), 'ok', ip);
          return send(res, 200, { ok: true });
        }
        const b = await readJson(req);
        db.prepare('UPDATE faqs SET question=?,answer=?,sort_order=?,is_active=?,updated_at=? WHERE id=?')
          .run(str(b.question, 500) || existing.question, str(b.answer, 4000) || existing.answer,
            b.sortOrder !== undefined ? Number(b.sortOrder) || 0 : existing.sort_order,
            b.active !== undefined ? (b.active ? 1 : 0) : existing.is_active, now(), existing.id);
        audit('employee', emp.id, emp.username, 'faq_update', String(existing.id), 'ok', ip);
        return send(res, 200, { ok: true });
      }

      // ----- employees + roles -----
      if (method === 'GET' && pathname === '/api/admin/roles') {
        if (need('employees.view')) return;
        return send(res, 200, {
          items: ROLES.map((role) => ({ role, permissions: ROLE_PERMISSIONS[role] })),
        });
      }
      if (pathname === '/api/admin/employees' && method === 'GET') {
        if (need('employees.view')) return;
        const rows = db.prepare('SELECT * FROM employees ORDER BY id').all();
        return send(res, 200, { items: rows.map(employeeItem) });
      }
      if (pathname === '/api/admin/employees' && method === 'POST') {
        if (need('employees.manage')) return;
        const b = await readJson(req);
        const username = str(b.username, 50);
        const role = str(b.role, 32);
        const password = typeof b.password === 'string' ? b.password : '';
        if (!validUsername(username)) return err(res, 400, 'اسم المستخدم: 3-30 حرفًا (حروف وأرقام و _ . -)');
        if (!ROLES.includes(role)) return err(res, 400, 'الدور غير صحيح');
        if (!strongPassword(password)) return err(res, 400, STRONG_MSG);
        if (db.prepare('SELECT id FROM employees WHERE username=? COLLATE NOCASE').get(username)) {
          return err(res, 409, 'اسم المستخدم مستخدم مسبقًا');
        }
        const info = db.prepare(`INSERT INTO employees(username,full_name,password_hash,role,must_change_password,created_at,updated_at)
                                 VALUES(?,?,?,?,1,?,?)`)
          .run(username, str(b.fullName, 100), hashPassword(password), role, now(), now());
        audit('employee', emp.id, emp.username, 'employee_create', username, role, ip);
        return send(res, 201, employeeItem(db.prepare('SELECT * FROM employees WHERE id=?').get(info.lastInsertRowid)));
      }
      if (method === 'POST' && seg.length === 5 && seg[2] === 'employees' && seg[4] === 'reset-password') {
        if (need('employees.manage')) return;
        const target = db.prepare('SELECT * FROM employees WHERE id=?').get(parseInt(seg[3], 10) || 0);
        if (!target) return err(res, 404, 'الموظف غير موجود');
        const b = await readJson(req);
        const pw = b.newPassword || b.password;
        if (!strongPassword(pw)) return err(res, 400, STRONG_MSG);
        db.prepare('UPDATE employees SET password_hash=?, must_change_password=1, token_version=token_version+1, updated_at=? WHERE id=?')
          .run(hashPassword(pw), now(), target.id);
        revokeAllSessions('employee', target.id);
        db.prepare('DELETE FROM employee_device_tokens WHERE employee_id=?').run(target.id);
        audit('employee', emp.id, emp.username, 'employee_reset_password', target.username, 'ok', ip);
        return send(res, 200, { ok: true });
      }
      if (seg.length === 4 && seg[2] === 'employees' && (method === 'PUT' || method === 'PATCH' || method === 'DELETE')) {
        if (need('employees.manage')) return;
        const target = db.prepare('SELECT * FROM employees WHERE id=?').get(parseInt(seg[3], 10) || 0);
        if (!target) return err(res, 404, 'الموظف غير موجود');
        if (method === 'DELETE') {
          if (target.id === emp.id) return err(res, 409, 'لا يمكنك تعطيل حسابك');
          if (target.role === 'super_admin' &&
              db.prepare("SELECT COUNT(*) n FROM employees WHERE role='super_admin' AND is_active=1").get().n <= 1) {
            return err(res, 409, 'لا يمكن تعطيل آخر مدير عام');
          }
          db.prepare('UPDATE employees SET is_active=0, token_version=token_version+1, updated_at=? WHERE id=?').run(now(), target.id);
          revokeAllSessions('employee', target.id);
          db.prepare('DELETE FROM employee_device_tokens WHERE employee_id=?').run(target.id);
          audit('employee', emp.id, emp.username, 'employee_deactivate', target.username, 'ok', ip);
          return send(res, 200, { ok: true, active: false });
        }
        const b = await readJson(req);
        const role = b.role !== undefined ? str(b.role, 32) : target.role;
        if (!ROLES.includes(role)) return err(res, 400, 'الدور غير صحيح');
        if (target.id === emp.id && role !== target.role) return err(res, 409, 'لا يمكنك تغيير دورك');
        let passwordHash = target.password_hash;
        let mustChange = target.must_change_password;
        if (b.password !== undefined) {
          if (!strongPassword(b.password)) return err(res, 400, STRONG_MSG);
          passwordHash = hashPassword(b.password);
          mustChange = 1;
          revokeAllSessions('employee', target.id);
        }
        db.prepare(`UPDATE employees SET full_name=?, role=?, is_active=?, password_hash=?,
                    must_change_password=?, updated_at=? WHERE id=?`)
          .run(b.fullName !== undefined ? str(b.fullName, 100) : target.full_name, role,
            b.active !== undefined ? (b.active ? 1 : 0) : target.is_active,
            passwordHash, mustChange, now(), target.id);
        if (b.active === false) {
          revokeAllSessions('employee', target.id);
          db.prepare('DELETE FROM employee_device_tokens WHERE employee_id=?').run(target.id);
        }
        if (b.password !== undefined) {
          db.prepare('DELETE FROM employee_device_tokens WHERE employee_id=?').run(target.id);
        }
        audit('employee', emp.id, emp.username, 'employee_update', target.username, role, ip);
        return send(res, 200, employeeItem(db.prepare('SELECT * FROM employees WHERE id=?').get(target.id)));
      }

      // ----- activation codes center -----
      if (method === 'GET' && pathname === '/api/admin/activation-codes') {
        if (need('activation.manage')) return;
        const items = db.prepare(`SELECT a.*, u.username, u.full_name FROM activation_codes a
                                  JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 200`).all()
          .map((a) => ({
            id: a.id, userId: a.user_id, username: a.username, fullName: a.full_name,
            purpose: a.purpose, expiresAt: new Date(a.expires_at).toISOString(),
            attempts: a.attempts, usedAt: a.used_at, revokedAt: a.revoked_at,
            active: !a.used_at && !a.revoked_at && a.expires_at > Date.now(),
            createdBy: a.created_by, createdAt: a.created_at,
          }));
        return send(res, 200, { items });
      }
      if (method === 'POST' && pathname === '/api/admin/activation-codes') {
        if (need('activation.manage')) return;
        const b = await readJson(req);
        const user = db.prepare('SELECT * FROM users WHERE id=?').get(str(b.userId, 64));
        if (!user) return err(res, 404, 'العميل غير موجود');
        if (user.status !== 'approved') return err(res, 409, 'لا يمكن إصدار رمز تفعيل قبل اعتماد الحساب');
        if (user.activated) return err(res, 409, 'الحساب مفعّل مسبقًا');
        const activation = issueActivationCode(user.id, emp.username);
        audit('employee', emp.id, emp.username, 'activation_issue', user.username, 'ok', ip);
        const message =
          `مرحبًا ${user.full_name}، رمز تفعيل حسابك في وصال: ${activation.code}\n` +
          'الرمز صالح 24 ساعة. لا تشاركه مع أي شخص.';
        return send(res, 201, {
          ok: true, activationCode: activation.code, activationExpiresAt: activation.expiresAt,
          whatsappLink: `https://wa.me/${user.mobile.replace('+', '')}?text=${encodeURIComponent(message)}`,
        });
      }
      if (method === 'POST' && pathname === '/api/admin/activation-codes/reissue') {
        if (need('activation.manage')) return;
        const b = await readJson(req);
        let user = null;
        const idRef = b.userId || b.customerId;
        // users.id is a UUID TEXT — never parseInt it (that made the id
        // lookup unmatchable and reissue depended on the mobile fallback).
        if (idRef) user = db.prepare('SELECT * FROM users WHERE id=? OR customer_number=? OR username=? COLLATE NOCASE')
          .get(String(idRef), String(idRef), String(idRef));
        if (!user && b.mobile) {
          const m = normalizeMobile(String(b.mobile));
          if (m) user = db.prepare('SELECT * FROM users WHERE mobile=?').get(m);
        }
        if (!user) return err(res, 404, 'العميل غير موجود');
        if (user.status !== 'approved') return err(res, 409, 'لا يمكن إصدار رمز تفعيل قبل اعتماد الحساب');
        if (user.activated) return err(res, 409, 'الحساب مفعّل مسبقًا');
        const activation = issueActivationCode(user.id, emp.username);
        audit('employee', emp.id, emp.username, 'activation_reissue', user.username, 'ok', ip);
        const message =
          `مرحبًا ${user.full_name}، رمز تفعيل حسابك في وصال: ${activation.code}\n` +
          'الرمز صالح 24 ساعة. لا تشاركه مع أي شخص.';
        return send(res, 201, {
          ok: true, activationCode: activation.code, code: activation.code,
          activationExpiresAt: activation.expiresAt, customerNumber: user.customer_number,
          whatsappLink: `https://wa.me/${user.mobile.replace('+', '')}?text=${encodeURIComponent(message)}`,
        });
      }
      if (method === 'POST' && seg.length === 5 && seg[2] === 'activation-codes' && seg[4] === 'revoke') {
        if (need('activation.manage')) return;
        const rec = db.prepare('SELECT * FROM activation_codes WHERE id=?').get(parseInt(seg[3], 10) || 0);
        if (!rec) return err(res, 404, 'رمز التفعيل غير موجود');
        db.prepare('UPDATE activation_codes SET revoked_at=? WHERE id=? AND used_at IS NULL').run(now(), rec.id);
        audit('employee', emp.id, emp.username, 'activation_revoke', String(rec.id), 'ok', ip);
        return send(res, 200, { ok: true });
      }
      if (method === 'DELETE' && seg.length === 4 && seg[2] === 'activation-codes') {
        if (need('activation.manage')) return;
        const rec = db.prepare('SELECT * FROM activation_codes WHERE id=?').get(parseInt(seg[3], 10) || 0);
        if (!rec) return err(res, 404, 'رمز التفعيل غير موجود');
        db.prepare('UPDATE activation_codes SET revoked_at=? WHERE id=? AND used_at IS NULL').run(now(), rec.id);
        audit('employee', emp.id, emp.username, 'activation_revoke', String(rec.id), 'ok', ip);
        return send(res, 200, { ok: true });
      }

      // ----- broadcast -----
      if (pathname === '/api/admin/broadcasts' && method === 'GET') {
        if (need('broadcast.send')) return;
        const items = db.prepare('SELECT * FROM broadcasts ORDER BY id DESC LIMIT 100').all()
          .map((x) => ({
            id: x.id, title: x.title, body: x.body, audience: x.audience,
            recipientCount: x.recipient_count, createdBy: x.created_by, createdAt: x.created_at,
          }));
        return send(res, 200, { items });
      }
      if (pathname === '/api/admin/broadcasts' && method === 'POST') {
        if (need('broadcast.send')) return;
        const b = await readJson(req);
        const title = str(b.title, 200); const body = str(b.body, 2000);
        const audience = str(b.audience, 32) || 'all';
        if (!title || !body) return err(res, 400, 'أدخل عنوان الإشعار ونصه');
        if (!['all', 'approved', 'pending'].includes(audience)) return err(res, 400, 'الجمهور غير صحيح');
        const where = audience === 'approved' ? "status='approved'"
          : audience === 'pending' ? "status IN ('pending','verifying','needs_data')" : '1=1';
        const recipients = db.prepare(`SELECT id FROM users WHERE ${where}`).all();
        const info = db.prepare(`INSERT INTO broadcasts(title,body,audience,recipient_count,created_by,created_at)
                                 VALUES(?,?,?,?,?,?)`)
          .run(title, body, audience, recipients.length, emp.username, now());
        for (const r of recipients) {
          notify('user', r.id, 'broadcast', title, body, info.lastInsertRowid, null, info.lastInsertRowid);
        }
        audit('employee', emp.id, emp.username, 'broadcast', String(info.lastInsertRowid), audience, ip,
          { recipients: recipients.length });
        return send(res, 201, {
          ok: true, id: info.lastInsertRowid,
          recipientCount: recipients.length, recipients: recipients.length,
        });
      }

      // ----- app version / maintenance settings -----
      if (pathname === '/api/admin/settings' && method === 'GET') {
        if (need('settings.manage')) return;
        const maint = maintenance();
        return send(res, 200, {
          whatsappUrl: WHATSAPP_URL, currency: CURRENCY,
          maintenance: maint, maintenanceMode: !!maint.enabled,
          maintenanceMessage: maint.message || '',
          appVersion: appVersionInfo(),
          pushConfigured: fcm.configured(), demo: true,
        });
      }
      if (pathname === '/api/admin/settings' && (method === 'PUT' || method === 'PATCH')) {
        if (need('settings.manage')) return;
        const b = await readJson(req);
        if (b.appVersion !== undefined) {
          if (updateUrlChangeForbidden(emp, b.appVersion || {})) {
            return err(res, 403, 'تغيير رابط التحديث للمدير العام فقط',
              { code: 'FORBIDDEN', permission: 'super_admin', role: emp.role });
          }
          if (!validUpdateUrl(str((b.appVersion || {}).updateUrl, 1000).trim())) {
            return err(res, 400, 'رابط التحديث غير مسموح: يجب أن يكون https من muse.ai أو github.com');
          }
        }
        if (b.maintenance !== undefined || b.maintenanceMode !== undefined ||
            b.maintenanceMessage !== undefined) {
          const m = (b.maintenance && typeof b.maintenance === 'object') ? b.maintenance : {};
          const cur = maintenance();
          setSetting('maintenance', JSON.stringify({
            enabled: b.maintenanceMode !== undefined ? !!b.maintenanceMode
              : (m.enabled !== undefined ? !!m.enabled : !!cur.enabled),
            message: b.maintenanceMessage !== undefined ? str(b.maintenanceMessage, 500)
              : (m.message !== undefined ? str(m.message, 500) : (cur.message || '')),
          }));
        }
        if (b.appVersion !== undefined) saveAppVersion(b.appVersion || {});
        audit('employee', emp.id, emp.username, 'settings_update', 'settings', 'ok', ip);
        return send(res, 200, { ok: true, maintenance: maintenance(), appVersion: appVersionInfo() });
      }

      // app updates center (admin app contract)
      if (pathname === '/api/admin/app-version' && method === 'GET') {
        if (need('settings.manage')) return;
        return send(res, 200, { appVersion: appVersionInfo(), ...appVersionInfo() });
      }
      if (pathname === '/api/admin/app-version' && (method === 'PUT' || method === 'PATCH' || method === 'POST')) {
        if (need('settings.manage')) return;
        const v = await readJson(req);
        if (updateUrlChangeForbidden(emp, v)) {
          return err(res, 403, 'تغيير رابط التحديث للمدير العام فقط',
            { code: 'FORBIDDEN', permission: 'super_admin', role: emp.role });
        }
        saveAppVersion(v); // validates https + host allowlist (400 on reject)
        audit('employee', emp.id, emp.username, 'app_version_update', 'app_version', 'ok', ip);
        return send(res, 200, { ok: true, appVersion: appVersionInfo() });
      }

      // ----- reports CSV / Excel(xlsx) / PDF -----
      if (method === 'GET' && pathname === '/api/admin/reports') {
        // admin app contract: ?type=transfers|customers|fees|audit&format=csv|xlsx|pdf&from=&to=
        if (need('reports.view')) return;
        const type = url.searchParams.get('type') || 'transfers';
        const typePerm = { audit: 'audit.view', customers: 'customers.view',
          transfers: 'transfers.view', fees: 'transfers.view' }[type] || 'transfers.view';
        if (need(typePerm)) return;
        const format = (url.searchParams.get('format') || 'csv').toLowerCase();
        const fromDate = url.searchParams.get('from'); const toDate = url.searchParams.get('to');
        const inRange = (ts) => (!fromDate || ts >= fromDate) && (!toDate || ts <= toDate + 'T23:59:59.999Z');
        let headers; let dataRows;
        if (type === 'customers') {
          headers = ['ID', 'Customer Number', 'Full Name', 'Username', 'Mobile', 'Status', 'Activated', 'Created At'];
          dataRows = db.prepare('SELECT * FROM users ORDER BY id DESC LIMIT 5000').all()
            .filter((u) => inRange(u.created_at))
            .map((u) => [u.id, u.customer_number || '', u.full_name, u.username, u.mobile, u.status,
              u.activated ? 'yes' : 'no', u.created_at]);
        } else if (type === 'fees') {
          headers = ['Reference', 'Date', 'Amount YER', 'Fee YER', 'Total YER', 'Status'];
          dataRows = db.prepare('SELECT * FROM transfers ORDER BY id DESC LIMIT 5000').all()
            .filter((t) => inRange(t.created_at))
            .map((t) => [t.reference, t.created_at, t.amount, t.fee, t.total, t.status]);
        } else if (type === 'audit') {
          headers = ['ID', 'Date', 'Actor', 'Action', 'Target', 'Result'];
          dataRows = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 5000').all()
            .filter((a) => inRange(a.created_at))
            .map((a) => [a.id, a.created_at, a.actor_name || '', a.action, a.target || '', a.result || '']);
        } else {
          headers = ['Reference', 'Date', 'Customer', 'Mobile', 'From Bank', 'From Account', 'To Bank', 'To Account',
            'Beneficiary', 'Amount YER', 'Fee YER', 'Total YER', 'Status', 'Completed At'];
          dataRows = db.prepare('SELECT * FROM transfers ORDER BY id DESC LIMIT 5000').all()
            .filter((t) => inRange(t.created_at))
            .map((t) => {
              const u = db.prepare('SELECT full_name,mobile FROM users WHERE id=?').get(t.user_id) || {};
              const full = hasPerm(emp, 'transfers.execute') ||
                emp.role === 'admin' || emp.role === 'super_admin';
              return [t.reference, t.created_at, u.full_name || '', u.mobile || '',
                (bankById(t.from_bank_id) || {}).name_ar || t.from_bank_id,
                full ? t.from_account : maskAccount(t.from_account),
                (bankById(t.to_bank_id) || {}).name_ar || t.to_bank_id,
                full ? t.to_account : maskAccount(t.to_account),
                t.beneficiary_name, t.amount, t.fee, t.total, t.status, t.completed_at || ''];
            });
        }
        audit('employee', emp.id, emp.username, 'report_export', `${type}.${format}`, 'ok', ip, { rows: dataRows.length });
        if (format === 'xlsx') {
          return sendFile(res, 200, buildXlsx(headers, dataRows),
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `wesal-${type}.xlsx`);
        }
        if (format === 'pdf') {
          const lines = [[`Generated: ${now()}`, 11, false], [`Rows: ${dataRows.length}`, 12, true], ['', 12, false],
            ...dataRows.slice(0, 30).map((r) => [r.join('  |  '), 10, false])];
          return sendFile(res, 200, buildPdf('WESAL', `${type} report - demo prototype`, lines),
            'application/pdf', `wesal-${type}-report.pdf`);
        }
        return sendFile(res, 200, buildCsv(headers, dataRows), 'text/csv; charset=utf-8', `wesal-${type}.csv`);
      }
      if (method === 'GET' && seg.length === 4 && seg[2] === 'reports' &&
          ['transfers.csv', 'transfers.xlsx', 'transfers.pdf', 'summary'].includes(seg[3])) {
        if (need('reports.view')) return;
        if (need('transfers.view')) return;
        const status = url.searchParams.get('status');
        const fromDate = url.searchParams.get('from'); const toDate = url.searchParams.get('to');
        let rows = db.prepare('SELECT * FROM transfers ORDER BY id DESC LIMIT 5000').all();
        if (status && status !== 'all') rows = rows.filter((t) => t.status === status);
        if (fromDate) rows = rows.filter((t) => t.created_at >= fromDate);
        if (toDate) rows = rows.filter((t) => t.created_at <= toDate + 'T23:59:59.999Z');
        const totals = {
          count: rows.length,
          amount: round2(rows.reduce((s, t) => s + t.amount, 0)),
          fees: round2(rows.reduce((s, t) => s + t.fee, 0)),
          total: round2(rows.reduce((s, t) => s + t.total, 0)),
          currency: CURRENCY,
        };
        audit('employee', emp.id, emp.username, 'report_export', seg[3], 'ok', ip, { rows: rows.length });
        if (seg[3] === 'summary') return send(res, 200, { totals, status: status || 'all' });
        const headers = ['Reference', 'Date', 'Customer', 'Mobile', 'From Bank', 'From Account', 'To Bank', 'To Account',
          'Beneficiary', 'Amount YER', 'Fee YER', 'Total YER', 'Status', 'Completed At'];
        const dataRows = rows.map((t) => {
          const u = db.prepare('SELECT full_name,mobile FROM users WHERE id=?').get(t.user_id) || {};
          const full = hasPerm(emp, 'transfers.execute') ||
            emp.role === 'admin' || emp.role === 'super_admin';
          return [t.reference, t.created_at, u.full_name || '', u.mobile || '',
            (bankById(t.from_bank_id) || {}).name_ar || t.from_bank_id,
            full ? t.from_account : maskAccount(t.from_account),
            (bankById(t.to_bank_id) || {}).name_ar || t.to_bank_id,
            full ? t.to_account : maskAccount(t.to_account),
            t.beneficiary_name, t.amount, t.fee, t.total, t.status, t.completed_at || ''];
        });
        if (seg[3] === 'transfers.csv') {
          return sendFile(res, 200, buildCsv(headers, dataRows), 'text/csv; charset=utf-8', 'wesal-transfers.csv');
        }
        if (seg[3] === 'transfers.xlsx') {
          return sendFile(res, 200, buildXlsx(headers, dataRows),
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'wesal-transfers.xlsx');
        }
        const lines = [
          [`Generated: ${now()}`, 11, false],
          [`Filter status: ${status || 'all'}   Rows: ${totals.count}`, 12, true],
          [`Total Amount: ${totals.amount.toFixed(2)} YER`, 12, false],
          [`Total Fees: ${totals.fees.toFixed(2)} YER`, 12, false],
          [`Grand Total: ${totals.total.toFixed(2)} YER`, 12, true],
          ['', 12, false],
          ...rows.slice(0, 30).map((t) => [
            `${t.reference}  ${t.amount.toFixed(2)} + fee ${t.fee.toFixed(2)} = ${t.total.toFixed(2)} YER  [${t.status}]`, 10, false]),
          ...(rows.length > 30 ? [[`... and ${rows.length - 30} more rows (export CSV/XLSX for full data)`, 10, false]] : []),
        ];
        return sendFile(res, 200, buildPdf('WESAL', 'Transfers Report - demo prototype', lines),
          'application/pdf', 'wesal-transfers-report.pdf');
      }

      // ----- admin notifications + audit -----
      if (method === 'GET' && pathname === '/api/admin/notifications') {
        if (need('notifications.view')) return;
        const items = db.prepare("SELECT * FROM notifications WHERE audience='admin' ORDER BY id DESC LIMIT 200")
          .all().map(notificationItem);
        return send(res, 200, { items, unread: items.filter((i) => !i.read).length });
      }
      if (method === 'POST' && pathname === '/api/admin/notifications/read') {
        if (need('notifications.view')) return;
        const b = await readJson(req);
        if (Array.isArray(b.ids) && b.ids.length) {
          const ids = b.ids.slice(0, 200).map((n) => parseInt(n, 10) || 0);
          db.prepare(`UPDATE notifications SET is_read=1 WHERE audience='admin' AND id IN (${ids.map(() => '?').join(',')})`)
            .run(...ids);
        } else {
          db.prepare("UPDATE notifications SET is_read=1 WHERE audience='admin'").run();
        }
        return send(res, 200, { ok: true });
      }
      if (method === 'GET' && pathname === '/api/admin/audit/verify') {
        if (need('audit.view')) return;
        return send(res, 200, verifyAuditChain());
      }
      if (method === 'GET' && pathname === '/api/admin/audit') {
        if (need('audit.view')) return;
        const items = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200').all()
          .map((a) => ({
            id: a.id, prevHash: a.prev_hash, hash: a.hash,
            actorType: a.actor_type, actorId: a.actor_id, actorName: a.actor_name,
            action: a.action, target: a.target, result: a.result,
            details: a.details ? JSON.parse(a.details) : null,
            ip: a.ip, createdAt: a.created_at,
          }));
        return send(res, 200, { items, chain: verifyAuditChain() });
      }
      return err(res, 404, 'المسار غير موجود');
    }

    return err(res, 404, 'المسار غير موجود');
  } catch (e) {
    if (e && e.status === 413) return err(res, 413, 'حجم الملف كبير جدًا، الحد الأقصى 10 ميجابايت');
    if (e && e.expose && e.status) return err(res, e.status, e.message);
    if (e && e.status === 400) return err(res, 400, 'بيانات غير صحيحة');
    console.error(e);
    if (!res.headersSent) return err(res, 500, 'حدث خطأ في الخادم، حاول لاحقًا');
    res.end();
  } finally {
    // Debounced B2 snapshot after every successful mutation, so a redeploy
    // minutes later cannot lose the admin account / activation requests.
    try {
      if (req.method && req.method !== 'GET' && req.method !== 'OPTIONS' &&
          res._wesalCode && res._wesalCode < 400) persistence.scheduleSnapshot(2000);
    } catch { /* backup must never break a request */ }
  }
});

// Persist every FCM result so health survives redeploys (last:null hid failures).
const _sendToTokens = fcm.sendToTokens.bind(fcm);
fcm.sendToTokens = async (...args) => {
  const r = await _sendToTokens(...args);
  try { setSetting('push_last', JSON.stringify({ at: now(), ...r })); } catch { /* ignore */ }
  return r;
};
fcm.getLastResult = () => getJsonSetting('push_last', null);

function start(port) {
  const p = port || PORT;
  if (!server.listening) {
    server.listen(p, () => {
      console.log(`wesal-server v${VERSION} listening on :${p} (demo, data: ${DATA_DIR})`);
    });
  }
  return server;
}
if (require.main === module) start(PORT);
module.exports = {
  server, start, db, persistence, rotateRefresh, computeFee, matchFeeRule, normalizeMobile, buildReceiptPdf,
  receiptData, verifyAuditChain, ROLE_PERMISSIONS, ROLES,
  ACCOUNT_STATUSES, TRANSFER_STATUSES, TRANSFER_TRANSITIONS, WHATSAPP_URL,
  bankIntegration: bank, BANK_ACCOUNT_STATUSES: bank.BANK_ACCOUNT_STATUSES,
  validUpdateUrl, saveAppVersion, appVersionInfo, changeTransferStatus,
};
