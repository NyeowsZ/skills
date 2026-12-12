# Server-Side HTTP Broadcast & Next.js `after()` Scheduling

This reference covers stateless server-to-client publishing via Supabase's HTTP Broadcast API, handling modern `sb_secret_` keys vs legacy `service_role` JWTs, and dispatching non-fatal signals with Next.js `after()`.

---

## 1. Why HTTP Broadcast Instead of WebSockets in Serverless Next.js?

Opening a `@supabase/supabase-js` WebSocket client inside a Next.js App Router Route Handler introduces handshake latency, connection churn, and leaked sockets on serverless platforms (Vercel, AWS Lambda, Cloud Run).

Supabase exposes a stateless REST endpoint:
```text
POST https://<project-ref>.supabase.co/realtime/v1/api/broadcast
```
- Accepts a JSON batch of `messages` across multiple topics in **one HTTP request**.
- Returns HTTP `202 Accepted` (`res.ok === true`) on success.
- Requires zero persistent connections and works identically in Node.js and Edge runtimes.

---

## 2. Solving the `sb_secret_` vs Legacy `service_role` JWT Trap

Supabase introduced opaque secret API keys prefixed with `sb_secret_...` to replace long-lived legacy `service_role` JWTs (`eyJ...`).

### The Failure Mode
If you pass `SUPABASE_SERVICE_ROLE_KEY=sb_secret_...` into **both** `apikey` and `Authorization: Bearer`:
- The Supabase API gateway accepts `apikey: sb_secret_...`.
- The Realtime Broadcast service parses `Authorization: Bearer <token>` as a JWT and rejects an opaque `sb_secret_...` string (commonly `401 Unauthorized` or `403 Forbidden`).

### The Dual-Mode Solution (`getBroadcastBearerToken`)
Inspect the key prefix:
- **Legacy JWT (`eyJ...`)**: Pass it directly in both `apikey` and `Authorization: Bearer`.
- **Modern Secret Key (`sb_secret_...`)**: Keep `apikey: serviceKey`, and dynamically mint a short-lived (60-second) HS256 `service_role` JWT signed with `SUPABASE_JWT_SECRET` for the `Authorization: Bearer` header.

```typescript
import { SignJWT } from "jose";

async function getBroadcastBearerToken(
  supabaseUrl: string,
  serviceKey: string
): Promise<string> {
  // Legacy service_role JWTs can be passed directly; modern sb_secret_ keys require
  // a short-lived service_role JWT signed with SUPABASE_JWT_SECRET for Realtime HTTP Broadcast.
  if (serviceKey.startsWith("eyJ")) {
    return serviceKey;
  }

  const secret = process.env.SUPABASE_JWT_SECRET?.trim();
  if (!secret) {
    return serviceKey;
  }

  let ref: string | undefined;
  try {
    ref = new URL(supabaseUrl).hostname.split(".")[0];
  } catch {
    ref = undefined;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  return new SignJWT({
    role: "service_role",
    iss: "supabase",
    ...(ref ? { ref } : {}),
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt(nowSeconds)
    .setExpirationTime(nowSeconds + 60)
    .sign(new TextEncoder().encode(secret));
}
```

### Header Mapping Summary

| `SUPABASE_SERVICE_ROLE_KEY` Format | `apikey` Header | `Authorization` Header |
|---|---|---|
| Legacy JWT (`eyJ...`) | `serviceKey` | `Bearer ${serviceKey}` |
| Modern Secret (`sb_secret_...`) | `serviceKey` | `Bearer <60s HS256 service_role JWT>` |

---

## 3. Thin (~120B) Refetch Signal Design

Keep broadcast payloads intentionally minimal so they never leak sensitive PII, stay well below Realtime payload quotas, and never drift from your canonical REST API serializers:

```typescript
export type RealtimeOrderEventType =
  | "ORDER_CREATED"
  | "ORDER_ACTIVATED"
  | "ORDER_READY"
  | "CLAIM_INITIATED"
  | "ORDER_CLAIMED"
  | "ORDER_CANCELLED"
  | "ORDER_REFUNDED";

export type RealtimeOrderSignal = {
  readonly event: RealtimeOrderEventType;
  readonly orderId: string;
  readonly ticketCode: string | null;
  readonly status: string;
  readonly updatedAt: string; // ISO-8601 timestamp
};
```

> **Rule of Thumb**: Never include emails, phone numbers, addresses, payment details, or full relational graphs in broadcast payloads. Clients receive the ~120-byte signal, check whether the `orderId` or list view is active, and refetch from your authenticated API.

---

## 4. Non-Fatal HTTP Broadcast Implementation

