# 04 — Immutable Cash-Ledger Audits & Non-Fatal Side Effects

This reference defines the immutable audit ledger architecture (`order_audits` and `admin_action_logs`), signed `cashDelta` accounting rules, reconciliation endpoint aggregation, and post-commit push/realtime side-effect isolation.

---

## 1. Immutable Audit Table Design

Use time-ordered **UUIDv7** primary keys (`$defaultFn(() => uuidv7())`) across audit and entity tables for sequential B-tree insert locality and minimal page splits.

```ts
export type OrderAuditAction =
  | "ACTIVATED"
  | "COURIER_PAID"
  | "PHOTO_ATTACHED"
  | "CLAIMED"
  | "CANCELLED"
  | "REFUNDED";

export const orderAudits = pgTable(
  "order_audits",
  {
    id: text("id").primaryKey().$defaultFn(() => uuidv7()),
    orderId: text("order_id")
      .notNull()
      .references(() => orders.id, { onDelete: "cascade" }),
    action: text("action").$type<OrderAuditAction>().notNull(),
    actorId: text("actor_id").notNull(),
    actorRole: text("actor_role").$type<"CUSTOMER" | "STAFF" | "SYSTEM" | "ADMIN">().notNull(),
    fromStatus: text("from_status").$type<OrderStatus>(),
    toStatus: text("to_status").$type<OrderStatus>().notNull(),
    cashDelta: doublePrecision("cash_delta").default(0).notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("order_audits_order_created_idx").on(table.orderId, table.createdAt.desc()),
    index("order_audits_actor_created_idx").on(table.actorId, table.createdAt.desc()),
    index("order_audits_created_at_idx").on(table.createdAt.desc()),
  ]
);

export const adminActionLogs = pgTable(
  "admin_action_logs",
  {
    id: text("id").primaryKey().$defaultFn(() => uuidv7()),
    adminId: text("admin_id").references(() => admins.id, { onDelete: "set null" }),
    action: text("action").$type<AdminActionType>().notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("admin_logs_admin_created_idx").on(table.adminId, table.createdAt.desc()),
    index("admin_logs_created_at_idx").on(table.createdAt.desc()),
  ]
);
```

Notice `onDelete: "set null"` on `admin_action_logs.admin_id`: governance logs remain intact even if an admin record is deleted.

---

## 2. Signed `cashDelta` Accounting Contract

Every order lifecycle transition writes an append-only row to `order_audits`. Cash drawer net balance is the exact sum of `cashDelta`:

| `action` | `fromStatus` -> `toStatus` | `cashDelta` | `metadata` Notes |
| :--- | :--- | :--- | :--- |
| `ACTIVATED` | `PAYMENT_REQUIRED` -> `AWAITING_PARCEL` | **`+order.price`** | Store `{ amountReceived, change, price }`. Net drawer gain is `price` (excess deposit change is owed back to customer). |
| `COURIER_PAID` | `AWAITING_PARCEL` -> `AWAITING_PARCEL` | **`-order.price`** | Cash paid out from counter drawer to delivery courier upon arrival. |
| `PHOTO_ATTACHED` | `AWAITING_PARCEL` -> `READY_TO_CLAIM` | **`0`** | Proof photo attached; no cash movement. |
| `CLAIMED` | `READY_TO_CLAIM` -> `CLAIMED` | **`0`** | Parcel released to customer; no net ledger change. |
| `CANCELLED` | `PENDING_INITIALIZATION` / `PAYMENT_REQUIRED` / `AWAITING_PARCEL` -> `CANCELLED` | **`0`** | Store `{ reasonCode, reason }`. Cash remains in drawer until physical refund is released. |
| `REFUNDED` | `CANCELLED` -> `REFUNDED` | **`-refundAmount`** | Store `{ refundAmount }`. Full cash deposit returned to customer. |

**Invariant**: Never `UPDATE` or `DELETE` rows in `order_audits`. Corrections or reversals must be modeled as new offsetting entries.

---

## 3. Non-Fatal, Executor-Aware Audit Helpers

Audit writers accept an optional `executor` (`db` or Drizzle `tx`) and swallow unexpected failures with structured logging so primary order mutations are resilient:

```ts
export async function recordOrderAudit(
  input: RecordOrderAuditInput,
  executor: typeof db = db
): Promise<void> {
  try {
    await executor.insert(orderAudits).values({
      orderId: input.orderId,
      action: input.action,
      actorId: input.actorId,
      actorRole: input.actorRole,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus,
      cashDelta: input.cashDelta ?? 0,
      metadata: input.metadata ?? null,
    });
  } catch (err) {
    console.error("[recordOrderAudit] Failed to write order audit:", err);
  }
}
```

