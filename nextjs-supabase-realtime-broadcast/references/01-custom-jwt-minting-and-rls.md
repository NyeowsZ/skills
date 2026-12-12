# Custom JWT Minting & Private Channel RLS Policies

This reference details how to bridge an existing **custom JWT authentication system** to **Supabase Realtime Private Channels** without migrating to Supabase Auth.

---

## 1. Security & Claim Architecture

Supabase Realtime validates incoming client JWTs against your project's `SUPABASE_JWT_SECRET` (HS256) and injects the decoded claims into PostgreSQL's session context before evaluating `realtime.messages` RLS policies.

### Required JWT Claims

| Claim | Value | Purpose |
|---|---|---|
| `sub` | `userId` (UUID recommended) | Identifies the user; read by `auth.uid()` (UUID) or `auth.jwt() ->> 'sub'` (any string). |
| `role` | `"authenticated"` | Maps the connection to Supabase's `authenticated` PostgreSQL role so `TO authenticated` RLS policies match. **Never put app roles like `"STAFF"` here**—Postgres will reject unknown DB roles. |
| `aud` | `"authenticated"` | Standard Supabase Realtime audience claim. |
| `user_role` | `"CUSTOMER"` \| `"STAFF"` (custom) | Application-level RBAC claim evaluated via `(SELECT auth.jwt() ->> 'user_role')` in RLS. |
| `iat` / `exp` | Unix epoch seconds | Short-lived validity window aligned with app session TTLs. |

### Role-Specific TTL Strategy
Align Realtime token lifetimes with your application's access token policy:
- **End Users / Customers**: Short TTL (e.g., `15 * 60` seconds = 15 minutes) to limit exposure if a device token is leaked; clients refresh proactively before `expiresAt`.
- **Internal Staff / Dashboards**: Longer TTL (e.g., `6 * 60 * 60` seconds = 6 hours) for always-open kiosk or operations screens, still bounded by shift length.

---

## 2. Token Minting Module (`lib/realtime.ts`)

```typescript
import { SignJWT } from "jose";

export type RealtimeRole = "CUSTOMER" | "STAFF";

const CUSTOMER_REALTIME_TTL_SECONDS = 15 * 60; // 15 minutes
const STAFF_REALTIME_TTL_SECONDS = 6 * 60 * 60; // 6 hours

export function isRealtimeEnabled(): boolean {
  return (
    process.env.REALTIME_ENABLED === "true" &&
    Boolean(process.env.SUPABASE_URL?.trim()) &&
    Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) &&
    Boolean(process.env.SUPABASE_JWT_SECRET?.trim())
  );
}

export function getRealtimeChannelForUser(
  userId: string,
  role: RealtimeRole
): string {
  return role === "STAFF" ? "staff:orders" : `customer:${userId}`;
}

export async function signRealtimeToken(
  userId: string,
  role: RealtimeRole
): Promise<{ token: string; channel: string; expiresAt: string }> {
  const secret = process.env.SUPABASE_JWT_SECRET?.trim();
  if (!secret) {
    throw new Error("SUPABASE_JWT_SECRET is not configured");
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const ttlSeconds =
    role === "STAFF" ? STAFF_REALTIME_TTL_SECONDS : CUSTOMER_REALTIME_TTL_SECONDS;
  const expSeconds = nowSeconds + ttlSeconds;

  const token = await new SignJWT({
    sub: userId,
    role: "authenticated",
    user_role: role,
    aud: "authenticated",
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt(nowSeconds)
    .setExpirationTime(expSeconds)
    .sign(new TextEncoder().encode(secret));

  return {
    token,
    channel: getRealtimeChannelForUser(userId, role),
    expiresAt: new Date(expSeconds * 1000).toISOString(),
  };
}
```

---

## 3. Authenticated Token Exchange Endpoint (`POST /api/v1/realtime/token`)

Clients never possess `SUPABASE_JWT_SECRET`. Instead, they send their regular application Bearer JWT to a dedicated `POST` endpoint that verifies session validity against PostgreSQL and mints a channel-scoped Realtime token.

### Critical Guard Ordering
1. **Authenticate & check live DB revocation first (`401`)**: Verify the custom JWT signature **and** check that the user row still exists, is not soft-deleted (`deletedAt IS NULL`), and matches `tokenVersion`. A deleted or revoked account must never mint a fresh Realtime JWT.
2. **Enforce role allowlist (`403`)**: Explicitly check allowed roles (e.g., `CUSTOMER` and `STAFF`), rejecting roles that do not have an RLS policy (such as `ADMIN` if admin uses polling).
3. **Check feature/env gate (`503`)**: Call `isRealtimeEnabled()` and return `503 Service Unavailable` when Realtime is disabled or misconfigured—allowing clients to gracefully degrade to polling.
4. **Mint & return `{ token, channel, expiresAt }` (`200`)**: Returning the canonical `channel` from the server ensures client topic strings stay synchronized with RLS rules.

