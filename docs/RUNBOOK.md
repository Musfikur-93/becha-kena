# Production Operations & Deployment Runbook: Becha-Kena

* **Target Region:** `ap-southeast-1` (Singapore — lowest round-trip latency `<45ms` to Dhaka IXPs)
* **Runtime Stack:** Node.js 20 LTS, Express 4, Socket.io 4 (`@socket.io/redis-adapter`), BullMQ 6, MongoDB Atlas M10+ (Replica Set), Managed Redis 7 / Upstash, Cloudflare R2 + CDN.

---

## 1. Environment Configuration & Secret Generation

Copy `apps/api/.env.example` into `.env.production` (or inject via secret manager) and generate distinct high-entropy keys for every secret:

```bash
# 64-byte hex secrets for JWT & HMAC keys
openssl rand -hex 32   # -> JWT_ACCESS_SECRET
openssl rand -hex 32   # -> NID_HMAC_SECRET
openssl rand -hex 32   # -> PHONE_HMAC_SECRET
openssl rand -hex 32   # -> OTP_HMAC_SECRET
openssl rand -hex 24   # -> METRICS_TOKEN

# Exact 32-byte Base64 keys for AES-256-GCM field encryption
openssl rand -base64 32  # -> KYC_RESPONSE_ENC_KEY
openssl rand -base64 32  # -> TOTP_ENC_KEY
```

### Mandatory Production Overrides
* `NODE_ENV=production` (disables `/api/v1/docs` & `/api/v1/openapi.json` automatically; sets `Secure` cookie flag).
* `SEARCH_PROVIDER=atlas` (switches `searchService` from local `$geoNear` to MongoDB Atlas Search `$search` on `listing_search_v1`).
* `PORICHOY_MODE=live`, `SMS_MODE=live`, `TURNSTILE_MODE=live`, `FCM_MODE=live`.
* `WEB_ORIGIN=https://bechakena.com` and `COOKIE_DOMAIN=.bechakena.com`.

---

## 2. MongoDB Atlas M10 Setup (`ap-southeast-1`)

1. **Cluster Tier & Topology:**
   * Provision **MongoDB Atlas M10** (or higher) 3-node Replica Set in **AWS `ap-southeast-1` (Singapore)**.
   * Multi-document ACID transactions (`withTransaction` in `listingService.create`, `chatService.respondToOffer`, `dealService.markSold`, `adminService.banUser`) **strictly require a Replica Set** (`retryWrites=true&w=majority`).
2. **Network Security (VPC Peering & IP Allow-List):**
   * Establish **AWS VPC Peering** (or AWS PrivateLink) between the compute VPC in `ap-southeast-1` and the Atlas project VPC CIDR.
   * Remove `0.0.0.0/0` from Atlas Network Access; restrict strictly to the peered private subnet CIDR blocks (and CI runner static NAT gateway IP if running release schema migrations from CI).
3. **Database Schema Sync (Indexes, `$jsonSchema` Validators & Seed):**
   ```bash
   pnpm --filter @becha-kena/api db:indexes
   pnpm --filter @becha-kena/api db:validators
   pnpm --filter @becha-kena/api seed
   ```
4. **Atlas Search Index (`listing_search_v1`):**
   * Run the automated index provisioning script:
     ```bash
     pnpm --filter @becha-kena/api db:search-index
     ```
   * Verify in **Atlas UI -> Atlas Search** that `listing_search_v1` on `listings` reaches status **`READY`**. It indexes `title` (`lucene.standard` + `edgeGram` autocomplete `2..15`), `description`, `location` (`geo`), `price` (`number` facet), `status`, `categoryId`, `condition`, `address.{division,district,thana}`, and dynamic `attributes`.

---

## 3. Managed Redis / Upstash Configuration

1. **Provisioning:** Deploy Redis 7.x with TLS (`rediss://`) in `ap-southeast-1`.
2. **Eviction Policy (Critical):**
   * Set `maxmemory-policy noeviction`.
   * **Why:** Redis stores active refresh sessions (`session:*`), immediate ban sets (`banned_users`, `blacklisted_nid_hashes`, `blacklisted_devices`), BullMQ job state, and sliding-window Lua counters (`rl:*`). LRU eviction could silently drop a banned user ID or BullMQ lock!
3. **Persistence:** Enable **AOF (`appendonly yes`, `appendfsync everysec`)** + daily RDB snapshots so `banned_users` and un-flushed `views:*` counters survive restarts.
4. **Socket.io Horizontal Scaling:** `server.ts` attaches `@socket.io/redis-adapter` using dedicated `pub` and `sub` connections (`getRedisPubSub()`), enabling multi-replica room broadcasts and instant `revokeUserSockets(userId)` across all API containers.

