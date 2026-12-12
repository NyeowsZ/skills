# 01: Transactional Soft-Delete & PII Scrubbing Blueprint

This reference details the database schema, unsettled-obligation guards, 3-step deletion API contract, and the atomic 6-step anonymization transaction.

---

## 1. Database Migration Schema

Never hard-delete customer rows when `orders` or `order_audits` reference `customers.id` with `ON DELETE CASCADE`. Add a nullable `deleted_at` column to `customers` and a dedicated `blacklisted_identifiers` table:

```sql
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;
CREATE INDEX IF NOT EXISTS "customers_deleted_at_idx" ON "customers" USING btree ("deleted_at");

CREATE TABLE IF NOT EXISTS "blacklisted_identifiers" (
  "id" text PRIMARY KEY NOT NULL,
  "identifier_type" text NOT NULL, -- 'EMAIL' | 'PHONE'
  "identifier_hash" text NOT NULL,
  "reason" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "blacklisted_identifiers_identifier_hash_unique" UNIQUE("identifier_hash")
);

CREATE INDEX IF NOT EXISTS "blacklisted_identifiers_type_created_idx"
  ON "blacklisted_identifiers" USING btree ("identifier_type", "created_at" DESC NULLS LAST);
```

---

## 2. Unsettled-Obligation Guards (`409 ActiveOrdersExist`)

Before sending an OTP (fast-fail) and again inside the final deletion transaction (race-condition guard), query both **active orders** and **unrefunded paid cancellations**:

```ts
export const ACTIVE_BLOCKING_STATUSES = [
  "AWAITING_PARCEL",
  "READY_TO_CLAIM",
] as const;

export const AUTO_CANCEL_DRAFT_STATUSES = [
  "PENDING_INITIALIZATION",
  "PAYMENT_REQUIRED",
] as const;

export interface BlockingOrderCounts {
  activeOrders: number;
  pendingRefunds: number;
}

export async function getCustomerBlockingOrderCounts(
  customerId: string,
  executor = db
): Promise<BlockingOrderCounts> {
  const [activeRows, pendingRefundRows] = await Promise.all([
    executor
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(
        and(
          eq(orders.customerId, customerId),
          inArray(orders.status, ACTIVE_BLOCKING_STATUSES)
        )
      ),
    executor
      .select({ count: sql<number>`count(*)::int` })
      .from(orders)
      .where(
        and(
          eq(orders.customerId, customerId),
          eq(orders.status, "CANCELLED"),
          eq(orders.isRefunded, false),
          sql`${orders.activatedAt} IS NOT NULL`,
          sql`${orders.amountReceived} > 0`,
          eq(orders.courierPaid, false)
        )
      ),
  ]);

  return {
    activeOrders: Number(activeRows[0]?.count ?? 0),
    pendingRefunds: Number(pendingRefundRows[0]?.count ?? 0),
  };
}
```

### Standard `409 Conflict` Response Contract
Return structured counts so client apps can explain *why* deletion is blocked:

```json
{
  "error": "ActiveOrdersExist",
  "message": "You cannot delete your account while you have active parcels or pending cash refunds.",
  "blockingCounts": {
    "activeOrders": 1,
    "pendingRefunds": 0
  }
}
```

---

## 3. 3-Step Deletion API Flow

Requiring both **Email OTP verification** and **current password re-authentication** prevents unauthorized deletion from an unattended logged-in device.