```typescript
import { NextRequest, NextResponse } from "next/server";
import { authenticateUser } from "@/lib/auth";
import {
  isRealtimeEnabled,
  signRealtimeToken,
  type RealtimeRole,
} from "@/lib/realtime";

export async function POST(request: NextRequest) {
  try {
    // 1. Verify custom app JWT + DB row existence / tokenVersion / soft-delete
    const auth = await authenticateUser(request);
    if (!auth.session) {
      return NextResponse.json(
        { error: auth.error || "Unauthorized" },
        { status: auth.status }
      );
    }

    // 2. Role allowlist
    const { userId, role } = auth.session;
    if (role !== "CUSTOMER" && role !== "STAFF") {
      return NextResponse.json(
        { error: "Forbidden: Realtime channel access is not available for this role" },
        { status: 403 }
      );
    }

    // 3. Four-variable feature/env guard
    if (!isRealtimeEnabled()) {
      return NextResponse.json(
        { error: "Realtime service is not configured" },
        { status: 503 }
      );
    }

    // 4. Mint short-lived Supabase Realtime JWT
    const { token, channel, expiresAt } = await signRealtimeToken(
      userId,
      role as RealtimeRole
    );

    return NextResponse.json({
      statusMessage: "Realtime token issued",
      token,
      channel,
      expiresAt,
    });
  } catch (err: unknown) {
    console.error("[Realtime Token Error]:", err);
    return NextResponse.json(
      { error: "Internal server error issuing realtime token" },
      { status: 500 }
    );
  }
}
```

### Live DB Revocation Check Example
Ensure `authenticateUser` checks the database rather than trusting a stateless JWT alone:

```typescript
// Inside authenticateUser() after verifying the custom app JWT:
if (payload.role === "CUSTOMER") {
  const existing = await db.query.customers.findFirst({
    where: eq(customers.id, payload.userId),
    columns: { id: true, tokenVersion: true, deletedAt: true },
  });
  if (!existing || existing.deletedAt || (payload.tv ?? 0) !== existing.tokenVersion) {
    return { session: null, error: "Unauthorized: Account revoked", status: 401 };
  }
} else if (payload.role === "STAFF") {
  const existing = await db.query.staff.findFirst({
    where: eq(staff.id, payload.userId),
    columns: { id: true },
  });
  if (!existing) {
    return { session: null, error: "Unauthorized: Staff account no longer exists", status: 401 };
  }
}
```

---

## 4. `realtime.messages` RLS Policy SQL

Store this file outside your Drizzle migrations directory (for example, `db/supabase/realtime_messages_rls.sql`) so local and CI test suites running against `@electric-sql/pglite` or plain PostgreSQL do not fail on the missing `realtime` schema.

```sql
-- Versioned Supabase Realtime Private Channel RLS Policy
-- Apply manually in Supabase Dashboard SQL Editor (or Supabase CLI migrations)
-- for staging and production environments.
--
-- IMPORTANT: Keep this file out of db/migrations/*.sql if local dev or CI tests
-- run Drizzle migrations against @electric-sql/pglite, where the Supabase
-- `realtime` schema does not exist.

ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "staff_can_listen_orders" ON realtime.messages;
CREATE POLICY "staff_can_listen_orders"
  ON realtime.messages
  FOR SELECT
  TO authenticated
  USING (
    (SELECT auth.jwt() ->> 'user_role') = 'STAFF'
    AND (SELECT realtime.topic()) = 'staff:orders'
  );

DROP POLICY IF EXISTS "customer_can_listen_own_orders" ON realtime.messages;
CREATE POLICY "customer_can_listen_own_orders"
  ON realtime.messages
  FOR SELECT
  TO authenticated
  USING (
    (SELECT auth.jwt() ->> 'user_role') = 'CUSTOMER'
    AND (SELECT realtime.topic()) = ('customer:' || (SELECT auth.uid()::text))
  );
```

### Key SQL Details
1. **Listen-Only (`FOR SELECT`)**: Clients only need `FOR SELECT` to receive server-broadcast signals. Do **not** grant `FOR INSERT` unless clients are intentionally allowed to broadcast to each other—leaving `INSERT` denied prevents spoofed signals from compromised clients.
2. **Scalar Subquery Wrapping (`(SELECT ...)`)**: Wrapping `auth.jwt()`, `auth.uid()`, and `realtime.topic()` in `(SELECT ...)` allows PostgreSQL's planner to evaluate them once via an `initPlan` instead of re-invoking them per row.
3. **Non-UUID `sub` Adaptation**: `auth.uid()` casts `auth.jwt() ->> 'sub'` to PostgreSQL `uuid`. If your user IDs are **not** UUIDs (e.g., CUID2, nanoid, ULID, integer IDs), replace `(SELECT auth.uid()::text)` with:
   ```sql
   AND (SELECT realtime.topic()) = ('customer:' || (SELECT auth.jwt() ->> 'sub'))
   ```
4. **Zero-Trust Default Deny**: With RLS enabled on `realtime.messages` and only `SELECT` policies defined for explicit topic patterns, any unrecognized role or mismatched `customer:<otherId>` topic is rejected at channel join time.

---

## 5. Client-Side Subscription & Token Refresh Contract

While this skill focuses on the Next.js backend, the client must follow three rules to match the private-channel contract:

1. Fetch `{ token, channel, expiresAt }` from `POST /api/v1/realtime/token` using the app's Bearer token. If the server returns `503`, fall back gracefully to periodic polling.
2. Authenticate the Supabase Realtime socket **before** subscribing:
   ```typescript
   await supabase.realtime.setAuth(token);

   const subscription = supabase
     .channel(channel, { config: { private: true } })
     .on("broadcast", { event: "order_signal" }, ({ payload }) => {
       // Treat as a thin invalidation hint -> trigger React Query / SWR / store refetch
       void refetchOrderData(payload.orderId);
     })
     .subscribe();
   ```
3. Schedule a refresh timer slightly before `expiresAt` (e.g., 60 seconds early) to call `POST /api/v1/realtime/token` again and invoke `supabase.realtime.setAuth(newToken)` so active WebSocket connections stay authorized without dropping.
