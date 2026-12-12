# Verification, Offline Tests & Live Simulation Patterns

This reference provides a two-tier verification strategy:
1. **Deterministic Offline Verification (`test-realtime.ts`)**: Runs in CI and local dev with zero Supabase network access, validating auth, the 503 environment matrix, HS256 JWT claims, DB account revocation, and non-fatal broadcast failure handling.
2. **Opt-In Live Simulation (`test-realtime-live.ts`)**: Runs against a real Supabase project to verify end-to-end token exchange and HTTP `202` acceptance from `/realtime/v1/api/broadcast`.

---

## 1. Deterministic Offline Test Harness

Invoke the Next.js Route Handler directly with `new NextRequest(...)` and verify minted tokens using `jose`'s `jwtVerify`. Always save and restore `process.env` and clean up temporary database rows inside `finally`.

### Required Test Matrix

| # | Test Case | Expected Result |
|---|---|---|
| 1 | Missing `Authorization` header on `POST /api/v1/realtime/token` | `401 Unauthorized` |
| 2a | `REALTIME_ENABLED=false` (all other env vars set) | `503 Service Unavailable` |
| 2b | `SUPABASE_URL` missing | `503 Service Unavailable` |
| 2c | `SUPABASE_SERVICE_ROLE_KEY` missing | `503 Service Unavailable` |
| 2d | `SUPABASE_JWT_SECRET` missing | `503 Service Unavailable` |
| 3 | Valid customer app JWT | `200`, `channel === "customer:<id>"`, `jwtVerify` confirms `sub`, `role: "authenticated"`, `user_role: "CUSTOMER"`, `aud: "authenticated"`, numeric `exp` |
| 4 | Valid staff app JWT | `200`, `channel === "staff:orders"`, `jwtVerify` confirms `sub`, `role: "authenticated"`, `user_role: "STAFF"`, numeric `exp` |
| 5 | Valid JWT for a deleted/revoked DB account | `401 Unauthorized` (proves live DB check runs before minting) |
| 6a | `broadcastOrderSignal` when `REALTIME_ENABLED=false` | Resolves `false` without throwing or issuing network calls |
| 6b | `broadcastOrderSignal` targeting an unreachable host (`http://127.0.0.1:1`) | Resolves `false` without throwing (proves strictly non-fatal handling) |

### Reference Implementation (`scripts/test-realtime.ts`)

