# End-to-End (E2E) Marketplace Flow Verification

This directory contains full-stack backend End-to-End tests (`flows.e2e.test.ts`) exercising Express REST endpoints (`/api/v1/*`), Socket.io real-time `/chat` namespaces, MongoDB Replica Set ACID transactions, Redis sliding-window rate limiters & ban sets, BullMQ worker handlers, and Pino zero-PII log redaction.

## PRD User Story & System Flow Traceability Matrix

| E2E Test Case | PRD System Flow (`§5`) | Buyer Stories (`B-01..B-05`) | Seller Stories (`S-01..S-05`) | Functional Requirements Verified |
|:---|:---|:---|:---|:---|
| **Flow 1:** Guest Search -> PDP -> OTP -> Click-to-Reveal -> Live Chat (`SCAM_WARNING`) -> Formal Offer -> Accept -> Mark Sold -> Buyer Confirm -> Review -> Trust & Snapshot Sync + Zero-PII Log Audit | Flow 1 (Discovery & Contact), Flow 3 (Chat, Offer & Deal Closure) | `B-01`, `B-02`, `B-03`, `B-04`, `B-05` | `S-03`, `S-04`, `S-05` | `FR-GEO-02`, `FR-PDP-01`, `FR-PDP-02`, `FR-AUTH-01`, `FR-CHT-01..04`, `FR-MOD-01`, `FR-MOD-03`, `NFR-SEC` |
| **Flow 2:** Buyer -> Adult e-KYC Auto-Approve -> 5 Active Ads -> 6th `422 QUOTA_EXCEEDED` -> `>30%` Price Edit (`under_review`) -> Moderation Worker Auto-Approves -> Delete Frees Quota | Flow 2 (Seller Onboarding & Listing Creation) | — | `S-01`, `S-02`, `S-03`, `S-04` | `FR-KYC-01`, `FR-KYC-02`, `FR-LST-01`, `FR-LST-02`, `FR-LST-03`, `FR-LST-04` |
| **Flow 3:** Under-18 Minor Guardian e-KYC -> 2 Minors Approved -> 3rd Minor `422 GUARDIAN_MINOR_LIMIT_REACHED` -> Minor #1 Turns 18 (`POST /kyc/upgrade-adult`) -> 3rd Minor Approved | Flow 2B (Under-18 Guardian Onboarding & Adult Upgrade) | — | `S-02` | `FR-KYC-01` (Guardian 2-Minor Cap & Adult Detachment) |
| **Flow 4:** Borderline Face Match (`64%`) -> `manual_review` Queue -> Compliance Officer Inspects Presigned KYC Queue (`ADMIN_KYC_VIEW`) & Approves (`KYC_MANUAL_APPROVE`) | Flow 2C (Manual e-KYC Compliance Review) | — | `S-02` | `FR-KYC-03`, `FR-KYC-04`, `PERM-03` |
| **Flow 5:** Buyer Scam Report -> Moderator Takedown (`REMOVE_LISTING_AND_WARN_USER`) -> Admin Lead TOTP Kill Switch Ban -> Live Socket `connection_revoked` & Disconnect -> Blacklisted NID Re-KYC Blocked (`403`) -> OTP-Verified Appeal -> Compliance Reinstates Account | Flow 4 (Abuse Reporting, Global Kill Switch & Ban Appeal) | `B-03` | `S-01`, `S-02` | `FR-AUTH-04`, `FR-MOD-02`, `PERM-01..05` |
| **Flow 6:** Verified Seller SIM Loss -> New Phone Login (`PHONE_MIGRATION`) -> Live Selfie + Canonical NID Match -> Account Migrated, `trustScore` Preserved, Old Sessions Revoked | Flow 5 (Phone Number Recovery After SIM Loss) | — | `S-01`, `S-05` | `FR-AUTH-03`, `FR-AUTH-04` |
| **Flow 7:** Day-27 Expiry Warning Cron (`LISTING_EXPIRING`) -> Day-30 Auto-Expiry Cron (Frees Quota Slot) -> 1-Click Seller Renewal (`POST /listings/:id/renew`) | Flow 6 (30-Day Listing Expiry & Renewal) | — | `S-04` | `FR-LST-05` |

## Running the E2E Suite Locally

```bash
pnpm --filter @becha-kena/api exec vitest run tests/e2e/flows.e2e.test.ts
```
