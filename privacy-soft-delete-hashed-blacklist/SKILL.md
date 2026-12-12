---
name: privacy-soft-delete-hashed-blacklist
description: >-
  Implements ledger-safe customer account deletion with in-place PII anonymization,
  unsettled-obligation guards, abandoned-draft auto-cancellation, instant session/device
  revocation, and zero-PII anti-evasion blacklist retention using domain-separated keyed
  HMAC-SHA256 hashes. Use when building GDPR/privacy-compliant account deletion,
  preventing foreign-key ledger corruption on user deletion, or blocking banned users
  from re-registering without storing plaintext PII.
compatibility: Node.js 18+ / TypeScript / PostgreSQL (Drizzle ORM or equivalent SQL)
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Privacy Soft-Delete & Hashed Blacklist (`privacy-soft-delete-hashed-blacklist`)

A production-tested architectural pattern for permanently deleting customer accounts in transactional systems (e-commerce, logistics, fintech, SaaS) without corrupting historical financial ledgers or enabling banned users to evade restrictions via delete-and-re-register loops.

Hard-deleting a user row in a relational database with `ON DELETE CASCADE` destroys historical orders, cash audits, and reconciliation reports. Conversely, retaining plaintext emails or phone numbers after deletion violates data-minimization and privacy regulations. This skill codifies an atomic **soft-delete + in-place PII anonymization** pipeline paired with a **zero-PII keyed HMAC-SHA256 blacklist**.

---

## When to Use This Skill

- When implementing self-service account deletion ("Delete My Account") in an app that maintains financial ledgers, order histories, or immutable audit logs.
- When you must satisfy privacy/PII erasure requirements (GDPR, App Store / Play Store account deletion mandates) while preserving referential integrity.
- When a banned/blacklisted user could otherwise delete their account and immediately re-register with the same email or phone number.
- When designing multi-step deletion verification (Email OTP + short-lived signed token + password re-authentication) with unsettled-obligation guards.
- When auditing existing auth middleware, refresh routes, admin listings, and moderation endpoints for soft-deleted tombstone leaks.

---

## Core Invariants & Anti-Patterns

1. **Never Hard-Delete Ledger-Bearing Users**: Always anonymize in-place (`deleted+<id>@deleted.local`, `"Deleted User"`, empty phone, cleared PIN/MFA, unusable password hash `!DELETED:<randomHex>`), set `deleted_at`, and keep the primary key intact for `orders` and `order_audits`.
2. **Double-Check Unsettled Obligations**: Fast-fail upfront before sending the deletion OTP (`409 ActiveOrdersExist`) AND re-verify inside the final database transaction to eliminate race conditions (e.g., an order transitioning to active between OTP verification and final confirmation).
3. **Auto-Cancel Only Zero-Cash Drafts**: Unpaid, unactivated drafts (e.g., `PENDING_INITIALIZATION`, `PAYMENT_REQUIRED`) are automatically cancelled with audit entries inside the deletion transaction; active orders and unrefunded paid cancellations strictly block deletion.
4. **Domain-Separated Keyed HMAC-SHA256 (Never Plain SHA-256)**: Plain SHA-256 of emails or phone numbers is vulnerable to rainbow-table/enumeration attacks. Always use keyed `HMAC-SHA256` with a dedicated secret (`BLACKLIST_HMAC_SECRET`), canonicalized input, and explicit domain separation (`blacklist-v1:email:<norm>`, `blacklist-v1:phone:<norm>`).
5. **Instant Multi-Channel Revocation**: Inside the deletion transaction, increment `token_version` (revoking all JWTs, refresh tokens, and WebSocket/Realtime tokens immediately) and hard-delete `fcm_tokens` and `email_verification_codes`.
6. **Capture Original Email Pre-Scrub for Confirmation**: Read `originalEmail` and `originalFirstName` before the transaction commits so you can dispatch a best-effort post-deletion confirmation email without retaining PII in the database.
7. **Guard Every Tombstone Touchpoint**: Auth middleware, refresh endpoints, Realtime auth, admin customer listings, KPI dashboards, and admin blacklist/unblacklist routes must explicitly handle `deleted_at IS NOT NULL`.

---

## Progressive Disclosure Reference Architecture

Deep implementation blueprints, SQL schemas, code recipes, and verification checklists are organized into three modular references:

