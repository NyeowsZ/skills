# 02 — Order Concurrency, Partial Unique Indexes & Competing-Draft Auto-Cancel

This reference codifies concurrency-safe order state machines in PostgreSQL + Drizzle ORM: canonical tracking ID normalization, partial unique indexes allowing post-claim reuse, optimistic `UPDATE ... WHERE ... RETURNING`, depth-4 `23505` error inspection, transactional competing-draft auto-cancellation, and unified refund computation.

---

## 1. Tracking ID Canonicalization & Partial Unique Indexes

### Canonical Normalization (App + Migration Parity)
Always strip all whitespace and uppercase tracking IDs before write and lookup so B-tree equality matches consistently:

```ts
export function normalizeTrackingId(raw: string): string {
  return raw.trim().replace(/\s+/g, "").toUpperCase();
}
```

Backfill existing rows with the exact PostgreSQL equivalent before creating indexes:

```sql
UPDATE "orders"
SET "tracking_id" = upper(regexp_replace("tracking_id", '[[:space:]]+', '', 'g'))
WHERE "tracking_id" IS NOT NULL;
```

### Partial Unique Index for Active Paid Parcels Only
Only `AWAITING_PARCEL` and `READY_TO_CLAIM` enforce global tracking ID uniqueness. Excluding `PENDING_INITIALIZATION` and `PAYMENT_REQUIRED` lets multiple customers draft orders before counter payment, while excluding `CLAIMED`, `CANCELLED`, and `REFUNDED` permits courier tracking ID reuse once a parcel completes:

```sql
DROP INDEX IF EXISTS "orders_paid_tracking_id_unique";
CREATE UNIQUE INDEX "orders_paid_tracking_id_unique"
  ON "orders" USING btree ("tracking_id")
  WHERE "orders"."tracking_id" IS NOT NULL
    AND "orders"."status" IN ('AWAITING_PARCEL', 'READY_TO_CLAIM');
```

Mirror this exact predicate in `schema.ts` alongside supporting partial indexes:

```ts
(table) => [
  uniqueIndex("orders_paid_tracking_id_unique")
    .on(table.trackingId)
    .where(sql`${table.trackingId} IS NOT NULL AND ${table.status} IN ('AWAITING_PARCEL', 'READY_TO_CLAIM')`),
  index("orders_unpaid_tracking_id_idx")
    .on(table.trackingId)
    .where(sql`${table.trackingId} IS NOT NULL AND ${table.status} IN ('PENDING_INITIALIZATION', 'PAYMENT_REQUIRED')`),
  index("orders_cancelled_unrefunded_idx")
    .on(table.timestamp.desc())
    .where(
      sql`${table.status} = 'CANCELLED' AND ${table.isRefunded} = false AND ${table.activatedAt} IS NOT NULL AND ${table.amountReceived} > 0 AND ${table.courierPaid} = false`
    ),
  index("orders_non_draft_timestamp_idx")
    .on(table.timestamp.desc())
    .where(sql`${table.status} <> 'PENDING_INITIALIZATION'`),
]
```

### O(log N) Pre-Check (`hasActivePaidTrackingId`)
Use exact equality + `inArray` so PostgreSQL performs an index-only / index scan on `orders_paid_tracking_id_unique`:

```ts
export const PAID_ACTIVE_ORDER_STATUSES = ["AWAITING_PARCEL", "READY_TO_CLAIM"] as const;

export async function hasActivePaidTrackingId(
  normalizedTrackingId: string,
  excludeOrderId?: string
): Promise<boolean> {
  const conditions = [
    eq(orders.trackingId, normalizedTrackingId),
    inArray(orders.status, [...PAID_ACTIVE_ORDER_STATUSES]),
  ];
  if (excludeOrderId) conditions.push(ne(orders.id, excludeOrderId));

  const existing = await db.query.orders.findFirst({
    where: and(...conditions),
    columns: { id: true },
  });
  return Boolean(existing);
}
```

---

## 2. Optimistic Concurrency Control (`WHERE ... RETURNING`)

Never rely solely on a `SELECT` check followed by an unconditional `UPDATE ... WHERE id = $1`. Two simultaneous clicks (e.g. double-tapping "Pay Courier" or "Release Refund") will both pass the read check and double-post cash-ledger events.

