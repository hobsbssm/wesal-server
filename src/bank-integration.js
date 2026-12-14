'use strict';
/*
 * WESAL — Bank Integration Layer.
 *
 * Per-bank adapters behind one interface so a real bank API can be dropped
 * in later without touching routes/DB code. Today only DemoAdapter works:
 * it simulates bank authorization and NEVER accepts, stores or forwards a
 * PIN/OTP/password — any such field in a payload is rejected outright.
 * LiveAdapter is a stub: until bank credentials are present in the
 * environment it throws `bank integration not configured`; even with
 * credentials it refuses to fake live calls (no bank API contract exists
 * yet), so nothing here can be mistaken for a real bank integration.
 *
 * Zero dependencies: node:crypto only.
 */
const crypto = require('node:crypto');

const BANK_ACCOUNT_STATUSES = [
  'not_linked', 'link_requested', 'verifying', 'pending_bank_approval',
  'linked', 'auth_expired', 'needs_reverify', 'suspended', 'rejected',
  'link_failed', 'unlinked',
];
const DEMO_WATERMARK = 'DEMO — NOT A REAL BANK TRANSFER';
const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // bank auth token: 90 days
const SECRET_FIELD_MSG =
  'لا تُدخل الرقم السري (PIN) أو رمز التحقق (OTP) أو كلمة مرور البنك في وصال أبدًا — التفويض يتم لدى البنك فقط';

// Seeded bank id is `alqutaibi`; `alqatibi` is accepted as an alias.
const BANK_ID_ALIASES = { alqatibi: 'alqutaibi', alqutaibi: 'alqutaibi', alkuraimi: 'alkuraimi' };
const normalizeBankId = (id) => {
  const s = String(id == null ? '' : id).trim().toLowerCase();
  return BANK_ID_ALIASES[s] || s;
};

class BankError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'BankError';
    this.code = opts.code || 'BANK_ERROR';
    this.status = opts.status || 502;
    this.retryable = !!opts.retryable;
    this.bankCode = opts.bankCode || null;
  }
}

// ---------- secret-field guard: PIN/OTP/password must never reach us ----------
const SECRET_KEYS = new Set([
  'pin', 'pincode', 'mpin', 'tpin', 'bankpin', 'cardpin', 'atm_pin',
  'otp', 'otpcode', 'onetimepassword', 'verificationcode',
  'password', 'bankpassword', 'passcode', 'passwd', 'pwd',
]);
function findSecretField(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return null;
  for (const [key, v] of Object.entries(value)) {
    const norm = key.toLowerCase().replace(/[^a-z]/g, '');
    if (SECRET_KEYS.has(norm) || norm.endsWith('pin') || norm.endsWith('otp') ||
        norm.endsWith('password')) {
      return key;
    }
    const nested = findSecretField(v, depth + 1);
    if (nested) return nested;
  }
  return null;
}
const containsSecretField = (value) => findSecretField(value) !== null;
function assertNoSecretFields(value) {
  const field = findSecretField(value);
  if (field) {
    throw new BankError(SECRET_FIELD_MSG, { code: 'SECRET_FIELD_REJECTED', status: 400 });
  }
}

// ---------- account numbers: normalize / mask / hash ----------
const normalizeAccountNumber = (v) =>
  String(v == null ? '' : v).replace(/[\s\-]/g, '').toUpperCase();
const validAccountNumber = (v) => /^[A-Z0-9]{6,34}$/.test(normalizeAccountNumber(v));
function maskAccountNumber(v) {
  const s = normalizeAccountNumber(v);
  if (s.length <= 4) return '****';
  return '*'.repeat(Math.max(2, s.length - 4)) + s.slice(-4);
}
const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
// Dedupe/search key: bank-scoped so the same number at two banks differs.
const accountHash = (bankId, accountNumber) =>
  sha256Hex(`${normalizeBankId(bankId)}:${normalizeAccountNumber(accountNumber)}`);

// ---------- encryption at rest: AES-256-GCM ----------
// Key priority: WESAL_DATA_KEY env -> derived from JWT_SECRET env (present
// in production via render.yaml generateValue) -> known-constant DEV key
// ONLY outside production. In production with neither env set we refuse
// rather than encrypt real data under a key printed in the source.
// Decryption tries the current key, then JWT-derived, then the legacy dev
// key, so rows encrypted before this fix (dev key) still read after deploy.
const DEV_DATA_KEY = crypto.createHash('sha256')
  .update('wesal-dev-data-key-do-not-use-in-production').digest();