- [01-transactional-soft-delete-and-pii-scrubbing.md](./references/01-transactional-soft-delete-and-pii-scrubbing.md): Database migration schema, 3-step OTP + password deletion API flow, unsettled-obligation queries (`409 ActiveOrdersExist`), and the atomic 6-step anonymization transaction.
- [02-hashed-blacklist-and-admin-unban.md](./references/02-hashed-blacklist-and-admin-unban.md): Email and phone canonicalization, domain-separated keyed HMAC-SHA256 helper, registration gate (`403 AccountBlacklisted`), and the admin `unban-identifier` endpoint.
- [03-tombstone-auth-listing-and-moderation-invariants.md](./references/03-tombstone-auth-listing-and-moderation-invariants.md): Auth/refresh/Realtime revocation guards, admin listing and dashboard exclusions, moderation `409` guards on tombstones, and the end-to-end verification matrix.

---

## Step-by-Step Implementation Workflow

```mermaid
flowchart TD
    S1["1. Schema Migration<br/>customers.deleted_at + blacklisted_identifiers"] --> S2["2. Hashing Utility<br/>Canonicalize + Keyed HMAC-SHA256"]
    S2 --> S3["3. Obligation Guard<br/>Active Orders & Pending Refunds Check"]
    S3 --> S4["4. 3-Step Deletion API<br/>send-otp -> verify-otp -> atomic delete TX"]
    S4 --> S5["5. Registration & Unban<br/>Block hashed matches + Admin unban"]
    S5 --> S6["6. Tombstone Invariants<br/>Auth, Refresh, Listings, Moderation Guards"]
```

### Phase 1: Database Schema & Migration
1. Add nullable `deleted_at` (`timestamp with time zone`) and a btree index to the `customers` table.
2. Create `blacklisted_identifiers` (`id`, `identifier_type`, `identifier_hash` UNIQUE, `reason`, `created_at`) with a composite index on `(identifier_type, created_at DESC)`.
3. See [01-transactional-soft-delete-and-pii-scrubbing.md](./references/01-transactional-soft-delete-and-pii-scrubbing.md) for the exact SQL migration.

### Phase 2: Keyed HMAC-SHA256 Identifier Hashing
1. Implement canonicalizers for email (trim + lowercase) and phone numbers (strip formatting, normalize country code to a single canonical format).
2. Implement `hashBlacklistedEmail` and `hashBlacklistedPhone` using `crypto.createHmac("sha256", secret)` with domain-separated prefixes (`blacklist-v1:email:`, `blacklist-v1:phone:`).
3. Configure `BLACKLIST_HMAC_SECRET` (32-byte hex secret) in production with a documented fallback or fail-fast startup check.
4. See [02-hashed-blacklist-and-admin-unban.md](./references/02-hashed-blacklist-and-admin-unban.md).

### Phase 3: 3-Step Deletion Flow & Atomic Transaction
1. **`POST /account/delete/send-otp`**: Authenticate customer, fast-fail with `409 ActiveOrdersExist` if unsettled obligations exist, issue a 6-digit `ACCOUNT_DELETION` OTP, and email it (revoking the OTP if email delivery fails).
2. **`POST /account/delete/verify-otp`**: Verify and consume the OTP, then issue a short-lived signed `deleteAccountToken` (e.g., 10 min TTL) bound to `userId` and `tokenVersion`.
3. **`POST /account/delete`**: Verify `deleteAccountToken` (`userId` + `tv`), verify current password via `bcrypt.compare`, then run the atomic 6-step transaction (re-check obligations, auto-cancel drafts, insert blacklist hashes if blacklisted, scrub order PII, anonymize customer row + bump `token_version`, purge push tokens and OTPs).
4. Send a best-effort confirmation email to the pre-captured original email address.

### Phase 4: Registration Gate & Admin Unban
1. In `POST /register`, compute candidate HMAC hashes for the submitted email and phone number and query `blacklisted_identifiers` before hashing the password or inserting a row. Return `403 AccountBlacklisted` on match.
2. Implement `POST /admin/customers/unban-identifier` accepting `{ email?, phoneNumber?, reason? }` to hash inputs, delete matching rows from `blacklisted_identifiers`, and log an `IDENTIFIER_UNBANNED` admin audit event.

### Phase 5: Enforce Tombstone Invariants & Verify
1. Update customer auth middleware, refresh token route, and Realtime/WebSocket auth to reject `deletedAt !== null` or mismatched `tokenVersion`.
2. Exclude `deleted_at IS NOT NULL` from active admin customer tables and KPI counts while preserving joins for financial reconciliation.
3. Return `409 Conflict` when admins attempt to blacklist or unblacklist a deleted tombstone.
4. Run the verification checklist in [03-tombstone-auth-listing-and-moderation-invariants.md](./references/03-tombstone-auth-listing-and-moderation-invariants.md).