**Two-Step Pattern:**
1. Pre-read the order (excluding heavy blobs) to return clear, domain-specific `400`/`403`/`404`/`409` messages.
2. Repeat **every** status, flag, ownership, and time-window invariant inside the `UPDATE ... WHERE` clause with `.returning({ id: orders.id })`. If 0 rows return, respond with `409 Conflict`.

### Lifecycle Guard Matrix

| Transition | Required SQL `WHERE` Guards (in addition to `eq(orders.id, order.id)`) |
| :--- | :--- |
| **Activate (Cash Deposit)** | `eq(orders.status, "PAYMENT_REQUIRED")` |
| **Pay Courier** | `eq(orders.status, "AWAITING_PARCEL")`, `eq(orders.courierPaid, false)` |
| **Attach Proof Photo** | `eq(orders.status, "AWAITING_PARCEL")`, `eq(orders.courierPaid, true)` |
| **Claim Release** | `eq(orders.status, "READY_TO_CLAIM")`, `eq(orders.claimRequested, true)`, `gte(orders.claimExpiresAt, now)` |
| **Customer Cancel** | `eq(orders.customerId, userId)`, `inArray(orders.status, ["PENDING_INITIALIZATION", "PAYMENT_REQUIRED", "AWAITING_PARCEL"])`, `eq(orders.courierPaid, false)` |
| **Refund Release** | `eq(orders.status, "CANCELLED")`, `eq(orders.isRefunded, false)`, `eq(orders.courierPaid, false)`, `isNotNull(orders.activatedAt)`, `isNotNull(orders.amountReceived)`, `gt(orders.amountReceived, 0)`, `gte(orders.amountReceived, orders.price)`, `eq(orders.refundRequested, true)`, `gte(orders.refundExpiresAt, now)` |

---

## 3. Depth-4 PostgreSQL `23505` Inspection (`isUniqueViolation`)

Even with `hasActivePaidTrackingId`, two concurrent activations for the same tracking ID can race between the `SELECT` and `UPDATE`. PostgreSQL enforces the invariant via `orders_paid_tracking_id_unique`, throwing SQLSTATE `23505`.

**Pitfall**: Drizzle ORM wraps driver errors (`pg`, `postgres.js`, `PGlite`) in nested `.cause` objects, so `err.code === "23505"` directly on the caught error often evaluates to `false`. Walk `.cause` up to depth 4:

```ts
interface PostgresErrorLike {
  code?: unknown;
  constraint?: unknown;
  constraint_name?: unknown;
  message?: unknown;
  cause?: unknown;
}

export function isUniqueViolation(err: unknown, constraintName?: string): boolean {
  let current: unknown = err;
  for (let depth = 0; depth <= 4 && current && typeof current === "object"; depth++) {
    const rec = current as PostgresErrorLike;
    if (rec.code === "23505") {
      if (!constraintName) return true;
      if (
        rec.constraint === constraintName ||
        rec.constraint_name === constraintName ||
        (typeof rec.message === "string" && rec.message.includes(constraintName))
      ) {
        return true;
      }
    }
    current = rec.cause;
  }
  return false;
}
```

---

## 4. Transactional Competing-Draft Auto-Cancellation

When staff activates an order with a normalized tracking ID, any other unpaid draft (`PENDING_INITIALIZATION` or `PAYMENT_REQUIRED`) referencing the same tracking ID—either directly in `orders.tracking_id` OR inside OCR screenshot metadata `order_screenshots.checks->>'trackingId_strict'`—must be atomically cancelled in the **same transaction**:

