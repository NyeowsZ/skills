# 01 — In-Process NextRequest Harness & PGlite Lifecycle

This reference covers how to wire `tsx`, bootstrap environment variables, construct `NextRequest` objects, invoke Next.js App Router handlers directly, and manage embedded PGlite process lifecycles.

---

## 1. `package.json` Test Runner Scripts

Run TypeScript test scripts directly without a separate build step or test framework overhead using `node --import tsx` (Node 20.6+) or `tsx`:

```json
{
  "scripts": {
    "test:unit:limits": "node --import tsx scripts/test-image-limits.ts",
    "test:v1:email-auth": "node --import tsx scripts/test-v1-email-auth.ts",
    "test:v1:account-deletion": "node --import tsx scripts/test-v1-account-deletion.ts",
    "test:v1:profile-update": "node --import tsx scripts/test-v1-profile-update.ts",
    "test:v1:realtime": "tsx scripts/test-v1-realtime.ts"
  }
}
```

**Why `node --import tsx`?**
- Resolves `tsconfig.json` path aliases (e.g., `@/db`, `@/app/lib/...`) automatically.
- Uses Node's built-in `node:assert/strict` with zero Jest/Vitest configuration or Next.js mocking boilerplate.
- Executes in-process against embedded `@electric-sql/pglite` (or local Postgres) in 1–3 seconds per suite.

---

## 2. Environment Bootstrapping Before Imports

Route handlers and DB clients often read `process.env` at module load time. Load `.env` safely at the very top of the script:

### Option A: Node 20.12+ Native `process.loadEnvFile`
```ts
try {
  process.loadEnvFile?.();
} catch {
  // Optional in CI where env vars are injected directly
}
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
```

### Option B: Manual `.env` Fallback (When Fallbacks Must Be Guaranteed)
```ts
import fs from "node:fs";
import path from "node:path";

if (!process.env.JWT_SECRET) {
  const envPath = path.resolve(__dirname, "../.env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf-8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const [k, ...vParts] = trimmed.split("=");
      if (k && vParts.length > 0 && !process.env[k.trim()]) {
        process.env[k.trim()] = vParts.join("=").trim();
      }
    }
  }
}
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = "test-jwt-secret-min-32-chars-long-placeholder";
}
process.env.EMAIL_ENABLED = "false";
process.env.EMAIL_TEST_SINK = "true";
```

---

## 3. `NextRequest` Builder Helper

Always resolve relative paths against a dummy origin (`http://localhost:3000`) so `new NextRequest(...)` never throws on relative URLs:

```ts
import { NextRequest } from "next/server";

function makeReq(
  url: string,
  options: { method?: string; body?: unknown; token?: string } = {}
): NextRequest {
  const { method = "POST", body, token } = options;
  const headers = new Headers();
  headers.set("Content-Type", "application/json");
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return new NextRequest(new URL(url, "http://localhost:3000"), {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}
```

For query parameters, append them directly to the URL string:

```ts
const req = makeReq(
  `/api/v1/admin/users?search=${encodeURIComponent(query)}`,
  { method: "GET", token: adminToken }
);
```

---

## 4. Direct Route Handler Invocation

Import HTTP verb exports with descriptive aliases:

```ts
import { POST as registerUser } from "@/app/api/v1/user/register/route";
import { GET as getProfile, PATCH as patchProfile } from "@/app/api/v1/user/profile/route";
import { POST as blacklistUser } from "@/app/api/v1/admin/users/[id]/blacklist/route";
```

### Standard Route Invocation
```ts
const res = await registerUser(
  makeReq("/api/v1/user/register", {
    body: { email, password, firstName: "Jane", lastName: "Doe" },
  })
);
const json = await res.json();
assert.equal(res.status, 201);
```

### Dynamic Segment Route Invocation (Next.js 15 / 16)
Dynamic route handlers expect `{ params: Promise<Record<string, string>> }` as their second argument:

```ts
const res = await blacklistUser(
  makeReq(`/api/v1/admin/users/${userId}/blacklist`, {
    method: "POST",
    token: adminToken,
  }),
  { params: Promise.resolve({ id: userId }) }
);
assert.equal(res.status, 409);
```

---

## 5. Pure Utility Unit Tests Alongside Route Tests

The same `node --import tsx` runner works for pure utility tests (e.g., byte-size / base64 validation) without touching PGlite:

```ts
import assert from "node:assert/strict";
import { getImageByteLength, validateImageSize } from "@/app/lib/v1/image";

function createBase64Payload(targetBytes: number, withDataUri = false): string {
  const base64 = Buffer.alloc(targetBytes, 0x41).toString("base64");
  return withDataUri ? `data:image/webp;base64,${base64}` : base64;
}

const oversize = createBase64Payload(120 * 1024, true);
const result = validateImageSize(oversize, "CUSTOMER");
assert.equal(result.valid, false);
assert.match(result.error ?? "", /exceeds the maximum allowed limit/);
```

---

## 6. Embedded PGlite Process Exit Pattern

Embedded PGlite (or Postgres connection pools) can keep the Node.js event loop alive after assertions finish. Always exit explicitly in the top-level runner:

```ts
runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Test suite failed:", err);
    process.exit(1);
  });
```