```typescript
try {
  process.loadEnvFile?.();
} catch {
  // Optional in CI where env vars are injected directly
}
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { customers, staff } from "@/db/schema";
import { signCustomerToken, signStaffToken } from "@/lib/jwt";
import { broadcastOrderSignal } from "@/lib/realtime";
import { POST as issueRealtimeToken } from "@/app/api/v1/realtime/token/route";

const TEST_REALTIME_SECRET =
  process.env.SUPABASE_JWT_SECRET?.trim() ||
  "test-supabase-jwt-secret-min-32-chars-long";

async function runTests() {
  const origEnv = {
    SUPABASE_JWT_SECRET: process.env.SUPABASE_JWT_SECRET,
    REALTIME_ENABLED: process.env.REALTIME_ENABLED,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  };

  const uniqueSuffix = Date.now();
  let testCustomerId: string | null = null;
  let testStaffId: string | null = null;

  try {
    // Seed temporary users
    const [customer] = await db
      .insert(customers)
      .values({
        firstName: "Realtime",
        lastName: "Customer",
        email: `realtime-test-${uniqueSuffix}@example.com`,
        passwordHash: "hashed-placeholder",
      })
      .returning({ id: customers.id, email: customers.email });
    testCustomerId = customer.id;

    const [staffRow] = await db
      .insert(staff)
      .values({
        username: `realtime_staff_${uniqueSuffix}`,
        passwordHash: "hashed-placeholder",
        firstName: "Realtime",
        lastName: "Staff",
      })
      .returning({ id: staff.id, username: staff.username });
    testStaffId = staffRow.id;

    // 1. Unauthenticated -> 401
    const unauthRes = await issueRealtimeToken(
      new NextRequest("http://localhost:3000/api/v1/realtime/token", {
        method: "POST",
      })
    );
    assert.equal(unauthRes.status, 401);

    // 2. 503 Environment Guard Matrix
    const customerAuthToken = await signCustomerToken({
      userId: customer.id,
      role: "CUSTOMER",
      email: customer.email,
    });

    const postWithCustomer = () =>
      issueRealtimeToken(
        new NextRequest("http://localhost:3000/api/v1/realtime/token", {
          method: "POST",
          headers: { Authorization: `Bearer ${customerAuthToken}` },
        })
      );

    // 2a. REALTIME_ENABLED=false
    process.env.REALTIME_ENABLED = "false";
    process.env.SUPABASE_URL = "https://example-project.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test_placeholder";
    process.env.SUPABASE_JWT_SECRET = TEST_REALTIME_SECRET;
    assert.equal((await postWithCustomer()).status, 503);

    // 2b. Missing SUPABASE_URL
    process.env.REALTIME_ENABLED = "true";
    delete process.env.SUPABASE_URL;
    assert.equal((await postWithCustomer()).status, 503);

    // 2c. Missing SUPABASE_SERVICE_ROLE_KEY
    process.env.SUPABASE_URL = "https://example-project.supabase.co";
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    assert.equal((await postWithCustomer()).status, 503);

    // 2d. Missing SUPABASE_JWT_SECRET
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test_placeholder";
    delete process.env.SUPABASE_JWT_SECRET;
    assert.equal((await postWithCustomer()).status, 503);

    // Enable all 4 vars for minting checks
    process.env.REALTIME_ENABLED = "true";
    process.env.SUPABASE_URL = "https://example-project.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test_placeholder";
    process.env.SUPABASE_JWT_SECRET = TEST_REALTIME_SECRET;

    // 3. Customer token & claims
    const custRes = await postWithCustomer();
    assert.equal(custRes.status, 200);
    const custBody = await custRes.json();
    assert.equal(custBody.channel, `customer:${customer.id}`);
    assert.ok(custBody.token && custBody.expiresAt);

    const { payload: custPayload } = await jwtVerify(
      custBody.token,
      new TextEncoder().encode(TEST_REALTIME_SECRET),
      { algorithms: ["HS256"] }
    );
    assert.equal(custPayload.sub, customer.id);
    assert.equal(custPayload.role, "authenticated");
    assert.equal(custPayload.user_role, "CUSTOMER");
    assert.equal(custPayload.aud, "authenticated");
    assert.ok(typeof custPayload.exp === "number");

    // 4. Staff token & claims
    const staffAuthToken = await signStaffToken({
      userId: staffRow.id,
      role: "STAFF",
      username: staffRow.username,
    });
    const staffRes = await issueRealtimeToken(
      new NextRequest("http://localhost:3000/api/v1/realtime/token", {
        method: "POST",
        headers: { Authorization: `Bearer ${staffAuthToken}` },
      })
    );
    assert.equal(staffRes.status, 200);
    const staffBody = await staffRes.json();
    assert.equal(staffBody.channel, "staff:orders");

    const { payload: staffPayload } = await jwtVerify(
      staffBody.token,
      new TextEncoder().encode(TEST_REALTIME_SECRET),
      { algorithms: ["HS256"] }
    );
    assert.equal(staffPayload.sub, staffRow.id);
    assert.equal(staffPayload.role, "authenticated");
    assert.equal(staffPayload.user_role, "STAFF");
    assert.ok(typeof staffPayload.exp === "number");

    // 5. Revoked/deleted staff account -> 401
    await db.delete(staff).where(eq(staff.id, staffRow.id));
    testStaffId = null;

    const deletedStaffRes = await issueRealtimeToken(
      new NextRequest("http://localhost:3000/api/v1/realtime/token", {
        method: "POST",
        headers: { Authorization: `Bearer ${staffAuthToken}` },
      })
    );
    assert.equal(deletedStaffRes.status, 401);

    // 6. broadcastOrderSignal no-op & non-fatal network failure
    process.env.REALTIME_ENABLED = "false";
    const noopResult = await broadcastOrderSignal(["staff:orders"], {
      event: "ORDER_CREATED",
      orderId: "test-order-id",
      ticketCode: "ORD-100",
      status: "PENDING",
      updatedAt: new Date().toISOString(),
    });
    assert.equal(noopResult, false);

    process.env.REALTIME_ENABLED = "true";
    process.env.SUPABASE_URL = "http://127.0.0.1:1"; // unreachable port -> non-fatal
    process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test_placeholder";
    const failResult = await broadcastOrderSignal(["staff:orders"], {
      event: "ORDER_ACTIVATED",
      orderId: "test-order-id",
      ticketCode: "ORD-100",
      status: "ACTIVE",
      updatedAt: new Date().toISOString(),
    });
    assert.equal(failResult, false);

    console.log("All offline Realtime verification tests passed.");
  } finally {
    if (testCustomerId) {
      await db.delete(customers).where(eq(customers.id, testCustomerId));
    }
    if (testStaffId) {
      await db.delete(staff).where(eq(staff.id, testStaffId));
    }

    for (const [key, val] of Object.entries(origEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

runTests().catch((err) => {
  console.error("Offline Realtime tests failed:", err);
  process.exit(1);
});
```