```ts
const txResult = await db.transaction(async (tx) => {
  const [activated] = await tx
    .update(orders)
    .set({
      ...(normalizedTrackingId ? { trackingId: normalizedTrackingId } : {}),
      amountReceived: body.amountReceived,
      change,
      status: "AWAITING_PARCEL",
      activatedAt: now,
      activatedBy: auth.session.userId,
      statusTimeline: appendStatusTimelineSql("AWAITING_PARCEL", nowIso),
      modifiedBy: auth.session.userId,
      timestamp: now,
    })
    .where(and(eq(orders.id, order.id), eq(orders.status, "PAYMENT_REQUIRED")))
    .returning({ id: orders.id });

  if (!activated) return { activated: undefined, autoCancelled: [] };

  // Record ACTIVATED audit inside tx (see Reference 04)
  await recordOrderAudit({ /* ... */ }, tx);

  if (!normalizedTrackingId) return { activated, autoCancelled: [] };

  const competingRows = await tx
    .select({ id: orders.id, customerId: orders.customerId, ticketCode: orders.ticketCode, status: orders.status })
    .from(orders)
    .where(
      and(
        ne(orders.id, order.id),
        inArray(orders.status, ["PENDING_INITIALIZATION", "PAYMENT_REQUIRED"]),
        or(
          eq(orders.trackingId, normalizedTrackingId),
          sql`${orders.id} IN (
            SELECT os.order_id FROM order_screenshots os
            WHERE os.checks->>'trackingId_strict' IS NOT NULL
              AND upper(regexp_replace(os.checks->>'trackingId_strict', '[[:space:]]+', '', 'g')) = ${normalizedTrackingId}
          )`
        )
      )
    );

  if (competingRows.length === 0) return { activated, autoCancelled: [] };

  const updatedCompeting = await tx
    .update(orders)
    .set({
      status: "CANCELLED",
      statusTimeline: appendStatusTimelineSql("CANCELLED", nowIso),
      cancelledBy: "SYSTEM",
      cancelledByRole: "SYSTEM",
      cancelReasonCode: "SYSTEM_DUPLICATE_TRACKING_ACTIVATED",
      cancelReason: `Auto-cancelled: Tracking ID ${normalizedTrackingId} was activated on order ${order.ticketCode || order.id}.`,
      cancelledAt: now,
      claimRequested: false,
      modifiedBy: "SYSTEM",
      timestamp: now,
    })
    .where(
      and(
        inArray(orders.id, competingRows.map((r) => r.id)),
        inArray(orders.status, ["PENDING_INITIALIZATION", "PAYMENT_REQUIRED"])
      )
    )
    .returning({ id: orders.id });

  const updatedIds = new Set(updatedCompeting.map((r) => r.id));
  return {
    activated,
    autoCancelled: competingRows.filter((r) => updatedIds.has(r.id)),
  };
});
```

**Why intersect `competingRows` with `updatedIds`?** If a competing draft was concurrently cancelled by its customer during the transaction, only rows actually updated by *this* `UPDATE ... RETURNING` receive system auto-cancellation notifications post-commit.

---

## 5. Unified Refund Eligibility (`computeRefundInfo`)

Centralize refund math in a single pure function whose predicates match the partial index (`orders_cancelled_unrefunded_idx`) and the optimistic refund `WHERE` clause:

- `hasPaidDeposit = Boolean(activatedAt) && amountReceived !== null && amountReceived > 0 && amountReceived >= price`.
- `REFUNDED` or `isRefunded`: `{ isRefundEligible: false, refundAmount: recordedRefundAmount || amountReceived }`.
- `CANCELLED && hasPaidDeposit && !courierPaid`: `{ isRefundEligible: true, refundAmount: amountReceived }` (full cash deposit, because change is held until pickup).
- `AWAITING_PARCEL && hasPaidDeposit && !courierPaid`: `{ isRefundEligible: false, refundAmount: amountReceived }` (preview amount if cancelled before courier arrives).
- All other states (unpaid drafts, prepaid zero-deposit orders, `courierPaid`, `READY_TO_CLAIM`, `CLAIMED`): `{ isRefundEligible: false, refundAmount: 0 }`.

---

## 6. Verification Checklist

- [ ] Tracking IDs are canonicalized identically in TypeScript (`normalizeTrackingId`) and SQL migrations.
- [ ] `orders_paid_tracking_id_unique` excludes `CLAIMED`, `CANCELLED`, `REFUNDED`, and unpaid draft statuses.
- [ ] Every state-mutating `UPDATE` repeats its status/flag/expiry predicates in `WHERE` and returns `409` on 0 rows.
- [ ] Caught transaction errors inspect `.cause` up to depth 4 for SQLSTATE `23505` + constraint name.
- [ ] Competing-draft auto-cancel checks both `orders.tracking_id` and normalized `order_screenshots.checks->>'trackingId_strict'`.
