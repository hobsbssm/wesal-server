'use strict';
/* WESAL — FCM instant push (zero dependencies), adapted from NIRAV.
 * Sound + vibration even when the app is closed, via channel wesal_alerts
 * (must match both Android apps). Inert until a service account is set:
 *   FCM_SERVICE_ACCOUNT_JSON  — full JSON in env, or
 *   FCM_SERVICE_ACCOUNT_PATH  — file path (default Render Secret File
 *                               /etc/secrets/wesal-firebase-adminsdk.json).
 * Credentials are never logged or returned. */
const fs = require('node:fs');
const crypto = require('node:crypto');

const DEFAULT_SECRET_PATH = '/etc/secrets/wesal-firebase-adminsdk.json';
const CHANNEL_ID = 'wesal_alerts_v2';

function loadCredentials(env) {
  try {
    if (env.FCM_SERVICE_ACCOUNT_JSON) {
      const c = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON);
      if (c.client_email && c.private_key && c.project_id) { c.private_key = c.private_key.replace(/\\+n/g, '\n').replace(/\\r/g, '');
      const _m = c.private_key.match(/BEGIN PRIVATE KEY-([\s\S]*?)-+END/); c.private_key = _m ? _m[1] : c.private_key; {
        const b64 = c.private_key.replace(/[^A-Za-z0-9+/=]/g, '');
        c.private_key = '-----BEGIN PRIVATE KEY-----\n' + b64.match(/.{1,64}/g).join('\n') + '\n-----END PRIVATE KEY-----\n';
      } return c; }
      console.error('[fcm] FCM_SERVICE_ACCOUNT_JSON missing fields');
      return null;
    }
    const p = env.FCM_SERVICE_ACCOUNT_PATH || DEFAULT_SECRET_PATH;
    if (fs.existsSync(p)) {
      const c = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (c.client_email && c.private_key && c.project_id) { c.private_key = c.private_key.replace(/\\+n/g, '\n').replace(/\\r/g, '');
      const _m = c.private_key.match(/BEGIN PRIVATE KEY-([\s\S]*?)-+END/); c.private_key = _m ? _m[1] : c.private_key; {
        const b64 = c.private_key.replace(/[^A-Za-z0-9+/=]/g, '');
        c.private_key = '-----BEGIN PRIVATE KEY-----\n' + b64.match(/.{1,64}/g).join('\n') + '\n-----END PRIVATE KEY-----\n';
      } return c; }
      console.error('[fcm] service account file missing fields:', p);
      return null;
    }
  } catch (e) {
    console.error('[fcm] failed to load service account:', e.message);
  }
  return null;
}

function createFcm({ env = process.env, fetchImpl = fetch, logger = console } = {}) {
  let creds = loadCredentials(env);
  let accessToken = null;
  let accessTokenExpMs = 0;
  let lastResult = null;

  function configured() {
    if (!creds) creds = loadCredentials(env);
    return !!creds;
  }

  async function getAccessToken() {
    if (accessToken && Date.now() < accessTokenExpMs - 60_000) return accessToken;
    const nowSec = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
      iss: creds.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: nowSec, exp: nowSec + 3600,
    })).toString('base64url');
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    const assertion = `${header}.${claims}.${signer.sign(creds.private_key).toString('base64url')}`;
    const r = await fetchImpl(env.FCM_TOKEN_URL || 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
      }).toString(),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.access_token) throw new Error(`FCM token exchange failed: HTTP ${r.status}`);
    accessToken = data.access_token;
    accessTokenExpMs = Date.now() + (data.expires_in || 3600) * 1000;
    return accessToken;
  }

  /** Push to a list of tokens. Never throws. onPrune(token) for dead tokens. */
  async function sendToTokens(tokens, { title, body, data = {} }, onPrune) {
    const result = { configured: configured(), project: creds ? creds.project_id : null, devices: tokens.length, sent: 0, pruned: 0, failed: 0, skipped: null, error: null };
    const finish = () => { lastResult = { at: new Date().toISOString(), ...result }; return result; };
    if (!result.configured) { result.skipped = 'no-credentials'; return finish(); }
    if (!tokens.length) { result.skipped = 'no-devices'; return finish(); }
    let token;
    try { token = await getAccessToken(); }
    catch (e) { result.failed = tokens.length; result.error = e.message; logger.error(`[fcm] ${e.message}`); return finish(); }
    const apiBase = (env.FCM_API_BASE || 'https://fcm.googleapis.com').replace(/\/$/, '');
    const url = `${apiBase}/v1/projects/${creds.project_id}/messages:send`;
    const queue = [...tokens];
    async function worker() {
      while (queue.length) {
        const t = queue.shift();
        try {
          const r = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              message: {
                token: t,
                notification: { title, body: body || '' },
                data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])),
                android: {
                  priority: 'HIGH',
                  notification: {
                    channel_id: CHANNEL_ID, sound: 'default',
                    notification_priority: 'PRIORITY_HIGH', visibility: 'PUBLIC',
                    default_vibrate_timings: true,
                  },
                },
              },
            }),
          });
          if (r.ok) { result.sent++; continue; }
          const d = await r.json().catch(() => ({}));
          const details = (d.error && d.error.details) || [];
          const code = (details.find((x) => x && x.errorCode) || {}).errorCode || '';
          if (r.status === 404 || code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH') {
            result.pruned++;
            if (onPrune) { try { onPrune(t); } catch { /* ignore */ } }
          } else {
            result.failed++;
            result.error = `HTTP ${r.status} ${code} ${(d.error && d.error.message) || ''}`.trim().slice(0, 300);
            logger.error(`[fcm] send failed ${result.error}`);
          }
        } catch (e) {
          result.failed++; result.error = e.message;
          logger.error(`[fcm] send error ${e.message}`);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(10, tokens.length) }, worker));
    logger.log(`[fcm] push sent=${result.sent} pruned=${result.pruned} failed=${result.failed} devices=${tokens.length}`);
    return finish();
  }

  return { configured, sendToTokens, getLastResult: () => lastResult, CHANNEL_ID, keyInfo: () => { if (!creds) return null; let ok=false,type=null,err=null;
      try { const k=crypto.createPrivateKey(creds.private_key); ok=true; type=k.asymmetricKeyType; } catch(e){ err=e.message.slice(0,120); }
      return { len: creds.private_key.length, begin: creds.private_key.includes('BEGIN'), lines: creds.private_key.split('\n').length, ok, type, err }; } };
}

module.exports = { createFcm, CHANNEL_ID, DEFAULT_SECRET_PATH };
