'use strict';
/*
 * WESAL permanent DB persistence for the free tier (ephemeral disk resets
 * the SQLite file on every redeploy — live incident 2026-12-13: admin
 * account + first activation request vanished). Adapted from NIRAV.
 *
 * Route: SQLite snapshot (VACUUM INTO) uploaded to the owner's S3 /
 * Backblaze B2 bucket (free 10 GB), restored on boot when the local DB
 * is missing. Zero dependencies.
 *
 * Lessons from the incidents, all enforced here:
 *  1. A 403 on restore is NOT "empty bucket" — B2 returns 404/NoSuchKey
 *     for a missing object when the key may read it; 403 means bad
 *     signature/credentials/permissions. Treating 403 as empty masked
 *     the real failure while uploads failed silently too.
 *  2. Periodic-only snapshots (first +30s, then 5 min) lose data when a
 *     deploy lands inside the window. Snapshot immediately after admin
 *     setup and debounced after every admin mutation, plus on SIGTERM.
 *  3. A fresh empty DB must never overwrite a good remote snapshot
 *     (restore transiently failed → first snapshot would destroy it).
 *  4. Failures must be visible: status (lastUploadAt/lastError with the
 *     S3 error code, no secrets) is exposed on the admin-only health route.
 *  5. Snapshots are AES-256-GCM encrypted (key from WESAL_BACKUP_KEY, else
 *     JWT_SECRET env). Legacy plaintext snapshots restore once for migration;
 *     every new snapshot is encrypted. A tampered snapshot fails restore.
 *  6. Fail closed: when backup is configured but restore FAILED (bad creds,
 *     tamper, timeout, http endpoint), the DB lineage is 'failed' — admin
 *     setup is refused (503) and snapshots never overwrite the remote copy.
 *
 * Enable by setting env: BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET,
 * S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY (optional BACKUP_S3_KEY,
 * BACKUP_S3_REGION, BACKUP_INTERVAL_SEC). Inert when unset.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** SigV4 signing region derived from the endpoint host. Backblaze B2
 *  endpoints look like s3.us-east-005.backblazeb2.com and REQUIRE that
 *  region in the credential scope ('auto' → 403 SignatureDoesNotMatch).
 *  Cloudflare R2 uses 'auto'. */
function deriveRegion(endpoint) {
  let host = '';
  try { host = new URL(endpoint).host; } catch { return 'auto'; }
  const m = host.match(/^s3[.-]([a-z0-9-]+)\.(?:backblazeb2|amazonaws)\.com$/i);
  if (m) return m[1];
  return 'auto';
}

