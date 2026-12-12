---
name: parcelhub-backend-patterns
description: >-
  Authoritative Next.js App Router, Drizzle ORM, and PostgreSQL backend architecture
  patterns and invariants for multi-role commerce and parcel fulfillment systems.
  Activate when designing, implementing, or auditing 3-role JWT authentication and
  session revocation (Customer, POS Staff, Dual-Transport Admin), optimistic status
  transitions, partial unique indexes with competing-draft auto-cancellation,
  window-function per-status SQL bucketing before joins, heavy-blob column exclusion,
  atomic JSONB timeline appends, or immutable cash-ledger reconciliation.
compatibility: Next.js App Router (Node.js 18+), Drizzle ORM, PostgreSQL 15+, jose
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# ParcelHub Backend Patterns (`parcelhub-backend-patterns`)

Production-tested architectural invariants, Drizzle ORM queries, and PostgreSQL DDL patterns for multi-role fulfillment, counter POS, and cash-handling backends built on Next.js App Router and PostgreSQL.

Every pattern in this skill addresses real production failure modes: accidental mobile logouts on transient DB errors, race conditions on concurrent order mutations, duplicate active tracking IDs, multi-megabyte base64 blob bloat on list endpoints, subquery column-name collisions during window bucketing, and drift between cash-drawer balances and order mutations.

---

## When to Use This Skill

- Building or refactoring a multi-role Next.js App Router + Drizzle ORM + PostgreSQL API (`CUSTOMER`, `STAFF`, `ADMIN`).
- Implementing JWT authentication with instant DB-backed session revocation (`tokenVersion`), soft-delete checks, and dual Bearer + HttpOnly cookie admin transport.
- Designing concurrency-safe order state machines using optimistic `UPDATE ... WHERE ... RETURNING` guards and PostgreSQL partial unique indexes (`23505`).
- Writing high-throughput staff/admin listing endpoints that require per-status top-N bucketing (`row_number() over (partition by status)`), aliased self-joins, and zero blob over-fetching.
- Adding immutable cash-drawer audit ledgers (`order_audits`), admin action logs, reconciliation endpoints, and post-commit non-fatal notifications.

---

## Core Architectural Invariants & Gotchas

1. **Three Isolated Role Planes**: Never share token verifiers or lifecycle assumptions across `CUSTOMER` (15m AUTH / 30d REFRESH + 5m `PRE_AUTH` + `emailVerified` + `deletedAt`), `STAFF` (non-expiring POS token gated by DB `isActive` + `tokenVersion`), and `ADMIN` (2h AUTH / 7d REFRESH via `Bearer` header OR HttpOnly cookie). Always preserve `500` DB errors instead of coercing them into `401 Unauthorized`.
2. **Selective Blacklist Enforcement**: Do not block blacklisted customers in global auth middleware—they must remain able to view, claim, or refund existing paid orders. Enforce blacklist checks selectively on new-order creation and registration (with keyed HMAC-SHA256 identifier hashes).
3. **Optimistic State Transitions (`WHERE ... RETURNING`)**: Validate the pre-read row for descriptive `400`/`403`/`409` messages, then repeat every state/window invariant in the SQL `UPDATE ... WHERE` clause with `.returning({ id })`. Treat 0 returned rows as `409 Conflict`.
4. **Partial Unique Indexes + Competing-Draft Cleanup**: Scope tracking-ID uniqueness strictly to active paid statuses (`AWAITING_PARCEL`, `READY_TO_CLAIM`) so `CLAIMED`/`CANCELLED` IDs are reusable. Inspect `err.cause` up to depth 4 for SQLSTATE `23505`, and transactionally auto-cancel competing drafts matching either `orders.tracking_id` or normalized `order_screenshots.checks->>'trackingId_strict'`.
5. **Rank Before Joining & Exclude Heavy Blobs**: In per-status bucketed list queries, run `row_number()` and `count(*) over()` in a derived table over `orders` *before* `LEFT JOIN`ing aliased `staff` tables. Exclude base64 image columns (`ORDER_NON_IMAGE_COLUMNS`) on every non-photo query and append `status_timeline` atomically via PostgreSQL `coalesce(..., '[]'::jsonb) || ...::jsonb`.
6. **Signed Cash-Ledger Audits & Post-Commit Side Effects**: Record signed `cashDelta` events (`+price` on activation, `-price` on courier payout, `-refundAmount` on refund, `0` on non-cash transitions) via non-fatal audit helpers. Emit push notifications (FCM) and realtime pub/sub signals strictly *after* DB commits.