const jwtDerivedKey = (env) => (env.JWT_SECRET
  ? crypto.createHash('sha256').update('wesal-data-key-v1:' + env.JWT_SECRET).digest()
  : null);
const isProductionEnv = (env) => env.NODE_ENV === 'production' ||
  !!(env.RENDER || env.RENDER_SERVICE_ID || env.RENDER_EXTERNAL_URL);
let devKeyWarned = false;
function getDataKey(env = process.env) {
  const raw = env.WESAL_DATA_KEY || '';
  if (raw) {
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return { key: Buffer.from(raw, 'hex'), dev: false };
    try {
      const b = Buffer.from(raw, 'base64');
      if (b.length === 32) return { key: b, dev: false };
    } catch { /* fall through to derived */ }
    return { key: crypto.createHash('sha256').update(raw).digest(), dev: false };
  }
  const derived = jwtDerivedKey(env);
  if (derived) return { key: derived, dev: false };
  if (isProductionEnv(env)) {
    throw new Error('WESAL_DATA_KEY/JWT_SECRET not set in production — refusing known-constant dev data key');
  }
  if (!devKeyWarned) {
    devKeyWarned = true;
    console.warn('[wesal] WESAL_DATA_KEY/JWT_SECRET not set — using DEVELOPMENT data key (non-production only).');
  }
  return { key: DEV_DATA_KEY, dev: true };
}
function encryptText(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), enc.toString('base64url')].join(':');
}
function decryptWithKey(payload, key) {
  const [v, ivB, tagB, encB] = String(payload || '').split(':');
  if (v !== 'v1' || !ivB || !tagB || !encB) throw new BankError('بيانات مشفرة غير صالحة', { code: 'DECRYPT_FAILED', status: 500 });
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(encB, 'base64url')), decipher.final()]).toString('utf8');
}
function decryptText(payload, key, env = process.env) {
  const candidates = [key];
  const derived = jwtDerivedKey(env);
  if (derived) candidates.push(derived);
  candidates.push(DEV_DATA_KEY); // legacy rows encrypted before the key fix
  let lastErr = null;
  for (const k of candidates) {
    if (!k) continue;
    try { return decryptWithKey(payload, k); } catch (e) { lastErr = e; }
  }
  throw lastErr || new BankError('بيانات مشفرة غير صالحة', { code: 'DECRYPT_FAILED', status: 500 });
}

