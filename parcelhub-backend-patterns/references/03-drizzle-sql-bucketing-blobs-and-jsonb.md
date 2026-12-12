# 03 — High-Performance Drizzle SQL: Window Bucketing, Blob Exclusion & Atomic JSONB

This reference covers three high-impact PostgreSQL + Drizzle ORM query patterns that eliminate N+1 queries, subquery column-name collisions, multi-megabyte payload bloat, and JSONB lost updates.

---

## 1. Per-Status Window Bucketing (`forEach=true`) BEFORE Joins

### The Problem
A staff/admin dashboard displaying tabbed order queues (`PAYMENT_REQUIRED`, `AWAITING_PARCEL`, `READY_TO_CLAIM`, `CLAIMED`, `CANCELLED`, `REFUNDED`) often wants up to `limit` items *per status* in a single HTTP call (`?forEach=true&limit=20&offset=0`), along with two resolved staff names (`courierPaidBy` and `refundedBy`).

**Common Anti-Patterns:**
1. Issuing 6 separate queries (one per status) + 1 `GROUP BY` count query.
2. Putting `LEFT JOIN staff` *inside* the ranked derived table: PostgreSQL fails with `column reference "first_name" is ambiguous` or duplicate derived column names, and executes joins over every historical row before slicing.

### Authoritative Pattern: Rank First, Join Only the Sliced Buckets

```ts
import { and, count, desc, eq, gt, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

const refundedByStaff = alias(staff, "refunded_by_staff");

const orderBaseSelect = {
  id: orders.id,
  ticketCode: orders.ticketCode,
  trackingId: orders.trackingId,
  status: orders.status,
  price: orders.price,
  amountReceived: orders.amountReceived,
  courierPaidBy: orders.courierPaidBy,
  refundedBy: orders.refundedBy,
  statusTimeline: orders.statusTimeline,
  timestamp: orders.timestamp,
  // Intentionally omits heavy `proofImageUrl`
  totalCount: sql<number>`count(*) over()`.as("total_count"),
};

const staffJoinSelect = {
  courierPaidByFirstName: sql<string | null>`${staff.firstName}`.as("courier_paid_by_first_name"),
  courierPaidByLastName: sql<string | null>`${staff.lastName}`.as("courier_paid_by_last_name"),
  refundedByFirstName: sql<string | null>`${refundedByStaff.firstName}`.as("refunded_by_first_name"),
  refundedByLastName: sql<string | null>`${refundedByStaff.lastName}`.as("refunded_by_last_name"),
};

// 1. Inner derived table: rank purely on `orders` (zero joins, zero column collisions)
const ranked = db
  .select({
    ...orderBaseSelect,
    rn: sql<number>`row_number() over (partition by ${orders.status} order by ${orders.timestamp} desc, ${orders.id} desc)`.as("rn"),
    bucketCount: sql<number>`count(*) over (partition by ${orders.status})`.as("bucket_count"),
  })
  .from(orders)
  .where(whereClause)
  .as("ranked_orders");

// 2. Outer query: filter to the slice window, THEN join aliased staff tables
const bucketedOrders = await db
  .select({
    id: ranked.id,
    ticketCode: ranked.ticketCode,
    trackingId: ranked.trackingId,
    status: ranked.status,
    price: ranked.price,
    amountReceived: ranked.amountReceived,
    courierPaidBy: ranked.courierPaidBy,
    refundedBy: ranked.refundedBy,
    statusTimeline: ranked.statusTimeline,
    timestamp: ranked.timestamp,
    totalCount: ranked.totalCount,
    bucketCount: ranked.bucketCount,
    ...staffJoinSelect,
  })
  .from(ranked)
  .leftJoin(staff, eq(ranked.courierPaidBy, staff.id))
  .leftJoin(refundedByStaff, eq(ranked.refundedBy, refundedByStaff.id))
  .where(and(gt(ranked.rn, offset), lte(ranked.rn, offset + limit)))
  .orderBy(desc(ranked.timestamp), desc(ranked.id));
```

### Critical Pagination & Count Edge Cases
1. **Deterministic Tie-Breaking**: Always include `, ${orders.id} desc` in both the window `ORDER BY` and outer `orderBy` so rows sharing a timestamp never jump across pages.
2. **Zero-Extra-Query `statusCounts` at `offset === 0`**: When `offset === 0`, every non-empty status emits at least one row carrying its exact `bucketCount`, so populate `statusCounts` directly in memory. When `offset > 0`, smaller buckets may emit 0 rows, so fall back to `SELECT status, count(*) FROM orders WHERE ... GROUP BY status`.
3. **`hasMore` in Bucket Mode**: `bucketedOrders.some((o) => Number(o.bucketCount) > offset + limit)` (NOT `offset + length < totalCount`, which breaks when buckets have unequal sizes).
4. **Empty Page `totalCount` Fallback**: PostgreSQL window functions (`count(*) over()`) yield 0 rows when `offset >= totalCount`. If `dbOrders.length === 0 && offset > 0`, compute `totalCount` from `statusCounts` sum or a lightweight `count()` query.

---