---

## 4. Cloudflare R2 Object Storage & CDN Setup

Create two separate R2 buckets in the **APAC** location hint:

### 4.1 `bk-private` (Zero Public Access — e-KYC, Recovery Selfies, Ban Appeals, Warrant ZIPs)
* **Public Access:** **DISABLED** (strictly private; objects accessed exclusively via short-lived S3 presigned URLs).
* **CORS Policy** (permits direct browser `PUT` to 5-minute presigned upload URLs under `kyc/` and `appeals/`):
  ```json
  [
    {
      "AllowedOrigins": ["https://bechakena.com"],
      "AllowedMethods": ["PUT"],
      "AllowedHeaders": ["Content-Type", "Content-Length"],
      "ExposeHeaders": ["ETag"],
      "MaxAgeSeconds": 300
    }
  ]
  ```
* **Lifecycle Rules:**
  * Prefix `warrants/`: auto-expire after **7 days** (forensic ZIPs have 300s download URLs; archive retention follows legal hold policy).
  * Incomplete multipart uploads: abort after **1 day**.

### 4.2 `bk-public` (EXIF-Stripped Listing WebP Photos)
* Connect custom domain `cdn.bechakena.com` (`CDN_BASE_URL=https://cdn.bechakena.com`) with Cloudflare Cache-Control `public, max-age=31536000, immutable`.
* Only the API server writes to `bk-public` after Sharp magic-byte validation, EXIF/GPS metadata stripping (`SEC-02`), and `<300KB` WebP compression (`POST /api/v1/media/upload-photo`).

---

## 5. Cryptographic Secret Rotation Guide

### 5.1 `JWT_ACCESS_SECRET`
* Access tokens have a 15-minute TTL (`900s`). Rotating `JWT_ACCESS_SECRET` invalidates current 15-minute access cookies, causing clients to transparently call `POST /api/v1/auth/refresh` (`bk_refresh_token` in Redis) and obtain a newly signed access token with zero forced logouts.

### 5.2 `KYC_RESPONSE_ENC_KEY` & `TOTP_ENC_KEY` (AES-256-GCM)
* Encrypted payloads are stored as `iv:authTag:ciphertext`. To rotate:
  1. Introduce `<KEY>_PREVIOUS` fallback in `decryptAesGcm` during migration.
  2. Run a batch cursor script reading `identity_verifications.porichoyResponse` / `admin_2fa_secrets.secretEncrypted`, decrypting with `<KEY>_PREVIOUS` and re-encrypting with the new key.
  3. Remove `<KEY>_PREVIOUS`.

### 5.3 CRITICAL: `NID_HMAC_SECRET` Rotation Impact & Dual-Hash Migration
* **Impact Warning:** `identity_verifications.canonicalNidHash`, `compositeDobHash`, `guardianCanonicalNidHash`, and Redis `blacklisted_nid_hashes` store **irreversible HMAC-SHA256 digests** (`HMAC(NID_HMAC_SECRET, canonicalSmartNid)`). Raw NID numbers are **never stored** in MongoDB (`FR-KYC-04`).
* **Consequence of Naive Rotation:** Simply replacing `NID_HMAC_SECRET` in `.env` will cause the same physical NID to hash to a brand-new digest — **breaking `1 NID = 1 Account` deduplication, breaking SIM-loss phone migration (`POST /auth/phone-migration`), and allowing previously banned scammers to bypass `blacklisted_nid_hashes`!**
* **Mandatory Dual-Hash Migration Procedure (if `NID_HMAC_SECRET` must ever be rotated):**
  1. Keep the existing secret as `NID_HMAC_SECRET_LEGACY` and add `NID_HMAC_SECRET_V2`.
  2. Add `canonicalNidHashV2` (sparse unique index) alongside `canonicalNidHash` on `identity_verifications`.
  3. On every KYC check / ban / phone-migration lookup, compute **both** `HMAC(V2, nid)` and `HMAC(LEGACY, nid)` and check both against MongoDB (`$or`) and Redis `blacklisted_nid_hashes`.
  4. Opportunistically backfill `canonicalNidHashV2` whenever a verified user performs phone migration or re-verification; retain `NID_HMAC_SECRET_LEGACY` read-check permanently for historical un-migrated records.

---

## 6. BullMQ Dead-Letter Queue (`dead_letter`) Handling