### PostgreSQL Transaction Caveat (`25P02`)
When passing a transaction handle `tx` into a `try/catch` helper in PostgreSQL, remember that **any** SQL error inside a transaction puts PostgreSQL into an aborted transaction state (`25P02: current transaction is aborted`), causing subsequent queries in `tx` to fail even if JS caught the exception. Choose one of two safe patterns:
1. **Strict Atomic Ledger (Recommended for cash events)**: Let audit inserts inside `tx` propagate (or wrap in a nested `tx.transaction(...)` PostgreSQL `SAVEPOINT`) so a failed audit either cleanly rolls back only the savepoint or aborts the mutation consistently.
2. **Post-Commit Non-Fatal Audit**: Call `recordOrderAudit(input)` with the root `db` handle immediately after the optimistic `UPDATE ... RETURNING` succeeds.

---

## 4. Cash-Drawer Reconciliation Endpoint Pattern

Reconciliation endpoints (`GET /api/v1/admin/reconciliation`) derive drawer totals and per-staff accountability directly from `order_audits` using date range (`from`, `to`) and optional `staffId` filters:

```ts
const [allFilteredAudits, pagedRows, countRows, staffRows] = await Promise.all([
  db
    .select({
      action: orderAudits.action,
      actorId: orderAudits.actorId,
      actorRole: orderAudits.actorRole,
      cashDelta: orderAudits.cashDelta,
    })
    .from(orderAudits)
    .where(whereClause),
  db
    .select({
      id: orderAudits.id,
      orderId: orderAudits.orderId,
      ticketCode: orders.ticketCode,
      trackingId: orders.trackingId,
      action: orderAudits.action,
      actorId: orderAudits.actorId,
      actorRole: orderAudits.actorRole,
      fromStatus: orderAudits.fromStatus,
      toStatus: orderAudits.toStatus,
      cashDelta: orderAudits.cashDelta,
      createdAt: orderAudits.createdAt,
    })
    .from(orderAudits)
    .leftJoin(orders, eq(orderAudits.orderId, orders.id))
    .where(whereClause)
    .orderBy(desc(orderAudits.createdAt))
    .limit(limit)
    .offset(offset),
  db.select({ count: sql<number>`count(*)::int` }).from(orderAudits).where(whereClause),
  db.select({ id: staff.id, username: staff.username, firstName: staff.firstName, lastName: staff.lastName }).from(staff),
]);
```

### Aggregation Formulas
- `totalCollected`: sum of `Math.max(0, delta)` where `action === "ACTIVATED"`.
- `totalCourierPaid`: sum of `Math.abs(delta)` where `action === "COURIER_PAID"`.
- `totalRefunded`: sum of `Math.abs(delta)` where `action === "REFUNDED"`.
- `netDrawer`: `totalCollected - totalCourierPaid - totalRefunded`.
- **Per-Staff Breakdown**: Bucket rows where `actorRole === "STAFF"` by `actorId`, tracking `collected`, `courierPaid`, `refunded`, `net` (`+= delta`), and `events`, sorted descending by `net`.
- **Scale-Up Note**: Once filtered audit windows exceed tens of thousands of rows, push the summary and per-staff rollups into SQL (`SUM(CASE WHEN action = 'ACTIVATED' THEN GREATEST(cash_delta, 0) ELSE 0 END)` + `GROUP BY actor_id`) while preserving the exact response DTO.

---

## 5. Post-Commit Non-Fatal Side Effects (Push & Realtime)

External notifications (FCM push, SSE/WebSocket pub-sub signals, transactional emails) must follow three strict rules:

1. **Always Post-Commit**: Never await push/network calls inside `db.transaction(...)`. Holding a PostgreSQL transaction open during external HTTP I/O exhausts the connection pool and sends false notifications if the transaction later rolls back.
2. **Never Fail the HTTP Response**: Detach or catch errors on best-effort push notifications (`sendFcmNotification({ ... }).catch(() => {})`) after the DB state is already committed.
3. **Role-Scoped Realtime Channels**:
   - Draft-only mutations (`PENDING_INITIALIZATION`): publish only to `customer:<customerId>` (staff counters do not display unsubmitted drafts).
   - Counter-visible mutations (`PAYMENT_REQUIRED` and onward): publish to `["staff:orders", "customer:<customerId>"]`.
   - Staff-internal mutations (e.g., `COURIER_PAID` before proof photo is attached): publish to `["staff:orders"]` only.

---

## 6. Verification Checklist

- [ ] Every cash-impacting mutation writes an `order_audits` row with the exact signed `cashDelta`.
- [ ] `order_audits` and `admin_action_logs` are strictly append-only (no `UPDATE`/`DELETE` endpoints).
- [ ] Reconciliation computes `netDrawer = totalCollected - totalCourierPaid - totalRefunded` and breaks down `STAFF` actors accurately.
- [ ] Push notifications and realtime signals run strictly *after* DB commits and cannot reject the API response.
- [ ] Realtime channels do not leak draft-only (`PENDING_INITIALIZATION`) events onto `staff:orders`.