## 2. Heavy-Blob Column Exclusion & Lazy Photo Fetching

Storing base64 proof photos (`orders.proof_image_url`) and customer screenshots (`order_screenshots.image_url` in a 1:1 table) directly in PostgreSQL works cleanly at moderate scale **only if** non-photo endpoints never read those columns.

### Enforce a Shared Projection Constant
```ts
export const ORDER_NON_IMAGE_COLUMNS = {
  proofImageUrl: false,
} as const;
```

- Every relational query (`db.query.orders.findFirst` / `findMany`) on list, detail, and mutation routes **must** pass `columns: ORDER_NON_IMAGE_COLUMNS`.
- Every `db.select({...})` query explicitly enumerates columns without `orders.proofImageUrl`.

### Demand-Driven Photo Fetcher (`?type=screenshot|proof|all`)
Serve images from a dedicated `/orders/[id]/photo` endpoint that avoids unnecessary joins and column reads:

```ts
export async function fetchOrderPhotos(
  whereClause: SQL | undefined,
  photoType: "screenshot" | "proof" | "all"
) {
  if (photoType === "proof") {
    const order = await db.query.orders.findFirst({
      where: whereClause,
      columns: { id: true, proofImageUrl: true },
    });
    return order ? { orderId: order.id, imageUrl: null, proofImageUrl: order.proofImageUrl ?? null } : null;
  }

  if (photoType === "screenshot") {
    const [order] = await db
      .select({ id: orders.id, imageUrl: orderScreenshots.imageUrl })
      .from(orders)
      .leftJoin(orderScreenshots, eq(orderScreenshots.orderId, orders.id))
      .where(whereClause)
      .limit(1);
    return order ? { orderId: order.id, imageUrl: order.imageUrl ?? null, proofImageUrl: null } : null;
  }

  const [order] = await db
    .select({ id: orders.id, imageUrl: orderScreenshots.imageUrl, proofImageUrl: orders.proofImageUrl })
    .from(orders)
    .leftJoin(orderScreenshots, eq(orderScreenshots.orderId, orders.id))
    .where(whereClause)
    .limit(1);
  return order ? { orderId: order.id, imageUrl: order.imageUrl ?? null, proofImageUrl: order.proofImageUrl ?? null } : null;
}
```

---

## 3. Atomic PostgreSQL JSONB Timeline Append

**Anti-Pattern**: Reading `order.statusTimeline` in Node.js, appending `{ status, timestamp }` in memory, and writing the whole array back. Concurrent transitions lose entries, and legacy `NULL` values crash `.concat()`.

**Authoritative Pattern**: Use PostgreSQL's atomic JSONB concatenation operator (`||`) guarded by `coalesce`:

```ts
export function appendStatusTimelineSql(status: OrderStatus, timestampIso: string) {
  const entry: StatusTimelineEntry = { status, timestamp: timestampIso };
  return sql<StatusTimelineEntry[]>`coalesce(${orders.statusTimeline}, '[]'::jsonb) || ${JSON.stringify([entry])}::jsonb`;
}
```

Usage inside any `.update(orders).set({ ... })`:
```ts
statusTimeline: appendStatusTimelineSql("READY_TO_CLAIM", now.toISOString()),
```

---

## 4. Safe `ILIKE` Escaping, Dual Identifiers & Clamped Pagination

1. **Escape SQL Wildcards in User Search**:
   ```ts
   const escapedSearch = searchFilter.replace(/[\\%_]/g, "\\$&");
   conditions.push(
     or(
       ilike(orders.trackingId, `%${escapedSearch}%`),
       ilike(orders.ticketCode, `%${escapedSearch}%`)
     )!
   );
   ```
   Without escaping `%` and `_`, searching `_` or `%` degenerates into a full table scan matching every row.
2. **Dual UUIDv7 / Human Ticket Code Lookup**:
   ```ts
   export function matchOrderByIdOrTicket(identifier: string): SQL {
     return or(eq(orders.id, identifier), eq(orders.ticketCode, identifier.toUpperCase()))!;
   }
   ```
   Pair with `index("orders_ticket_code_idx").on(table.ticketCode)` so both UUIDv7 PKs and human-readable ticket codes (e.g. `492-817`) remain indexed.
3. **Clamped Pagination Helper**:
   Always sanitize `limit` (`defaultLimit`, clamped to `maxLimit`) and `offset` (`>= 0`, `NaN`-safe) in a shared `parsePagination` helper before passing values to SQL.

---

## 5. Verification Checklist

- [ ] Window functions (`row_number()`, `count(*) over()`) execute inside a derived table over `orders` *before* any `LEFT JOIN` to `staff`.
- [ ] Multiple joins to the same table use `alias(staff, "...")` with explicitly aliased `sql<...>.as("...")` projections.
- [ ] Every non-photo order query uses `ORDER_NON_IMAGE_COLUMNS` or omits `proofImageUrl`.
- [ ] All `statusTimeline` updates use `appendStatusTimelineSql` instead of read-modify-write JS arrays.
- [ ] User-supplied `ILIKE` search strings escape `\`, `%`, and `_`.
