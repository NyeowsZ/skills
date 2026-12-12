# 02: Keyed HMAC-SHA256 Identifier Hashing & Admin Unban Flow

This reference covers zero-PII blacklist retention so normal deleted users can re-register freely while blacklisted users cannot evade bans by deleting and recreating their accounts.

---

## 1. Threat Model & Design Goals

- **Normal deleted user**: Because `customers.email` is rewritten to `deleted+<id>@deleted.local`, the original email is freed from the `UNIQUE` constraint and the user can re-register later.
- **Blacklisted deleted user**: Before scrubbing PII, the system stores non-reversible keyed `HMAC-SHA256` hashes of their normalized email and phone number in `blacklisted_identifiers`.
- **Why Keyed HMAC-SHA256 (Not Plain SHA-256)**: Phone numbers and emails have low entropy and predictable formats. Plain SHA-256 hashes can be reversed via offline brute-force or rainbow tables if the database leaks. Keyed `HMAC-SHA256` with a server-side secret prevents offline reversal without the secret.
- **Domain Separation**: Prefixing inputs with `blacklist-v1:email:` and `blacklist-v1:phone:` prevents cross-type hash collisions and allows future versioning (`blacklist-v2:...`).

---

## 2. Canonicalization & Hashing Utility

```ts
import crypto from "node:crypto";

function getBlacklistHmacSecret(): string {
  const secret =
    process.env.BLACKLIST_HMAC_SECRET?.trim() || process.env.JWT_SECRET?.trim();
  if (!secret) {
    throw new Error(
      "FATAL: BLACKLIST_HMAC_SECRET or JWT_SECRET environment variable is required for blacklist hashing."
    );
  }
  return secret;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Canonicalizes phone numbers consistently before hashing.
 * Example below normalizes Philippine numbers (+639... / 639... -> 09...).
 * For multi-region apps, canonicalize to strict E.164 (e.g., +15551234567).
 */
export function normalizePhoneForHash(phone: string): string {
  const digits = phone.replace(/[^\d+]/g, "");
  if (digits.startsWith("+63") && digits.length === 13) {
    return `0${digits.slice(3)}`;
  }
  if (digits.startsWith("63") && digits.length === 12) {
    return `0${digits.slice(2)}`;
  }
  return digits;
}

export function hashBlacklistedEmail(email: string): string {
  const normalized = normalizeEmail(email);
  return crypto
    .createHmac("sha256", getBlacklistHmacSecret())
    .update(`blacklist-v1:email:${normalized}`)
    .digest("hex");
}

export function hashBlacklistedPhone(phone: string): string {
  const normalized = normalizePhoneForHash(phone);
  return crypto
    .createHmac("sha256", getBlacklistHmacSecret())
    .update(`blacklist-v1:phone:${normalized}`)
    .digest("hex");
}
```

### Secret Management Rule
- Provision a dedicated 32-byte hex secret (`openssl rand -hex 32`) in `BLACKLIST_HMAC_SECRET`.
- **Backup & Rotation Warning**: Rotating `BLACKLIST_HMAC_SECRET` invalidates lookups against previously stored hashes in `blacklisted_identifiers`. Keep the secret backed up in your secrets manager; if rotation is required, support dual-key verification during migration.

---

## 3. Registration Gate (`403 AccountBlacklisted`)

In `POST /api/v1/customer/register`, check `blacklisted_identifiers` **immediately after input validation** and **before** checking existing accounts or running expensive `bcrypt.hash`:

```ts
const candidateHashes = [
  hashBlacklistedEmail(email),
  hashBlacklistedPhone(phoneNumber),
];

const blacklistedMatch = await db.query.blacklistedIdentifiers.findFirst({
  where: inArray(blacklistedIdentifiers.identifierHash, candidateHashes),
  columns: { id: true },
});

if (blacklistedMatch) {
  return jsonError(
    "This account is not eligible for registration. Please contact support.",
    403,
    "AccountBlacklisted"
  );
}
```

> **Security Note:** Return a generic eligibility message (`"This account is not eligible for registration. Please contact support."`) rather than revealing whether the email or the phone number triggered the match.

---

## 4. Admin Unban Identifier Flow

Because `blacklisted_identifiers` stores zero plaintext PII, admins cannot browse a list of banned emails. Instead, when a user appeals through support and provides their email or phone number, an admin invokes `POST /api/v1/admin/customers/unban-identifier`:

- **Auth**: Admin session (`authenticateAdminRequest`).
- **Request Body**: `{ "email"?: string, "phoneNumber"?: string, "reason"?: string }` (require at least one of `email` or `phoneNumber`).
- **Logic**:
  1. Compute `hashBlacklistedEmail(email)` and/or `hashBlacklistedPhone(phoneNumber)` using the exact same canonicalizers.
  2. Delete matching rows from `blacklisted_identifiers` using `inArray(blacklistedIdentifiers.identifierHash, hashesToRemove)` with `.returning({ id, identifierType })`.
  3. Record an admin audit log (`action: "IDENTIFIER_UNBANNED"`, `targetType: "BLACKLISTED_IDENTIFIER"`, `details: { identifierTypes, removedCount, reason }`) — avoid logging raw PII if your audit log is subject to erasure.
  4. Return `{ statusMessage, removedCount }`.