function backupConfig(env = process.env) {
  let endpoint = (env.BACKUP_S3_ENDPOINT || '').trim().replace(/\/$/, '');
  const bucket = (env.BACKUP_S3_BUCKET || '').trim();
  const accessKey = (env.S3_ACCESS_KEY_ID || '').trim();
  const secretKey = (env.S3_SECRET_ACCESS_KEY || '').trim();
  if (!endpoint || !bucket || !accessKey || !secretKey) return null;
  // Force https: an explicit http:// endpoint is configured-but-invalid
  // (fail closed on restore/snapshot), never silently downgraded.
  const insecure = /^http:\/\//i.test(endpoint);
  if (!/^https?:\/\//i.test(endpoint)) endpoint = 'https://' + endpoint;
  // Tolerate endpoint pasted with the bucket already in the path
  // (…backblazeb2.com/nirav-backup) — otherwise the object path doubles
  // the bucket and every request 403/404s.
  try {
    const u = new URL(endpoint);
    if (u.pathname === '/' + bucket) { u.pathname = '/'; endpoint = u.origin; }
  } catch { /* keep as-is; signing will surface the error */ }
  const envRegion = (env.BACKUP_S3_REGION || '').trim();
  return {
    endpoint, bucket, accessKey, secretKey, insecure,
    region: (envRegion && envRegion !== 'auto') ? envRegion : deriveRegion(endpoint),
    key: env.BACKUP_S3_KEY || 'wesal-backup/wesal.db',
    intervalSec: Math.max(60, parseInt(env.BACKUP_INTERVAL_SEC || '300', 10) || 300),
  };
}

function s3Sign(method, url, payloadHash, cfg, now = new Date()) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const headers = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonicalHeaders = Object.keys(headers).sort().map((k) => `${k}:${headers[k]}\n`).join('');
  const canonical = [method, url.pathname, url.search.replace(/^\?/, ''),
    canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope,
    crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
  const k = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
  const signingKey = k(k(k(k('AWS4' + cfg.secretKey, dateStamp), cfg.region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(toSign).digest('hex');
  headers.Authorization =
    `AWS4-HMAC-SHA256 Credential=${cfg.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

function objectUrl(cfg) {
  return new URL(`${cfg.endpoint}/${cfg.bucket}/${cfg.key.split('/').map(encodeURIComponent).join('/')}`);
}

/* ---- observable status (no secrets; S3 error codes only) ---- */
const status = {
  configured: false, lastUploadAt: null, lastUploadBytes: null,
  lastError: null, lastErrorAt: null,
  lastRestoreAt: null, lastRestoreResult: null,
  uploads: 0, failures: 0,
  // lineage: unknown|not-configured|local|restored|no-snapshot|failed.
  // 'failed' = backup configured but restore failed -> setup + snapshot
  // are refused so a fresh DB can never take over / overwrite the real one.
  lineage: 'unknown', restoreFailed: false,
};
function getStatus() { return { ...status }; }
function isRestoreFailed() { return !!status.restoreFailed; }
function markRestoreFailed(reason) {
  status.lineage = 'failed';
  status.restoreFailed = true;
  status.lastRestoreResult = 'failed';
  recordError(new Error(reason || 'backup restore failed'));
}
function recordError(e) {
  status.lastError = String(e && e.message || e).slice(0, 300);
  status.lastErrorAt = new Date().toISOString();
  status.failures++;
}

/** Extract the S3 <Code> from an error body — distinguishes
 *  NoSuchKey (empty) from SignatureDoesNotMatch / InvalidAccessKeyId /
 *  AccessDenied (real failure). Never returns key material. */
async function s3ErrorCode(r) {
  try {
    const text = await r.text();
    const m = text.match(/<Code>([^<]+)<\/Code>/);
    return m ? m[1] : '';
  } catch { return ''; }
}

/* ---- snapshot encryption: AES-256-GCM ----
 * Wire format: magic 'WESALBK1' (8) | iv (12) | auth tag (16) | ciphertext.
 * Key: sha256 domain-separated derivation from WESAL_BACKUP_KEY env, else
 * JWT_SECRET env (render.yaml generateValue -> always present in prod).
 * No key env -> refuse to upload plaintext (snapshot fails, recorded). */
const SNAPSHOT_MAGIC = Buffer.from('WESALBK1', 'ascii');
const SQLITE_MAGIC = 'SQLite format 3';
function backupKey(env = process.env) {
  const secret = (env.WESAL_BACKUP_KEY || '').trim() || (env.JWT_SECRET || '').trim();
  if (!secret) return null;
  return crypto.createHash('sha256').update('wesal-backup-snapshot-v1:' + secret).digest();
}
function encryptSnapshot(plain, env = process.env) {
  const key = backupKey(env);
  if (!key) throw new Error('backup encryption key missing (set WESAL_BACKUP_KEY or JWT_SECRET)');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([SNAPSHOT_MAGIC, iv, cipher.getAuthTag(), enc]);
}
/** Decrypt new format; accept legacy plaintext SQLite ONCE for migration
 *  (next snapshot is encrypted). Tampered/unknown data throws. */
function decryptSnapshot(buf, env = process.env) {
  if (buf.length >= SNAPSHOT_MAGIC.length &&
      buf.subarray(0, SNAPSHOT_MAGIC.length).equals(SNAPSHOT_MAGIC)) {
    const key = backupKey(env);
    if (!key) throw new Error('backup encryption key missing (set WESAL_BACKUP_KEY or JWT_SECRET)');
    const iv = buf.subarray(8, 20);
    const tag = buf.subarray(20, 36);
    const enc = buf.subarray(36);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    let plain;
    try {
      plain = Buffer.concat([decipher.update(enc), decipher.final()]);
    } catch {
      throw new Error('backup snapshot failed authentication (tampered or wrong key)');
    }
    if (plain.length < 100 || plain.subarray(0, 15).toString() !== SQLITE_MAGIC) {
      throw new Error('decrypted backup snapshot is not a SQLite database');
    }
    return plain;
  }
  if (buf.length >= 100 && buf.subarray(0, 15).toString() === SQLITE_MAGIC) {
    return buf; // legacy plaintext snapshot: migration path, re-encrypted on next snapshot
  }
  throw new Error('backup snapshot is not a recognized WESAL snapshot');
}

async function uploadSnapshot(cfg, file, fetchImpl = fetch, env = process.env) {
  if (cfg.insecure) throw new Error('backup endpoint must use https');
  const body = encryptSnapshot(fs.readFileSync(file), env);
  const hash = crypto.createHash('sha256').update(body).digest('hex');
  const url = objectUrl(cfg);
  const headers = { ...s3Sign('PUT', url, hash, cfg),
    'content-length': String(body.length), 'content-type': 'application/octet-stream' };
  const r = await fetchImpl(url, { method: 'PUT', headers, body,
    signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`backup upload HTTP ${r.status} ${await s3ErrorCode(r)}`.trim());
  return body.length;
}

/** Signed HEAD: does a snapshot object exist, and how big? */
async function headSnapshot(cfg, fetchImpl = fetch) {
  const url = objectUrl(cfg);
  const emptyHash = crypto.createHash('sha256').update('').digest('hex');
  const r = await fetchImpl(url, { method: 'HEAD',
    headers: s3Sign('HEAD', url, emptyHash, cfg), signal: AbortSignal.timeout(10000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`backup head HTTP ${r.status} ${await s3ErrorCode(r)}`.trim());
  const len = r.headers && r.headers.get ? parseInt(r.headers.get('content-length') || '0', 10) : 0;
  return { bytes: len || null };
}

async function downloadSnapshot(cfg, destFile, fetchImpl = fetch, env = process.env) {
  if (cfg.insecure) throw new Error('backup endpoint must use https');
  const url = objectUrl(cfg);
  const emptyHash = crypto.createHash('sha256').update('').digest('hex');
  const r = await fetchImpl(url, { method: 'GET', headers: s3Sign('GET', url, emptyHash, cfg),
    signal: AbortSignal.timeout(10000) });
  if (r.status === 404) return false; // genuinely no snapshot yet
  if (!r.ok) {
    const code = await s3ErrorCode(r);
    if (code === 'NoSuchKey') return false;
    // 403 SignatureDoesNotMatch/AccessDenied/InvalidAccessKeyId etc.:
    // a real failure — surface it, do NOT pretend the bucket is empty.
    throw new Error(`backup download HTTP ${r.status} ${code}`.trim());
  }
  const buf = decryptSnapshot(Buffer.from(await r.arrayBuffer()), env);
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile + '.restore-tmp', buf);
  fs.renameSync(destFile + '.restore-tmp', destFile);
  return true;
}

/** Restore before the DB is opened. Returns true when a snapshot was
 *  restored. NEVER throws. When backup is configured but restore fails,
 *  lineage becomes 'failed' (fail closed: no fresh setup, no snapshot
 *  overwrite) instead of silently starting fresh. A genuinely missing
 *  snapshot (404/NoSuchKey) is a legitimate first run. */
async function restoreIfNeeded(dataDir, env = process.env, fetchImpl = fetch) {
  const cfg = backupConfig(env);
  status.configured = !!cfg;
  if (!cfg) {
    status.lastRestoreResult = 'not-configured';
    status.lineage = 'not-configured'; status.restoreFailed = false;
    return false;
  }
  status.lastRestoreAt = new Date().toISOString();
  try {
    if (cfg.insecure) throw new Error('backup endpoint must use https');
    const dbFile = path.join(dataDir, 'wesal.db');
    if (fs.existsSync(dbFile) && fs.statSync(dbFile).size > 0) {
      status.lastRestoreResult = 'local-db-exists';
      status.lineage = 'local'; status.restoreFailed = false;
      return false;
    }
    const ok = await downloadSnapshot(cfg, dbFile, fetchImpl, env);
    status.lastRestoreResult = ok ? 'restored' : 'no-snapshot';
    status.lineage = ok ? 'restored' : 'no-snapshot';
    status.restoreFailed = false;
    if (ok) console.log('[persistence] database restored from backup snapshot');
    return ok;
  } catch (e) {
    status.lastRestoreResult = 'failed';
    status.lineage = 'failed'; status.restoreFailed = true;
    recordError(e);
    console.error('[persistence] restore FAILED (fail-closed: setup/snapshot refused):', e.message);
    return false;
  }
}

/* Active backup handle so request handlers can trigger snapshots. */
let active = null;
function scheduleSnapshot(delayMs = 2000) { if (active) active.schedule(delayMs); }
function snapshotNow(reason) { return active ? active.snapshot(reason) : Promise.resolve(false); }

/** Periodic + on-demand snapshot upload. db: node:sqlite DatabaseSync. */
function startBackups(db, dataDir, env = process.env, fetchImpl = fetch) {
  const cfg = backupConfig(env);
  status.configured = !!cfg;
  if (!cfg) return null;
  if (cfg.insecure) {
    // Configured but http: fail closed exactly like a failed restore.
    if (status.lineage !== 'local' && status.lineage !== 'restored') {
      status.lineage = 'failed'; status.restoreFailed = true;
    }
    recordError(new Error('backup endpoint must use https'));
    console.error('[persistence] BACKUP_S3_ENDPOINT must use https — backups disabled (fail-closed)');
    return null;
  }
  let running = false;
  let pendingTimer = null;
  let shuttingDown = false;

  function localEmployeeCount() {
    try { return db.prepare('SELECT COUNT(*) c FROM employees').get().c; } catch { return -1; }
  }

  async function snapshot(reason = 'periodic') {
    if (running) { schedule(3000); return false; }
    running = true;
    const tmp = path.join(dataDir, 'backup-snapshot.db');
    try {
      // Fail closed: a DB whose restore failed is not restored lineage —
      // never snapshot it over the real remote copy.
      if (status.restoreFailed) {
        console.error('[persistence] skipping snapshot: restore failed earlier (fail-closed)');
        return false;
      }
      // Guard: never let a fresh empty DB (master admin not set up yet, e.g.
      // restore just failed) overwrite an existing remote snapshot.
      if (localEmployeeCount() === 0) {
        const head = await headSnapshot(cfg, fetchImpl).catch(() => null);
        if (head) {
          console.error('[persistence] skipping snapshot: local DB has no employee (setup not done) but a remote snapshot exists (refusing to overwrite)');
          return false;
        }
      }
      fs.rmSync(tmp, { force: true });
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      let bytes;
      try {
        bytes = await uploadSnapshot(cfg, tmp, fetchImpl, env);
      } catch (e) {
        await new Promise((r) => setTimeout(r, 2000)); // one retry
        bytes = await uploadSnapshot(cfg, tmp, fetchImpl, env);
      }
      // Verify the object really landed (size match when reported).
      const head = await headSnapshot(cfg, fetchImpl).catch(() => null);
      if (head && head.bytes && head.bytes !== bytes)
        throw new Error(`backup verify size mismatch head=${head.bytes} uploaded=${bytes}`);
      status.lastUploadAt = new Date().toISOString();
      status.lastUploadBytes = bytes;
      status.lastError = null; status.lastErrorAt = null;
      status.uploads++;
      console.log(`[persistence] backup snapshot uploaded (${bytes} bytes, ${reason})`);
      return true;
    } catch (e) {
      recordError(e);
      console.error('[persistence] backup failed:', e.message);
      return false;
    } finally {
      fs.rmSync(tmp, { force: true });
      running = false;
    }
  }

  function schedule(delayMs = 2000) {
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => { pendingTimer = null; snapshot('mutation'); }, delayMs);
    pendingTimer.unref();
  }

  const timer = setInterval(() => snapshot('periodic'), cfg.intervalSec * 1000);
  timer.unref();
  const first = setTimeout(() => snapshot('boot'), 5000);
  first.unref();

  // Render sends SIGTERM before replacing the instance: flush a final
  // snapshot (bounded), then exit so the deploy proceeds.
  async function onSignal(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[persistence] ${sig}: final snapshot before shutdown…`);
    try {
      await Promise.race([snapshot('shutdown'),
        new Promise((r) => setTimeout(r, 20000))]);
    } catch { /* snapshot() never throws */ }
    process.exit(0);
  }
  const onTerm = () => onSignal('SIGTERM');
  const onInt = () => onSignal('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);

  const handle = {
    snapshot, schedule,
    stop: () => {
      clearInterval(timer); clearTimeout(first);
      if (pendingTimer) clearTimeout(pendingTimer);
      process.removeListener('SIGTERM', onTerm);
      process.removeListener('SIGINT', onInt);
      if (active === handle) active = null;
    },
  };
  active = handle;
  return handle;
}

module.exports = { backupConfig, deriveRegion, s3Sign, uploadSnapshot, downloadSnapshot,
  headSnapshot, restoreIfNeeded, startBackups, scheduleSnapshot, snapshotNow, getStatus,
  isRestoreFailed, markRestoreFailed, encryptSnapshot, decryptSnapshot, backupKey };