// ---------- webhook signatures: HMAC-SHA256, timing-safe ----------
function signWebhook(secret, rawBody) {
  return crypto.createHmac('sha256', String(secret)).update(rawBody).digest('hex');
}
function verifyWebhookSignature(secret, rawBody, signature) {
  if (!secret || !signature) return false;
  let sig = String(signature).trim();
  if (sig.toLowerCase().startsWith('sha256=')) sig = sig.slice(7);
  const expected = signWebhook(secret, rawBody);
  const a = Buffer.from(sig.toLowerCase());
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- error mapping + retry ----------
const BANK_ERROR_MAP = {
  INVALID_ACCOUNT: { code: 'INVALID_ACCOUNT', status: 400, retryable: false, message: 'رقم الحساب غير صحيح لدى البنك' },
  ACCOUNT_NOT_FOUND: { code: 'ACCOUNT_NOT_FOUND', status: 404, retryable: false, message: 'الحساب غير موجود لدى البنك' },
  HOLDER_MISMATCH: { code: 'HOLDER_MISMATCH', status: 400, retryable: false, message: 'اسم صاحب الحساب لا يطابق سجلات البنك' },
  AUTH_EXPIRED: { code: 'AUTH_EXPIRED', status: 401, retryable: false, message: 'انتهى تفويض البنك، أعد ربط الحساب' },
  AUTH_REVOKED: { code: 'AUTH_REVOKED', status: 401, retryable: false, message: 'أُلغي تفويض البنك، أعد ربط الحساب' },
  INSUFFICIENT_FUNDS: { code: 'INSUFFICIENT_FUNDS', status: 400, retryable: false, message: 'الرصيد غير كافٍ لدى البنك' },
  LIMIT_EXCEEDED: { code: 'LIMIT_EXCEEDED', status: 400, retryable: false, message: 'تجاوزت حد التحويل المسموح' },
  BANK_MAINTENANCE: { code: 'BANK_MAINTENANCE', status: 503, retryable: true, message: 'خدمة البنك متوقفة مؤقتًا للصيانة' },
  BANK_TIMEOUT: { code: 'BANK_TIMEOUT', status: 504, retryable: true, message: 'تأخر رد البنك، حاول مرة أخرى' },
  BANK_UNAVAILABLE: { code: 'BANK_UNAVAILABLE', status: 503, retryable: true, message: 'خدمة البنك غير متاحة حاليًا' },
  RATE_LIMITED: { code: 'RATE_LIMITED', status: 429, retryable: true, message: 'محاولات كثيرة لدى البنك، حاول لاحقًا' },
};
function mapBankError(err) {
  if (err instanceof BankError) return err;
  const bankCode = err && (err.bankCode || err.code);
  const mapped = bankCode && BANK_ERROR_MAP[String(bankCode).toUpperCase()];
  if (mapped) return new BankError(mapped.message, { ...mapped, bankCode: String(bankCode) });
  const status = err && Number(err.status);
  if (status === 429) return new BankError(BANK_ERROR_MAP.RATE_LIMITED.message, { ...BANK_ERROR_MAP.RATE_LIMITED });
  if (status >= 500) return new BankError(BANK_ERROR_MAP.BANK_UNAVAILABLE.message, { ...BANK_ERROR_MAP.BANK_UNAVAILABLE });
  return new BankError('تعذّر إتمام العملية لدى البنك', { code: 'BANK_ERROR', status: 502, retryable: false });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function withRetry(fn, opts = {}) {
  const retries = opts.retries == null ? 2 : opts.retries;
  const baseDelayMs = opts.baseDelayMs == null ? 200 : opts.baseDelayMs;
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try { return await fn(attempt); }
    catch (e) {
      lastErr = mapBankError(e);
      if (!lastErr.retryable || attempt === retries) throw lastErr;
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }
  throw lastErr;
}

// ---------- adapter interface ----------
class BankAdapter {
  constructor(config = {}) {
    this.bankId = normalizeBankId(config.bankId || '');
    this.mode = config.mode === 'live' ? 'live' : 'demo';
    this.apiBaseUrl = config.apiBaseUrl || '';
    this.limits = config.limits || {};
    this.maintenance = !!config.maintenance;
    this.credentials = config.credentials || null; // never logged/serialized
  }
  get demo() { return this.mode === 'demo'; }
  async authenticate() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  async verifyOwnership() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  async linkAccount() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  async pinAuthorize() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  async issueToken() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  tokenStatus(authExpiresAt, authTokenHash) {
    if (!authTokenHash) return { state: 'none', expired: true, expiresAt: null };
    const expiresAt = authExpiresAt || null;
    const expired = !expiresAt || new Date(expiresAt).getTime() <= Date.now();
    return { state: expired ? 'expired' : 'active', expired, expiresAt };
  }
  async revokeToken() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  async accountStatus() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  async validateTransfer() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  async initiateTransfer() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  async trackTransfer() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  async verifyReference() { throw new BankError('not implemented', { code: 'NOT_IMPLEMENTED', status: 501 }); }
  verifyWebhookSignature(secret, rawBody, signature) {
    return verifyWebhookSignature(secret, rawBody, signature);
  }
  mapError(err) { return mapBankError(err); }
  withRetry(fn, opts) { return withRetry(fn, opts); }
}

// ---------- demo adapter: simulates the bank, moves no money ----------
class DemoAdapter extends BankAdapter {
  constructor(config = {}) { super({ ...config, mode: 'demo' }); }

  async authenticate(ctx = {}) {
    assertNoSecretFields(ctx);
    return {
      authenticated: true, mode: 'demo', demo: true, bankId: this.bankId,
      method: 'demo_authorization',
      note: 'تفويض تجريبي — في الربط الحقيقي تتم المصادقة لدى البنك نفسه، ولا يصل وصال أي رقم سري',
    };
  }

  async verifyOwnership({ accountNumber, holderName } = {}) {
    assertNoSecretFields(arguments[0] || {});
    if (!validAccountNumber(accountNumber)) {
      throw new BankError('رقم الحساب غير صحيح', { code: 'INVALID_ACCOUNT', status: 400 });
    }
    if (!holderName || String(holderName).trim().length < 2) {
      throw new BankError('أدخل اسم صاحب الحساب كما هو لدى البنك', { code: 'HOLDER_MISMATCH', status: 400 });
    }
    return {
      verified: true, mode: 'demo', demo: true, bankId: this.bankId,
      verificationState: 'pending_demo_authorization',
      accountMasked: maskAccountNumber(accountNumber),
    };
  }

  async linkAccount(input = {}) {
    assertNoSecretFields(input);
    const ownership = await this.verifyOwnership(input);
    return {
      ...ownership,
      status: 'verifying',
      authorizationRequired: true,
      authorizationMethod: 'demo_confirm',
      instructions: 'أكّد التفويض التجريبي لإتمام ربط الحساب (محاكاة لموافقة البنك)',
    };
  }

  // Demo stand-in for "the customer authorizes at their bank". A PIN is
  // never part of this: sending one is an error, not an input.
  async pinAuthorize(input = {}) {
    assertNoSecretFields(input);
    return {
      authorized: true, mode: 'demo', demo: true, bankId: this.bankId,
      method: 'demo',
      authorizationId: 'DEMO-AUTH-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
      authorizedAt: new Date().toISOString(),
    };
  }

  async issueToken() {
    const token = 'demo_' + crypto.randomBytes(32).toString('base64url');
    return {
      token, // caller stores ONLY tokenHash
      tokenHash: sha256Hex(token),
      mode: 'demo', demo: true,
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + TOKEN_TTL_MS).toISOString(),
    };
  }

  async revokeToken() {
    return { revoked: true, mode: 'demo', demo: true, revokedAt: new Date().toISOString() };
  }

  async accountStatus(account = {}) {
    const token = this.tokenStatus(account.authExpiresAt || account.auth_expires_at,
      account.authTokenHash || account.auth_token_hash);
    let status = account.status || 'not_linked';
    if (status === 'linked' && token.expired) status = 'auth_expired';
    return { bankId: this.bankId, mode: 'demo', demo: true, status, token };
  }

  async validateTransfer(input = {}) {
    assertNoSecretFields(input);
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BankError('أدخل مبلغًا صحيحًا أكبر من صفر', { code: 'INVALID_AMOUNT', status: 400 });
    }
    if (input.currency && String(input.currency).toUpperCase() !== 'YER') {
      throw new BankError('العملة المدعومة هي الريال اليمني فقط (YER)', { code: 'INVALID_CURRENCY', status: 400 });
    }
    const perTransaction = Number(this.limits.perTransactionMax || this.limits.maxPerTransaction || 0);
    if (perTransaction > 0 && amount > perTransaction) {
      throw new BankError('تجاوزت حد التحويل الواحد المسموح', { code: 'LIMIT_EXCEEDED', status: 400 });
    }
    if (this.maintenance) {
      throw new BankError('ربط هذا البنك متوقف مؤقتًا للصيانة', { code: 'BANK_MAINTENANCE', status: 503, retryable: true });
    }
    return { valid: true, mode: 'demo', demo: true, bankId: this.bankId, amount, currency: 'YER' };
  }

  async initiateTransfer(input = {}) {
    await this.validateTransfer(input);
    return {
      initiated: true, mode: 'demo', demo: true, bankId: this.bankId,
      bankReference: 'DEMO-' + crypto.randomBytes(4).toString('hex').toUpperCase(),
      status: 'completed',
      watermark: DEMO_WATERMARK,
      initiatedAt: new Date().toISOString(),
    };
  }

  async trackTransfer(bankReference) {
    const ref = String(bankReference || '');
    if (!/^DEMO-[A-Z0-9]+$/.test(ref)) {
      throw new BankError('المرجع البنكي غير موجود', { code: 'ACCOUNT_NOT_FOUND', status: 404 });
    }
    return { bankReference: ref, mode: 'demo', demo: true, status: 'completed', watermark: DEMO_WATERMARK };
  }

  async verifyReference(bankReference) {
    const ref = String(bankReference || '');
    return {
      bankReference: ref, mode: 'demo', demo: true,
      valid: /^DEMO-[A-Z0-9]{6,}$/.test(ref), watermark: DEMO_WATERMARK,
    };
  }
}