---

## 2. Opt-In Live Broadcast Simulation (`scripts/test-realtime-live.ts`)

Use a separate opt-in script that skips cleanly (exit code `0`) when credentials or `REALTIME_ENABLED=true` are absent in CI, and exercises the real Supabase `/realtime/v1/api/broadcast` endpoint when configured locally or in staging:

```typescript
try {
  process.loadEnvFile?.();
} catch {
  // Optional in CI where env vars are injected directly
}
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { POST as customerLogin } from "@/app/api/v1/customer/login/route";
import { POST as staffLogin } from "@/app/api/v1/staff/login/route";
import { POST as issueRealtimeToken } from "@/app/api/v1/realtime/token/route";
import { broadcastOrderSignal, isRealtimeEnabled } from "@/lib/realtime";

async function runLiveSimulation() {
  const customerEmail = process.env.TEST_CUSTOMER_EMAIL?.trim();
  const customerPassword = process.env.TEST_CUSTOMER_PASSWORD?.trim();
  const staffUsername = process.env.TEST_STAFF_USERNAME?.trim();
  const staffPassword = process.env.TEST_STAFF_PASSWORD?.trim();

  if (!customerEmail || !customerPassword || !staffUsername || !staffPassword) {
    console.log(
      "Skipping live simulation: TEST_CUSTOMER_* and/or TEST_STAFF_* env vars are not set."
    );
    process.exit(0);
  }

  // 1. Authenticate customer & mint customer Realtime token
  const custLoginRes = await customerLogin(
    new NextRequest("http://localhost:3000/api/v1/customer/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: customerEmail, password: customerPassword }),
    })
  );
  assert.equal(custLoginRes.status, 200);
  const custLoginBody = await custLoginRes.json();

  const custRtRes = await issueRealtimeToken(
    new NextRequest("http://localhost:3000/api/v1/realtime/token", {
      method: "POST",
      headers: { Authorization: `Bearer ${custLoginBody.authToken}` },
    })
  );
  assert.equal(custRtRes.status, 200);
  const custRtBody = await custRtRes.json();

  // 2. Authenticate staff & mint staff Realtime token
  const staffLoginRes = await staffLogin(
    new NextRequest("http://localhost:3000/api/v1/staff/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: staffUsername, password: staffPassword }),
    })
  );
  assert.equal(staffLoginRes.status, 200);
  const staffLoginBody = await staffLoginRes.json();

  const staffRtRes = await issueRealtimeToken(
    new NextRequest("http://localhost:3000/api/v1/realtime/token", {
      method: "POST",
      headers: { Authorization: `Bearer ${staffLoginBody.authToken}` },
    })
  );
  assert.equal(staffRtRes.status, 200);
  const staffRtBody = await staffRtRes.json();

  // 3. Live HTTP Broadcast check (verifies sb_secret_ JWT signing + 202 response)
  if (!isRealtimeEnabled()) {
    console.log("REALTIME_ENABLED is not true — skipping live HTTP broadcast.");
    process.exit(0);
  }

  const ok = await broadcastOrderSignal(
    [staffRtBody.channel, custRtBody.channel],
    {
      event: "ORDER_READY",
      orderId: "sim-live-order-001",
      ticketCode: "SIM-999",
      status: "READY",
      updatedAt: new Date().toISOString(),
    }
  );
  assert.equal(ok, true, "Live Supabase Realtime Broadcast failed");
  console.log("Live Supabase Realtime Broadcast accepted (202 OK).");
  process.exit(0);
}

runLiveSimulation().catch((err) => {
  console.error("Live Realtime simulation failed:", err);
  process.exit(1);
});
```

