# 03: Auth, Listing & Moderation Invariants for Soft-Deleted Tombstones

Soft-deleting a customer leaves a tombstone row in `customers` (`deleted_at IS NOT NULL`, `email = 'deleted+<id>@deleted.local'`). Every downstream auth, listing, and moderation touchpoint must enforce tombstone invariants.

---

## 1. Auth, Refresh & Realtime Token Revocation

Bumping `token_version` inside the deletion transaction invalidates all existing JWTs, refresh tokens, and Realtime/WebSocket tokens, while `deleted_at IS NOT NULL` provides defense-in-depth.

### Customer Request Auth Middleware (`authenticateCustomerRequest`)
```ts
const customer = await db.query.customers.findFirst({
  where: eq(customers.id, auth.session.userId),
  columns: { passwordHash: false, mpin: false },
});

if (!customer || customer.deletedAt) {
  return { session: null, error: "Account not found or has been removed", status: 404 };
}

if ((auth.session.tv ?? 0) !== customer.tokenVersion) {
  return { session: null, error: "Session revoked. Please log in again.", status: 401 };
}
```
> **Design Note:** Do **not** reject `customer.blacklisted === true` in base `authenticateCustomerRequest`. Blacklisted users still need to view/claim existing active orders and initiate self-service account deletion. Apply blacklist checks selectively on new order creation and session refresh.

### Session Refresh (`POST /api/v1/customer/refresh`)
Must check all four guards in order before issuing a new access token:
1. `!customer || customer.deletedAt` -> `404 Not Found`
2. `(payload.tv ?? 0) !== customer.tokenVersion` -> `401 Unauthorized`
3. `!customer.emailVerified` -> `403 EmailNotVerified`
4. `customer.blacklisted` -> `403 Forbidden`

### Multi-Role / Realtime Auth (`authenticateAnyV1User`)
When authenticating WebSocket/SSE/Realtime channels for `role === "CUSTOMER"`, query `{ id, tokenVersion, deletedAt }` and reject with `401` if `!existingCustomer || existingCustomer.deletedAt || (payload.tv ?? 0) !== existingCustomer.tokenVersion`.

---

## 2. Admin Listings, KPI Dashboards & Financial Reconciliation

| Query Type | Filter on `customers.deleted_at` | Reason |
| :--- | :--- | :--- |
| **Admin Customer Directory** (`GET /admin/customers`) | `WHERE deleted_at IS NULL` | Prevents `"Deleted User"` tombstones from cluttering customer management tables. |
| **Dashboard Active User Counts** (`GET /admin/dashboard`) | `WHERE deleted_at IS NULL` | Ensures total customer KPIs reflect active accounts only. |
| **Financial Reconciliation & Order Audits** (`GET /admin/reconciliation`) | **No filter** (include tombstones) | Preserves 100% of historical cash totals, order counts, and audit trails. |

---

## 3. Admin Moderation Guards (`409 Conflict`)

Admins must not be able to blacklist or unblacklist a soft-deleted tombstone:

- **`POST /api/v1/admin/customers/:id/blacklist`**:
  ```ts
  if (existing.deletedAt) {
    return jsonError("Cannot restrict a deleted customer account", 409, "Conflict");
  }
  ```
- **`POST /api/v1/admin/customers/:id/unblacklist`**:
  ```ts
  if (existing.deletedAt) {
    return jsonError("Cannot restore a deleted customer account", 409, "Conflict");
  }
  ```
  To lift a ban for a previously deleted blacklisted user, use `POST /api/v1/admin/customers/unban-identifier` instead.

---

## 4. End-to-End Verification Checklist

Before shipping, verify all 9 scenarios in an automated integration test suite (e.g., against local PostgreSQL or PGlite):

- [ ] **Active order block**: `send-otp` and `delete` both return `409 ActiveOrdersExist` with accurate `blockingCounts.activeOrders`.
- [ ] **Pending cash refund block**: Cancelled paid order with `isRefunded = false` and `courierPaid = false` returns `409 ActiveOrdersExist` with `blockingCounts.pendingRefunds >= 1`.
- [ ] **Abandoned draft auto-cancel**: Unpaid `PAYMENT_REQUIRED` draft is automatically cancelled with `cancelledDraftCount: 1` and an audit log entry (`cashDelta: 0`).
- [ ] **PII scrubbing & ledger preservation**: Customer row has `deleted+<id>@deleted.local`, `"Deleted User"`, empty phone, `mpin = null`, `deletedAt != null`; historical orders retain amounts/audits while `recipientName` is scrubbed to `"Deleted User"`.
- [ ] **Device & OTP purge**: `fcm_tokens` and `email_verification_codes` for the user are empty after deletion.
- [ ] **Instant session revocation**: Existing `authToken`, `refreshToken`, and Realtime token all fail immediately (`401`/`404`) after deletion.
- [ ] **Normal user re-registration**: A non-blacklisted deleted user can register again with their original email (`201 Created`).
- [ ] **Blacklisted user anti-evasion**: A blacklisted user who deletes their account has HMAC hashes inserted into `blacklisted_identifiers`; attempting to re-register with the same email OR phone (including alternate formatting like `+639...` vs `09...`) returns `403 AccountBlacklisted`.
- [ ] **Admin unban & tombstone guards**: `POST /admin/customers/unban-identifier` removes the hash(es) and allows re-registration; `POST /admin/customers/:id/blacklist` and `/unblacklist` on the deleted tombstone return `409 Conflict`.