// ---------- live adapter stub: no fake live behaviour, ever ----------
function liveCredentialsFromEnv(bankId, env = process.env) {
  const prefix = 'WESAL_BANK_' + normalizeBankId(bankId).toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_';
  const apiKey = env[prefix + 'API_KEY'] || '';
  const clientId = env[prefix + 'CLIENT_ID'] || '';
  const clientSecret = env[prefix + 'CLIENT_SECRET'] || '';
  const apiBaseUrl = env[prefix + 'API_BASE_URL'] || '';
  if ((apiKey || (clientId && clientSecret))) {
    return { apiKey, clientId, clientSecret, apiBaseUrl };
  }
  return null;
}
class LiveAdapter extends BankAdapter {
  constructor(config = {}) {
    super({ ...config, mode: 'live' });
    if (!this.credentials) this.credentials = liveCredentialsFromEnv(this.bankId, config.env || process.env);
    if (!this.apiBaseUrl && this.credentials) this.apiBaseUrl = this.credentials.apiBaseUrl || '';
  }
  get configured() { return !!(this.credentials && this.apiBaseUrl); }
  _guard() {
    if (!this.configured) {
      throw new BankError('bank integration not configured', { code: 'BANK_NOT_CONFIGURED', status: 503 });
    }
    // Credentials exist but no bank API contract has been agreed/implemented.
    // Refuse rather than fabricate a live response.
    throw new BankError('bank integration not implemented for live mode yet',
      { code: 'BANK_NOT_IMPLEMENTED', status: 501 });
  }
  async authenticate(input = {}) { assertNoSecretFields(input); this._guard(); }
  async verifyOwnership(input = {}) { assertNoSecretFields(input); this._guard(); }
  async linkAccount(input = {}) { assertNoSecretFields(input); this._guard(); }
  async pinAuthorize(input = {}) { assertNoSecretFields(input); this._guard(); }
  async issueToken() { this._guard(); }
  async revokeToken() { this._guard(); }
  async accountStatus() { this._guard(); }
  async validateTransfer(input = {}) { assertNoSecretFields(input); this._guard(); }
  async initiateTransfer(input = {}) { assertNoSecretFields(input); this._guard(); }
  async trackTransfer() { this._guard(); }
  async verifyReference() { this._guard(); }
  // verifyWebhookSignature stays functional: pure HMAC, no bank call needed.
}