```typescript
import { after } from "next/server";

const BROADCAST_TIMEOUT_MS = 4000;

/**
 * Publishes a thin (~120 byte) refetch signal to Supabase Realtime Broadcast.
 * Strictly non-fatal: never throws and never fails a committed mutation.
 */
export async function broadcastOrderSignal(
  topics: readonly string[],
  payload: RealtimeOrderSignal
): Promise<boolean> {
  if (!isRealtimeEnabled() || topics.length === 0) {
    return false;
  }

  const supabaseUrl = process.env.SUPABASE_URL!.trim().replace(/\/+$/, "");
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!.trim();

  try {
    const bearerToken = await getBroadcastBearerToken(supabaseUrl, serviceKey);
    const res = await fetch(`${supabaseUrl}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: serviceKey,
        Authorization: `Bearer ${bearerToken}`,
      },
      body: JSON.stringify({
        messages: topics.map((topic) => ({
          topic,
          event: "order_signal",
          payload,
          private: true,
        })),
      }),
      signal: AbortSignal.timeout(BROADCAST_TIMEOUT_MS),
    });

    if (!res.ok) {
      console.warn(
        `[Realtime Broadcast] Non-OK response (${res.status}) for event ${payload.event} on order ${payload.orderId}`
      );
      return false;
    }

    return true;
  } catch (err) {
    console.warn(
      `[Realtime Broadcast] Failed to publish ${payload.event} for order ${payload.orderId}:`,
      err instanceof Error ? err.message : err
    );
    return false;
  }
}
```

### Critical Request Body Invariants
1. **Batch `messages` array**: Pass all target topics (e.g., `["staff:orders", \`customer:\${order.customerId}\`]`) into a single `POST` request so staff and customer channels are notified in one network round-trip.
2. **`private: true` is mandatory**: Omitting `private: true` routes the message to a public topic instead of the RLS-protected private topic, causing private subscribers to receive nothing.
3. **Strip trailing slashes on `SUPABASE_URL`**: `.replace(/\/+$/, "")` prevents double-slash `//realtime/v1/api/broadcast` URL failures from misconfigured env vars.
4. **Bounded timeout**: `AbortSignal.timeout(4000)` prevents hung sockets from exhausting serverless `after()` execution windows.

---

## 5. Next.js `after()` Scheduling with Standalone Fallback

In Next.js 15/16 App Router, calling `void broadcastOrderSignal(...)` directly inside a Route Handler risks premature termination on serverless runtimes once `NextResponse` is returned. Conversely, `await broadcastOrderSignal(...)` adds Supabase network latency directly to your API response time.

`after()` from `next/server` schedules the broadcast after the response finishes while keeping the serverless worker alive until the promise resolves.

### The Test-Runner / Script Pitfall
When an integration test script (e.g., `tsx scripts/test-orders.ts`) imports and invokes a Route Handler directly outside a running Next.js server, calling `after()` throws synchronously:
> `Error: after was called outside a request scope`

Wrapping `after()` in `try/catch` solves both production serverless reliability and standalone script execution:

```typescript
/**
 * Schedules a non-fatal Realtime broadcast after the HTTP response finishes
 * (via Next.js `after()`), with a safe fallback when invoked outside a Next.js
 * request context (e.g., standalone `tsx` test scripts).
 */
export function publishOrderSignal(
  topics: readonly string[],
  payload: RealtimeOrderSignal
): void {
  if (!isRealtimeEnabled() || topics.length === 0) {
    return;
  }

  try {
    after(async () => {
      await broadcastOrderSignal(topics, payload);
    });
  } catch {
    void broadcastOrderSignal(topics, payload);
  }
}
```

---

## 6. Wiring `publishOrderSignal` in Mutation Route Handlers

Always publish **after** the PostgreSQL mutation commits and succeeds (never before conflict checks or inside an uncommitted transaction):

```typescript
// Inside POST /api/v1/customer/orders/[id]/claim/route.ts
const [updatedOrder] = await db
  .update(orders)
  .set({
    claimRequested: true,
    claimInitiatedAt: initiatedAt,
    claimExpiresAt: expiresAt,
    updatedAt: initiatedAt,
  })
  .where(and(eq(orders.id, order.id), eq(orders.status, "READY_TO_CLAIM")))
  .returning({
    id: orders.id,
    ticketCode: orders.ticketCode,
    claimInitiatedAt: orders.claimInitiatedAt,
    claimExpiresAt: orders.claimExpiresAt,
  });

if (!updatedOrder) {
  return NextResponse.json(
    { error: "Order is no longer ready for claim" },
    { status: 409 }
  );
}

// Non-fatal post-commit broadcast to both staff board and owning customer
publishOrderSignal(["staff:orders", `customer:${auth.session.userId}`], {
  event: "CLAIM_INITIATED",
  orderId: updatedOrder.id,
  ticketCode: updatedOrder.ticketCode ?? null,
  status: "READY_TO_CLAIM",
  updatedAt: initiatedAt.toISOString(),
});

return NextResponse.json({
  statusMessage: "Order claim initiated",
  claimInitiatedAt: initiatedAt.toISOString(),
  claimExpiresAt: expiresAt.toISOString(),
});
```

### Channel Fan-Out Guidelines
- **Shared + User-Scoped Mutations** (order created, activated, ready, claimed, cancelled, refunded): publish to `["staff:orders", \`customer:\${order.customerId}\`]`.
- **Internal Staff-Only Mutations** (e.g., internal queue state not visible to customers): publish only to `["staff:orders"]`.
- **Conditional Channels**: If an order may not yet have an attached customer (or if an actor only affects one side), build `const channels = ["staff:orders"]; if (order.customerId) channels.push(\`customer:\${order.customerId}\`);`.
