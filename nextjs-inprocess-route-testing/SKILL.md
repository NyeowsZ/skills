---
name: nextjs-inprocess-route-testing
description: >-
  Fast, zero-server, zero-Docker Next.js App Router API integration testing by
  invoking route handler functions directly with NextRequest against embedded
  PGlite (or PostgreSQL), capturing outbound emails in-memory via
  EMAIL_TEST_SINK, permuting process.env flags safely, and asserting multi-step
  HTTP lifecycles with node:assert and tsx.
compatibility: Node.js 20+, Next.js App Router (v14-v16+), tsx, Drizzle ORM + PGlite (or PostgreSQL)
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Next.js In-Process Route Testing (`nextjs-inprocess-route-testing`)

A zero-server, zero-Docker integration testing architecture for **Next.js App Router** APIs. Instead of booting `next dev`, binding TCP ports, or spinning up SMTP/Postgres containers, test scripts import route handler functions (`GET`, `POST`, `PATCH`, `DELETE`) directly, pass constructed `NextRequest` objects, execute against embedded **PGlite** (via Drizzle ORM), capture outbound emails in an in-memory `EMAIL_TEST_SINK`, and assert end-to-end multi-step HTTP lifecycles with `node:assert/strict` and `tsx`.

---

## When to Use This Skill

- When adding or refactoring Next.js App Router API routes (`app/api/**/route.ts`) and needing fast, deterministic integration tests without starting a Next.js HTTP server.
- When testing multi-step stateful lifecycles (registration, email OTP verification, cooldowns, lockouts, password/PIN resets, token revocation, soft-deletion, or role-based access control).
- When verifying route behavior across environment-variable permutations (feature flags, missing secrets, degraded 503 states) or non-fatal external side effects (realtime broadcasts, webhooks).
- When running API test suites in CI or local dev environments where Docker or external SMTP/Postgres services are unavailable or too slow.

---

## Core Invariants & Gotchas

1. **Bootstrap `process.env` BEFORE Module Imports**: Static `import` statements are hoisted in ESM. Load `.env` (`process.loadEnvFile?.()` or a top-of-file loader) and set fallback test env vars (`JWT_SECRET`, `EMAIL_ENABLED="false"`, `EMAIL_TEST_SINK="true"`) *before* importing database clients or route handlers that read `process.env` at module-evaluation time.
2. **Always Pass Absolute URLs to `NextRequest`**: `new NextRequest("/api/v1/...")` throws a `TypeError`. Always construct with a dummy origin: `new NextRequest(new URL(path, "http://localhost:3000"), ...)`.
3. **Next.js 15/16 Dynamic Route `params` Are Promises**: When invoking dynamic route handlers directly (e.g., `app/api/v1/items/[id]/route.ts`), pass the second context argument with a `Promise`: `{ params: Promise.resolve({ id }) }`.
4. **Never Sleep for Cooldowns**: Do not use `setTimeout` to test OTP/rate-limit cooldown expiry. Mutate the timestamp column (`createdAt`) directly in the database (e.g., `new Date(Date.now() - 120_000)`) so tests finish in milliseconds.
5. **Save & Restore `process.env` in `finally`**: When permuting env flags (including `delete process.env.KEY`), snapshot original values before the `try` block and restore them in `finally` (deleting keys that were originally `undefined`).
6. **Clean Up DB Rows in FK-Safe Order & Exit Explicitly**: Track all created IDs/hashes using unique per-run suffixes (`Date.now()`), delete child rows before parent rows in `finally`, and call `process.exit(0)` / `process.exit(1)` so embedded PGlite handles do not hang the Node process.

---

## Progressive Disclosure Reference Architecture

Deep implementation recipes, code patterns, and verification checklists are organized into three modular references:

- [01-inprocess-harness-and-pglite.md](./references/01-inprocess-harness-and-pglite.md): `tsx` / `node --import tsx` runner setup, env bootstrapping, `makeReq` helpers, direct route imports, dynamic `params`, and PGlite lifecycle exit handling.
- [02-auth-email-sink-and-env-flags.md](./references/02-auth-email-sink-and-env-flags.md): In-memory `EMAIL_TEST_SINK` OTP extraction, `DEV_FIXED_OTP`, anti-enumeration & lockout assertions, `tokenVersion` revocation, `jose` JWT claim verification, and 503 env-flag permutation matrices.
- [03-cleanup-isolation-and-side-effects.md](./references/03-cleanup-isolation-and-side-effects.md): Per-run isolation suffixes, FK-safe `finally` teardown, `process.env` restoration, PII scrub & ledger preservation checks, and non-fatal network failure testing (`127.0.0.1:1`).

---

## Step-by-Step Workflow

```mermaid
flowchart TD
    S1["1. Bootstrap Env & Sink Flags"] --> S2["2. Import Route Handlers & DB"]
    S2 --> S3["3. Seed Isolated Fixtures (Date.now)"]
    S3 --> S4["4. Drive Multi-Step NextRequest Flows"]
    S4 --> S5["5. Assert HTTP, DB, Email & JWT Claims"]
    S5 --> S6["6. Teardown DB & Restore Env in finally"]
```

### Phase 1: Configure Runner & Env Bootstrap
1. Add a script in `package.json` using `node --import tsx scripts/test-<feature>.ts` (or `tsx scripts/test-<feature>.ts`).
2. At the very top of the test file, call `process.loadEnvFile?.()` inside a `try/catch` (or parse `../.env` manually) and set `EMAIL_ENABLED="false"` and `EMAIL_TEST_SINK="true"`.

### Phase 2: Build Request & Sink Helpers
1. Define a `makeReq(url, { method, body, token })` helper returning a `NextRequest` with `Content-Type: application/json` and optional `Authorization: Bearer <token>`.
2. If testing email OTPs, import `clearCapturedTestEmails` and `getCapturedTestEmails` from your email module and write a small `extractLatestOtpFor(email)` helper.

### Phase 3: Seed Isolated Fixtures
1. Generate a per-run suffix (`const suffix = Date.now()`) for all emails, usernames, phone numbers, and tokens.
2. Track every created primary key (and any derived hashes) in arrays (`createdUserIds`, `createdAdminIds`, `createdHashes`) so `finally` can purge them even if an assertion fails mid-run.

### Phase 4: Execute Multi-Step Assertions
1. Call imported route handlers directly (`await registerUser(makeReq(...))`) and assert both `res.status` and parsed `await res.json()` payloads using `node:assert/strict`.
2. Cover negative paths first (400 validation, 401 unauthenticated/wrong credentials, 403 unverified/forbidden, 409 conflict, 429 cooldown, 503 misconfigured env).
3. Verify persistence directly via Drizzle queries (`db.query.*` / `db.select()`) and verify minted JWTs cryptographically with `jose`'s `jwtVerify`.

### Phase 5: Deterministic Teardown & Exit
1. In `finally`, restore all mutated `process.env` keys, clear the email test sink, and delete created DB rows in foreign-key-safe order.
2. Terminate the script cleanly with `.then(() => process.exit(0))` and `.catch((err) => { console.error(err); process.exit(1); })`.