// ---------- per-bank adapters + extensible registry ----------
class AlKuraimiAdapter extends DemoAdapter {
  constructor(config = {}) { super({ ...config, bankId: 'alkuraimi' }); this.bankNameAr = 'الكريمي'; }
}
class AlQatibiAdapter extends DemoAdapter {
  constructor(config = {}) { super({ ...config, bankId: 'alqutaibi' }); this.bankNameAr = 'القطيبي الإسلامي'; }
}
// Registry: bankId -> factory(settings) => adapter. Registering a new bank
// is one entry; unknown banks fall back to the generic demo/live adapter.
const adapterRegistry = new Map();
function registerBankAdapter(bankId, factory) {
  adapterRegistry.set(normalizeBankId(bankId), factory);
}
registerBankAdapter('alkuraimi', (s) => (s.mode === 'live' ? new LiveAdapter({ ...s, bankId: 'alkuraimi' }) : new AlKuraimiAdapter(s)));
registerBankAdapter('alqutaibi', (s) => (s.mode === 'live' ? new LiveAdapter({ ...s, bankId: 'alqutaibi' }) : new AlQatibiAdapter(s)));

function getBankAdapter(bankId, settings = {}) {
  const id = normalizeBankId(bankId);
  const config = { ...settings, bankId: id };
  const factory = adapterRegistry.get(id);
  if (factory) return factory(config);
  return config.mode === 'live' ? new LiveAdapter(config) : new DemoAdapter(config);
}
const listRegisteredBanks = () => [...adapterRegistry.keys()];

module.exports = {
  BANK_ACCOUNT_STATUSES, DEMO_WATERMARK, TOKEN_TTL_MS, SECRET_FIELD_MSG,
  BANK_ID_ALIASES, normalizeBankId,
  BankError, mapBankError, withRetry, BANK_ERROR_MAP,
  findSecretField, containsSecretField, assertNoSecretFields,
  normalizeAccountNumber, validAccountNumber, maskAccountNumber, accountHash, sha256Hex,
  getDataKey, encryptText, decryptText, isProductionEnv,
  signWebhook, verifyWebhookSignature,
  BankAdapter, DemoAdapter, LiveAdapter, AlKuraimiAdapter, AlQatibiAdapter,
  liveCredentialsFromEnv, registerBankAdapter, getBankAdapter, listRegisteredBanks,
};