---

## Progressive Disclosure Reference Architecture

Load the relevant reference module before writing schema migrations, auth guards, or route handlers:

- [01-multi-role-auth-and-revocation.md](./references/01-multi-role-auth-and-revocation.md): 3-role JWT lifecycle matrix, `tokenVersion` revocation, dual Bearer/cookie admin transport, selective blacklisting, and standardized `parseJsonBody` / `jsonError` contracts.
- [02-order-concurrency-and-partial-unique-indexes.md](./references/02-order-concurrency-and-partial-unique-indexes.md): Tracking ID canonicalization, partial unique index DDL, optimistic `WHERE ... RETURNING` predicates, depth-4 `23505` inspection, transactional competing-draft auto-cancel, and unified `computeRefundInfo`.
- [03-drizzle-sql-bucketing-blobs-and-jsonb.md](./references/03-drizzle-sql-bucketing-blobs-and-jsonb.md): `forEach=true` window-function derived-table bucketing before aliased joins, `ORDER_NON_IMAGE_COLUMNS` + lazy photo fetching, atomic JSONB timeline appends, and `ILIKE` wildcard escaping.
- [04-cash-ledger-audits-and-non-fatal-side-effects.md](./references/04-cash-ledger-audits-and-non-fatal-side-effects.md): Immutable `order_audits` and `admin_action_logs` schemas, signed `cashDelta` rules, reconciliation endpoint aggregation, and post-commit FCM/realtime emission.

---

## Bundled Validation Script

Validate skill frontmatter, relative links, line budgets, and public-repo secret hygiene:

```bash
node scripts/validate-skill.js .
```

---

## Route Implementation Workflow (5 Phases)

```mermaid
flowchart TD
    P1["Phase 1: Role Auth & Request Parsing"] --> P2["Phase 2: Blob-Safe Read & Domain Validation"]
    P2 --> P3["Phase 3: Optimistic Write / Transaction"]
    P3 --> P4["Phase 4: Signed Audit Ledger Entry"]
    P4 --> P5["Phase 5: Post-Commit Side Effects & Response"]
```

### Phase 1: Role Auth & Request Parsing
1. Authenticate with the role-specific guard (`authenticateCustomerRequest`, `authenticateStaffRequest`, or `authenticateAdminRequest`) and return its status-preserving error helper on failure.
2. Parse required JSON bodies with `parseJsonBody<T>` or optional bodies with `parseOptionalJsonBody<T>`. Normalize path identifiers (`id.trim()`) and clamp pagination via `parsePagination`.

### Phase 2: Blob-Safe Read & Domain Validation
1. Fetch target rows using `ORDER_NON_IMAGE_COLUMNS` (`{ proofImageUrl: false }`) and dual lookup (`matchOrderByIdOrTicket`).
2. Check business invariants (allowed status, payment sufficiency, claim/refund pass expiry, `hasActivePaidTrackingId`) and return descriptive `400`/`403`/`404`/`409` responses via `jsonError`.

### Phase 3: Optimistic Write / Transaction
1. Execute `UPDATE ... SET ... WHERE id = $1 AND <all state/window guards> RETURNING ...`, updating `statusTimeline` via `appendStatusTimelineSql`.
2. When coordinating multi-row mutations (such as activating an order and auto-cancelling competing drafts), wrap writes in `db.transaction(async (tx) => ...)` and catch `isUniqueViolation(err, "<index_name>")` as `409 Conflict`.
3. If `RETURNING` is empty, return `409 Conflict` indicating concurrent state modification.

### Phase 4: Signed Audit Ledger Entry
1. Call `recordOrderAudit` (with exact signed `cashDelta`) or `recordAdminAction`.
2. Keep audit writers non-fatal (`try/catch` + structured error log); inside an open PostgreSQL transaction, be mindful of aborted-transaction semantics (see Reference 04).

### Phase 5: Post-Commit Side Effects & Response
1. Only *after* the DB write/transaction commits, fire non-blocking push notifications (`.catch(() => {})`) and realtime channel signals scoped to the affected roles (`staff:orders`, `customer:<id>`).
2. Return typed DTOs via `jsonSuccess(payload)` with ISO-8601 timestamps and explicit server-computed windows (`computeClaimWindow`, `computeRefundInfo`).