---

## 3. Troubleshooting & Failure Mode Guide

| Symptom | Root Cause | Fix |
|---|---|---|
| HTTP Broadcast returns `401` or `403` when using `sb_secret_...` | `sb_secret_...` sent directly in `Authorization: Bearer` instead of a signed `service_role` JWT. | Use `getBroadcastBearerToken` to keep `apikey: serviceKey` and mint a 60s HS256 JWT (`role: "service_role"`, `iss: "supabase"`, `ref`) for `Authorization: Bearer`. |
| HTTP Broadcast returns `202`, but clients receive nothing | Missing `private: true` in the message payload, or topic string mismatch with RLS policy. | Ensure `{ topic, event, payload, private: true }` matches the exact `channel` returned by `/api/v1/realtime/token` and the client's `{ config: { private: true } }`. |
| Client WebSocket fails to join private channel (`CHANNEL_ERROR` / unauthorized) | RLS not enabled on `realtime.messages`, policy missing `TO authenticated`, `role` JWT claim not `"authenticated"`, or `auth.uid()` failed to cast non-UUID `sub`. | Verify `realtime_messages_rls.sql` is applied, inspect JWT claims (`role: "authenticated"`, `user_role`), and use `(SELECT auth.jwt() ->> 'sub')` if user IDs are non-UUIDs. |
| Drizzle / PGlite local tests fail with `schema "realtime" does not exist` | `realtime_messages_rls.sql` placed inside the Drizzle migrations folder. | Move RLS SQL to a separate directory (e.g., `db/supabase/realtime_messages_rls.sql`) applied only to Supabase. |
| Standalone `tsx` test crashes with `after was called outside a request scope` | `after()` invoked directly without `try/catch` fallback. | Wrap `after()` in `try/catch` inside `publishOrderSignal` and fall back to `void broadcastOrderSignal(...)`. |

---

## 4. Pre-Production Audit Checklist

- [ ] `SUPABASE_JWT_SECRET` and `SUPABASE_SERVICE_ROLE_KEY` are server-only env vars (never prefixed with `NEXT_PUBLIC_`).
- [ ] `realtime_messages_rls.sql` is applied in staging and production Supabase projects and excluded from PGlite/Drizzle migrations.
- [ ] `realtime.messages` policies grant `FOR SELECT` only (clients cannot spoof `INSERT` broadcasts).
- [ ] Token exchange endpoint verifies live DB user existence / soft-delete / `tokenVersion` before minting.
- [ ] All broadcast payloads are thin refetch signals with zero PII and set `private: true`.
- [ ] All mutation handlers call `publishOrderSignal` **after** DB commits, and broadcast failures never fail the HTTP response.
- [ ] Both `npm run test:realtime` (offline) and `npm run test:realtime:live` (staging) pass cleanly.