1. **Monitoring:**
   * Prometheus scrapes `GET /metrics` (`Authorization: Bearer <METRICS_TOKEN>`) -> alert if `bechakena_bullmq_dead_letter_total > 0`.
   * Admin Lead inspects live queue depths and oldest failed job age via `GET /api/v1/admin/queue-health`.
2. **Automatic Safeguards Built In (`src/jobs/dlq.ts`):**
   * Every exhausted job across all 12 queues is parked in `dead_letter` with `{ queue, jobId, jobName, failedReason, attemptsMade, data, failedAt }`.
   * Exhausted `kyc_notification_queue` jobs automatically write a `SYSTEM` entry into `admin_audit_logs` (`KYC_NOTIFICATION_DLQ`).
   * Exhausted `snapshot_sync_queue` jobs perform one delayed recovery re-enqueue (`30s`) before alerting at `error` level (`SNAPSHOT_SYNC_DLQ_ALERT`).
3. **Manual Triage & Replay:**
   * Inspect failed payloads via Redis CLI (`LRANGE bull:dead_letter:wait 0 20` or Bull Board attached to internal VPC).
   * Fix downstream root cause (e.g., FCM credentials or R2 outage), re-enqueue the payload to its original `queue`, and remove the resolved item from `dead_letter`.

---

## 7. Incident Response Playbooks

### Playbook A: Porichoy Government e-KYC Gateway Outage / High Latency
* **Automatic Behavior (`FR-KYC-03` & `api-spec §15.5`):**
  * `opossum` circuit breaker (`getPorichoyVerifyBreaker`) wraps Porichoy HTTP calls (8s timeout, 50% error threshold, 30s reset).
  * Prometheus gauge `bechakena_porichoy_circuit_breaker_state` transitions to `2` (`open`).
  * `POST /api/v1/kyc/submit` **does NOT fail the user** — it saves encrypted storage keys and sets status to `manual_review` (`HTTP 202 Accepted`), routing the submission into `GET /api/v1/admin/kyc-queue`.
* **Operator Actions:**
  1. Alert Compliance Officers (`COMPLIANCE_OFFICER` / `ADMIN_LEAD`) that `manual_review` volume is elevated.
  2. Compliance staff review NID front/back + live selfie via 15-minute `no-store` presigned URLs in `/admin/kyc-queue` and issue `APPROVE`/`REJECT` decisions (`POST /admin/kyc/:id/decision`).
  3. Monitor `bechakena_porichoy_circuit_breaker_state` returning to `0` (`closed`) once Porichoy recovers.

### Playbook B: SMS OTP Gateway Degradation / Outage
* **Automatic Behavior (`FailoverSmsService`):**
  * Every OTP and critical security SMS first attempts the Primary BD aggregator (`SMS_PRIMARY_URL`, 4s timeout).
  * On error or timeout, `FailoverSmsService` **immediately retries via `SMS_SECONDARY_URL`** transparently.
  * Only if **both** telco aggregators are unreachable does `POST /api/v1/auth/otp/request` return `503 EXTERNAL_PROVIDER_DEGRADED` (`retryAfterSeconds: 60`).
* **Operator Actions:**
  1. Check telco BTRC masking/route status with Primary & Secondary SMS aggregators.
  2. Existing logged-in users remain unaffected for up to 30 days via rotating `bk_refresh_token` cookies.
  3. Rotate `SMS_PRIMARY_URL` / `SMS_SECONDARY_URL` credentials and perform rolling restart (`docker compose up -d --no-deps api-1 api-2 worker`) if switching providers.

### Playbook C: Active Fraud Wave / Law Enforcement Warrant Request
* **Emergency Account Kill Switch (`PERM-05`):**
  * `ADMIN_LEAD` calls `POST /api/v1/admin/users/:id/ban` with hardware/app `X-Admin-TOTP` code, `blacklistCanonicalNid: true`, `blacklistDeviceIds: true`.
  * Within `<10ms`: user status becomes `banned`, all active listings are soft-deleted, open chat threads are locked, Redis `banned_users` blocks all REST/WS calls, all refresh sessions are purged, active WebSockets receive `connection_revoked` and disconnect, and any sibling minor accounts under the same `guardianCanonicalNidHash` are automatically suspended (Contamination Rule).
* **Forensic Warrant Bundle (`PERM-06`):**
  * Verify official court/DMP Cyber Crime Unit warrant reference number.
  * `ADMIN_LEAD` calls `POST /api/v1/admin/warrant-export` with a fresh `X-Admin-TOTP` code (`totp_used` prevents replay).
  * Download the AES-256 encrypted ZIP via the 300-second presigned URL (`exportDownloadUrl`) and transmit the one-time `archivePassword` over a separate out-of-band secure channel to the authorized officer.