| Step | Endpoint | Auth | Key Behavior |
| :--- | :--- | :--- | :--- |
| **1** | `POST /api/v1/customer/account/delete/send-otp` | `Bearer <authToken>` | Fast-fails with `409 ActiveOrdersExist` if obligations exist. Issues 6-digit `ACCOUNT_DELETION` OTP and emails it. On SMTP failure, calls `revokeUnsentOtp(otpId)` and returns `503`. Returns `429` on cooldown/rate-limit. |
| **2** | `POST /api/v1/customer/account/delete/verify-otp` | `Bearer <authToken>` | Validates `/^\d{6}$/`, verifies & consumes OTP, and returns a short-lived signed `deleteAccountToken` (10 min TTL) bound to `userId`, `email`, and `tokenVersion`. |
| **3** | `POST /api/v1/customer/account/delete` | `Bearer <authToken>` | Verifies `deleteAccountToken` (`purpose === "ACCOUNT_DELETION"`, `userId` match, `tv === customer.tokenVersion`), verifies `password` via `bcrypt.compare`, executes the atomic 6-step transaction, and sends a best-effort confirmation email. |

> **Important:** Allow logged-in **blacklisted** customers to invoke this flow so they can exercise their right to delete their PII. Their identifiers will be preserved as keyed HMAC hashes before scrubbing.

---

## 4. Atomic 6-Step Anonymization Transaction

Capture `originalEmail` and `originalFirstName` **before** starting the transaction. Inside `db.transaction(async (tx) => { ... })`, execute these 6 steps in order:

1. **Re-Verify Account State**: Query `customers` with `id = customerRow.id AND deleted_at IS NULL`. Return `NOT_FOUND` if already deleted by a concurrent request.
2. **Re-Verify Unsettled Obligations**: Call `getCustomerBlockingOrderCounts(locked.id, tx)`. Return `BLOCKED` if `activeOrders > 0 || pendingRefunds > 0`.
3. **Auto-Cancel Abandoned Unpaid Drafts**:
   - Update `orders` where `customerId = locked.id` and `status IN AUTO_CANCEL_DRAFT_STATUSES` to `status = "CANCELLED"`, `cancelledByRole = "CUSTOMER"`, `cancelReason = "Account deleted by customer"`, appending a timeline entry to `statusTimeline`.
   - Record an order audit entry (`cashDelta: 0`, `metadata: { reason: "ACCOUNT_DELETED" }`) for each cancelled draft.
4. **Retain Hashed Blacklist Identifiers (If Blacklisted)**:
   - If `locked.blacklisted === true`, compute `hashBlacklistedEmail(locked.email)` and (if non-empty) `hashBlacklistedPhone(locked.phoneNumber)`.
   - Insert into `blacklisted_identifiers` with `.onConflictDoNothing({ target: blacklistedIdentifiers.identifierHash })`.
5. **Scrub PII on Historical Orders & Anonymize Customer Row**:
   - Update `orders` set `recipientName = "Deleted User"` where `customerId = locked.id` (leave amounts, timestamps, and audit trails intact).
   - Generate an unusable password hash: `` `!DELETED:${crypto.randomBytes(16).toString("hex")}` `` (cannot match any valid bcrypt hash).
   - Update `customers`:
     ```ts
     await tx
       .update(customers)
       .set({
         email: `deleted+${locked.id}@deleted.local`,
         passwordHash: unusablePasswordHash,
         firstName: "Deleted",
         lastName: "User",
         middleInitial: null,
         phoneNumber: "",
         mpin: null,
         emailVerified: false,
         emailVerifiedAt: null,
         tokenVersion: sql`${customers.tokenVersion} + 1`,
         deletedAt: now,
         updatedAt: now,
       })
       .where(eq(customers.id, locked.id));
     ```
6. **Purge Device Push Tokens & OTP History**:
   - `DELETE FROM fcm_tokens WHERE user_id = locked.id`
   - `DELETE FROM email_verification_codes WHERE customer_id = locked.id OR email = locked.email`

### Post-Transaction Confirmation Email
After the transaction commits, dispatch a best-effort confirmation email to `originalEmail` wrapped in `try/catch` (log warning on failure; never fail the `200 OK` response after deletion has already committed). Return:

```json
{
  "statusMessage": "Your account has been permanently deleted.",
  "deletedAt": "2026-12-05T09:30:00.000Z",
  "cancelledDraftCount": 0
}
```
