# وصال WESAL — Server

«من بنك إلى بنك.. بكل سهولة» — prototype/demo backend for bank permission.
**No real money movement, no claimed bank integration.** Zero npm
dependencies — Node ≥ 22 built-ins only (`node:http`, `node:sqlite`,
`node:crypto`). Implements `../docs/API.md` (final WESAL contract) and
`../docs/WESAL-SPEC.md`. Currency **YER only**; no wallet/balance anywhere.
Banks seeded: القطيبي الإسلامي + الكريمي only (admin can add more).

## Run locally

```bash
cd server
node src/server.js          # listens on $PORT (default 3000)
# or: npm start
```

| Var | Default | Notes |
|---|---|---|
| `PORT` | `3000` | Render sets this |
| `DATA_DIR` | `./data` | SQLite `wesal.db` + `documents/` (ID images, employee-only) |
| `JWT_SECRET` | generated + persisted in DB | Set in production (Render `generateValue`) |
| `FCM_SERVER_KEY` | unset | Presence flips `pushConfigured`; no push sender bundled yet |
| `WESAL_DATA_KEY` | derived dev key + warning | AES-256-GCM key (32-byte base64/hex) for linked bank account numbers + webhook secrets at rest |
| `WESAL_BANK_<BANKID>_API_KEY` / `_CLIENT_ID`+`_CLIENT_SECRET` / `_API_BASE_URL` | unset | Live bank credentials; without them LiveAdapter throws `bank integration not configured` (demo mode is the default) |

Android emulator: `http://10.0.2.2:3000`. Production base URL (once
deployed): `https://wesal-server.onrender.com` — **not deployed yet**;
`render.yaml` (service `wesal-server`) is deploy-ready.

## Tests

```bash
npm test   # smoke + security/RBAC/fees/audit + bank-linking (65), temp data dir
```

Coverage: full lifecycle `submitted→under_review→approved→executing→completed`
(+history rows + notification each stage), RBAC denial across the 8 roles,
fee tiers/per-pair/min/max + snapshot immutability, idempotency (body key +
`Idempotency-Key` header, replay + conflict), receipt JSON/PDF 409 gating
before completion, activation reissue/revocation, needs_data/suspended
states, ads schedule/placement, broadcast, banks CRUD, reports CSV/XLSX/PDF,
maintenance + app-version settings, lockout, hash-chained audit verify
+ tamper detection, and bank linking (demo link/confirm, PIN/OTP/password
rejection, masking/dedupe, admin actions, webhook HMAC, demo receipt
watermark, unlink revoke).

## Demo flow (curl sketch)

```bash
B=http://localhost:3000
# 1) First-run master admin (owner enters credentials; forced change next)
curl -s -X POST $B/api/admin/setup -H 'Content-Type: application/json' \
  -d '{"username":"owner","password":"OwnerPass1"}'        # -> {token,...} $ADMIN
curl -s -X POST $B/api/admin/change-password -H "Authorization: Bearer $ADMIN" \
  -H 'Content-Type: application/json' \
  -d '{"currentPassword":"OwnerPass1","newPassword":"OwnerPass2"}'
# 2) Register (username + mobile + strong password) -> pending
curl -s -X POST $B/api/public/register -H 'Content-Type: application/json' \
  -d '{"fullName":"أحمد محمد","mobile":"777000111","username":"ahmed1","password":"AhmedPass1"}'
# 3) Mandatory ID upload -> verifying
curl -s -X POST $B/api/public/register/$REQUEST_ID/id-document \
  -H 'x-doc-type: id_card' --data-binary @id.jpg
# 4) Admin approves -> {customerNumber, activationCode, whatsappLink}
curl -s -X POST $B/api/admin/customers/$REQUEST_ID/approve -H "Authorization: Bearer $ADMIN"
# 5) Activate (24h code), login by username or mobile
curl -s -X POST $B/api/public/activate -H 'Content-Type: application/json' \
  -d '{"identifier":"ahmed1","activationCode":"123456"}'
curl -s -X POST $B/api/public/login -H 'Content-Type: application/json' \
  -d '{"identifier":"ahmed1","password":"AhmedPass1"}'     # -> {token,user} $USER
# 6) Fee quote + idempotent transfer (YER only, fee separate + total)
curl -s -X POST $B/api/public/fee-quote -H 'Content-Type: application/json' \
  -d '{"fromBankId":"alqutaibi","toBankId":"alkuraimi","amount":10000}'
curl -s -X POST $B/api/user/transfers -H "Authorization: Bearer $USER" \
  -H 'Idempotency-Key: req-1' -H 'Content-Type: application/json' \
  -d '{"fromBankId":"alqutaibi","toBankId":"alkuraimi","fromAccount":"123456789",
       "toAccount":"987654321","beneficiaryName":"سارة علي","amount":10000}'
# 7) Employees walk the lifecycle; user notified each stage
for s in under_review approved executing completed; do
  curl -s -X POST $B/api/admin/transfers/$ID/status -H "Authorization: Bearer $ADMIN" \
    -H 'Content-Type: application/json' -d "{\"status\":\"$s\"}"; done
# 8) Receipt + QR data — only after completed (409 before)
curl -s $B/api/user/transfers/$ID/receipt     -H "Authorization: Bearer $USER"
curl -s $B/api/user/transfers/$ID/receipt.pdf -H "Authorization: Bearer $USER" -o receipt.pdf
```

## Notes / limits (demo)

- Fresh WESAL database (`data/wesal.db`); old Yemen Pay demo data is not
  migrated. Tables: users, documents, customer_notes, sessions,
  device_tokens, banks, fee_rules, transfers, transfer_status_history,
  notifications, ads, support_tickets/messages, faqs, employees,
  bank_accounts, bank_link_events, bank_integration_settings,
  activation_codes, broadcasts, settings, audit_log.
- Security: PBKDF2-HMAC-SHA256 210k; JWT HS256 bound to revocable
  session/device rows (logout, logout-all, change-password revocation);
  8-role RBAC enforced per endpoint (403 `FORBIDDEN` + permission);
  lockout/rate limits; ID docs sniffed, employee-only, views audited;
  activation codes hashed/24h/5 attempts; audit append-only (DB triggers)
  + hash-chained with `GET /api/admin/audit/verify`.
- Fees: `fee_rules` fixed/%/min/max, per bank pair, amount tiers; seeded
  default global 100 + 1% (min 100, max 10000). Snapshot on each order.
- Receipt/report PDFs: ASCII labels (Helvetica has no Arabic glyphs);
  `qrData` JSON is provided for the app to render the QR + Arabic receipt.
- Push: FCM-ready (device-token registration + in-app notifications);
  no sender until Firebase is configured — `pushConfigured:false`.
- Storage is local disk: Render free tier ephemeral. Demo only —
  persistent disk/object storage + real bank integration required for real use.
- All errors Arabic JSON `{error:"…"}` with proper HTTP status.
