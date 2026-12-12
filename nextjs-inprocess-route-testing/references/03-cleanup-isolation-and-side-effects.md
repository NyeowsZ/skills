# 03 — Cleanup, Isolation & Non-Fatal Side-Effect Verification

This reference covers database isolation, FK-safe teardown, `process.env` restoration, soft-delete/PII-scrub assertions, and non-fatal external side-effect testing.

---

## 1. Per-Run Unique Identifiers & Tracking Arrays

Even when running against a local PGlite file or shared dev Postgres, never hardcode static emails, usernames, or phone numbers. Derive them from `Date.now()` and record every created ID:

```ts
const suffix = Date.now();
const email = `profile-edit-${suffix}@example.com`;
const phone = `0917${String(suffix).slice(-7)}`;

const createdUserIds: string[] = [];
const createdAdminIds: string[] = [];
const createdHashes: string[] = [];
```

When a route creates a new row internally (e.g., re-registration), query its `id` immediately and push it onto `createdUserIds` so `finally` cleans it up too.

---

## 2. FK-Safe `finally` Teardown & `process.env` Restoration

Always restore `process.env` and delete database rows inside `finally`:

```ts
const origEmailEnabled = process.env.EMAIL_ENABLED;
const origEmailTestSink = process.env.EMAIL_TEST_SINK;
const origDevFixedOtp = process.env.DEV_FIXED_OTP;

try {
  // ... run tests ...
} finally {
  // 1. Restore env vars (delete if originally undefined)
  if (origEmailEnabled === undefined) delete process.env.EMAIL_ENABLED;
  else process.env.EMAIL_ENABLED = origEmailEnabled;

  if (origEmailTestSink === undefined) delete process.env.EMAIL_TEST_SINK;
  else process.env.EMAIL_TEST_SINK = origEmailTestSink;

  if (origDevFixedOtp === undefined) delete process.env.DEV_FIXED_OTP;
  else process.env.DEV_FIXED_OTP = origDevFixedOtp;

  clearCapturedTestEmails();

  // 2. Delete child/dependent rows before parent rows
  if (createdHashes.length > 0) {
    await db
      .delete(blacklistedIdentifiers)
      .where(inArray(blacklistedIdentifiers.identifierHash, createdHashes));
  }
  if (createdUserIds.length > 0) {
    await db
      .delete(emailVerificationCodes)
      .where(inArray(emailVerificationCodes.customerId, createdUserIds));
    await db
      .delete(customers)
      .where(inArray(customers.id, createdUserIds));
  }
  if (createdAdminIds.length > 0) {
    await db
      .delete(adminActionLogs)
      .where(inArray(adminActionLogs.adminId, createdAdminIds));
    await db
      .delete(admins)
      .where(inArray(admins.id, createdAdminIds));
  }
}
```

---

## 3. Verifying Soft-Delete, PII Scrubbing & Ledger Preservation

When testing destructive or compliance-sensitive endpoints (like account deletion), assert both HTTP responses and raw database state:

1. **Blocking guards**: Seed an active order or pending refund and assert `409 Conflict` on both OTP initiation and final deletion.
2. **PII scrub**: Query the user row after deletion and assert `deletedAt` is set, `email` is anonymized (`deleted+${id}@deleted.local`), `phoneNumber` is `""`, `mpin` is `null`, and `tokenVersion` incremented.
3. **Ephemeral token purge**: Assert `fcmTokens` and `emailVerificationCodes` rows for that user have `length === 0`.
4. **Financial ledger preservation**: Assert `orderAudits` (or ledger entries) still exist with intact `cashDelta` / amounts.
5. **Hashed blacklist enforcement**: For a blacklisted user who deletes their account, assert re-registration with the original email or phone returns `403`, then assert an admin unban endpoint removes the hashes and restores `201` registration eligibility.

---

## 4. Non-Fatal Side-Effect Verification

External broadcasters (webhooks, push notifications, realtime signals) must never crash the primary HTTP request. Test both disabled no-ops and unreachable network errors deterministically using `http://127.0.0.1:1`:

```ts
// 1. Feature disabled -> safe no-op returning false
process.env.REALTIME_ENABLED = "false";
const noopResult = await broadcastSignal(["staff:orders"], {
  event: "ORDER_CREATED",
  orderId: "test-order-id",
  updatedAt: new Date().toISOString(),
});
assert.equal(noopResult, false, "Expected false when REALTIME_ENABLED=false");

// 2. Unreachable local port -> catches network error and returns false (non-fatal)
process.env.REALTIME_ENABLED = "true";
process.env.REALTIME_URL = "http://127.0.0.1:1";
process.env.REALTIME_SERVICE_KEY = "test-service-key";
const failResult = await broadcastSignal(["staff:orders"], {
  event: "ORDER_UPDATED",
  orderId: "test-order-id",
  updatedAt: new Date().toISOString(),
});
assert.equal(failResult, false, "Expected non-fatal false on network error");
```

---

## 5. Pre-Commit Test Suite Verification Checklist

- [ ] Script runs cleanly via `npm run test:<suite>` with zero running Next.js or Docker servers.
- [ ] All `process.env` mutations are snapshotted and restored in `finally`.
- [ ] All seeded DB rows (including rows created by route handlers) are deleted in `finally`.
- [ ] No hardcoded secrets, production URLs, or personal emails/phone numbers appear in test fixtures.
- [ ] Process exits with code `0` on success and `1` on failure without hanging on PGlite handles.
