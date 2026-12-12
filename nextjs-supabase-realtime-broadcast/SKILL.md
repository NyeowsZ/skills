---
name: nextjs-supabase-realtime-broadcast
description: >-
  Authoritative architecture and implementation guide for integrating private Supabase
  Realtime Broadcast into Next.js App Router backends that use custom JWT authentication
  without Supabase Auth. Covers role-scoped HS256 private-channel JWT minting via jose,
  realtime.messages RLS policies with initPlan subquery caching, dual-mode sb_secret_ vs
  legacy service_role JWT signing for the HTTP Broadcast API, thin refetch signal design,
  non-fatal Next.js after() scheduling with standalone script fallback, and offline/live
  verification harnesses.
compatibility: Next.js 15/16+ App Router (next/server after()), Node.js 20+, jose v5/v6+, Supabase Realtime Private Channels
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Next.js + Supabase Realtime Broadcast (`nextjs-supabase-realtime-broadcast`)

A production-tested architecture for delivering real-time state updates from a **Next.js App Router** backend to authenticated web or mobile clients using **Supabase Realtime Broadcast (Private Channels)**—without adopting Supabase Auth or exposing database rows via Postgres Changes.

Instead of pushing heavy PII payloads or maintaining persistent WebSocket clients inside serverless functions, mutations commit to PostgreSQL and then dispatch a **thin (~120-byte) refetch signal** over Supabase's stateless HTTP Broadcast endpoint inside Next.js `after()`. Clients authenticate against your existing custom JWT auth system, exchange their app token for a short-lived, role-scoped Supabase Realtime JWT, and subscribe to private topics enforced by PostgreSQL Row Level Security (`realtime.messages`).

---

## When to Use This Skill

- Integrating **Supabase Realtime Broadcast** into a Next.js App Router backend that already has **custom JWT authentication** (not Supabase Auth / GoTrue).
- Enforcing strict **per-user and per-role private channels** (e.g., `customer:<userId>`, `staff:orders`) via `realtime.messages` RLS policies.
- Supporting Supabase's modern **`sb_secret_...` secret API keys** alongside legacy `eyJ...` `service_role` JWTs when calling `/realtime/v1/api/broadcast`.
- Publishing real-time mutation notifications from serverless Route Handlers using **`next/server` `after()`** without blocking HTTP responses or breaking standalone `tsx`/CI test scripts.
- Keeping Supabase-specific `realtime.messages` RLS SQL cleanly separated from local **Drizzle / PGlite** migration pipelines.

---

## Core Invariants & Production Gotchas

| # | Invariant / Gotcha | Why It Matters & Required Pattern |
|---|---|---|
| 1 | **Four-Variable Feature Gate** | Require `REALTIME_ENABLED === "true"` **and** non-empty `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_JWT_SECRET`. Return HTTP `503` on the token exchange route and silently return `false` on server broadcasts when any variable is missing. |
| 2 | **`role: "authenticated"` + Separate `user_role` Claim** | Supabase Realtime maps the top-level JWT `role` claim to a PostgreSQL database role (`TO authenticated`). Always set `role: "authenticated"` and `aud: "authenticated"`, and place application RBAC roles in a custom claim such as `user_role: "CUSTOMER" \| "STAFF"`. |
| 3 | **`sb_secret_` vs Legacy `eyJ` Broadcast Auth** | `/realtime/v1/api/broadcast` accepts `sb_secret_...` in the `apikey` header, **not** as an `Authorization: Bearer` JWT. Detect `serviceKey.startsWith("eyJ")`: pass legacy JWTs directly, and for `sb_secret_...` dynamically mint a 60-second HS256 `service_role` JWT signed with `SUPABASE_JWT_SECRET`. |
| 4 | **`private: true` on Every Broadcast Message** | Clients listening on RLS-protected private channels silently drop messages published without `private: true` in the HTTP Broadcast message object. |
| 5 | **Thin (~120B) Refetch Signals, Never PII** | Broadcast only minimal metadata (`event`, `entityId`, `status`, `updatedAt`). Clients treat signals as cache invalidation hints and refetch authoritative data over authenticated REST/API endpoints. |
| 6 | **Strictly Non-Fatal + Bounded Timeout** | Real-time delivery must never roll back or fail a committed DB mutation. Wrap `fetch` in `try/catch`, enforce `AbortSignal.timeout(4000)`, log warnings on non-OK/network errors, and return `boolean`. |
| 7 | **`after()` with Standalone Script Fallback** | In Next.js Route Handlers, `after()` keeps serverless execution alive after sending the response. Outside a Next.js request context (e.g., `tsx` test scripts calling handlers directly), `after()` throws synchronously—always wrap `after()` in `try/catch` and fall back to `void broadcastSignal(...)`. |
| 8 | **Isolate `realtime.messages` RLS from PGlite** | Local/CI test databases using `@electric-sql/pglite` or vanilla Postgres lack the `realtime` schema. Store `realtime_messages_rls.sql` outside your Drizzle migrations directory and apply it only to Supabase environments. |
| 9 | **UUID vs Non-UUID `sub` in RLS** | `auth.uid()` casts JWT `sub` to PostgreSQL `uuid`. If your user IDs are UUIDs (v4/v7), `(SELECT auth.uid()::text)` works cleanly. If your app uses non-UUID IDs (CUID, nanoid, integers), use `(SELECT auth.jwt() ->> 'sub')` instead to prevent cast errors. |

---

## Progressive Disclosure Reference Architecture

Deep implementation recipes, SQL migrations, TypeScript modules, and test harnesses are split into focused references:

- [01-custom-jwt-minting-and-rls.md](./references/01-custom-jwt-minting-and-rls.md): Role-scoped HS256 JWT minting with `jose`, `POST /api/v1/realtime/token` exchange handler with live DB revocation checks and 503 guards, `realtime.messages` RLS policies with scalar subquery caching, and client subscription contract.
- [02-http-broadcast-and-after-scheduling.md](./references/02-http-broadcast-and-after-scheduling.md): `getBroadcastBearerToken` (`sb_secret_` dynamic 60s JWT vs legacy `eyJ`), thin signal contract, `broadcastSignal` with 4s timeout and non-fatal error handling, and `publishSignal` using Next.js `after()` with standalone script fallback.
- [03-verification-and-testing.md](./references/03-verification-and-testing.md): Deterministic offline test suite (401/503 env matrix, `jwtVerify` claim verification, deleted-account revocation, unreachable-host non-fatal test), live end-to-end simulation against Supabase (`202` accepted), and production readiness checklist.

---

## Procedural Workflow (5 Phases)

```mermaid
flowchart TD
    P1["Phase 1: Environment Contract & Feature Gate"] --> P2["Phase 2: Supabase realtime.messages RLS"]
    P2 --> P3["Phase 3: Custom JWT Minting & Token Endpoint"]
    P3 --> P4["Phase 4: HTTP Broadcast & after() Mutation Wiring"]
    P4 --> P5["Phase 5: Offline Unit Tests & Live Verification"]
```

### Phase 1: Environment Contract & Feature Gate
1. Add the four environment variables to `.env.example` (defaulting `REALTIME_ENABLED=false` for safe local/CI defaults):
   ```dotenv
   # Supabase Realtime Broadcast (Private Refetch Signals)
   REALTIME_ENABLED=false
   SUPABASE_URL=https://<project-ref>.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=sb_secret_<or-legacy-service-role-jwt>
   SUPABASE_JWT_SECRET=<supabase-project-jwt-secret>
   ```
2. Implement `isRealtimeEnabled()` to require all four variables to be present and non-empty before enabling token minting or HTTP publishing.

### Phase 2: Supabase `realtime.messages` RLS Provisioning
1. Create a versioned SQL file outside your Drizzle/local migration folder (e.g., `db/supabase/realtime_messages_rls.sql`).
2. Enable RLS on `realtime.messages` and create idempotent `FOR SELECT TO authenticated` policies using `(SELECT auth.jwt() ->> 'user_role')` and `(SELECT realtime.topic())` (see [01-custom-jwt-minting-and-rls.md](./references/01-custom-jwt-minting-and-rls.md)).
3. Apply the SQL via the Supabase Dashboard SQL Editor or Supabase CLI in staging and production.

### Phase 3: Custom JWT Minting & Token Exchange Route
1. Implement `getRealtimeChannelForUser(userId, role)` and `signRealtimeToken(userId, role)` using `jose`'s `SignJWT` with HS256 and role-appropriate TTLs (e.g., 15 minutes for end users, 6 hours for long-lived staff/operator dashboards).
2. Create `POST /api/v1/realtime/token` (or your API version prefix):
   - Authenticate the incoming application Bearer token **and verify the user still exists and is not revoked/deleted in PostgreSQL**.
   - Reject disallowed roles with `403`.
   - Guard with `isRealtimeEnabled()` and return `503` if unconfigured.
   - Return `{ token, channel, expiresAt }`.

### Phase 4: Server-Side HTTP Broadcast & `after()` Mutation Wiring
1. Implement `getBroadcastBearerToken(supabaseUrl, serviceKey)` to handle both legacy `eyJ...` keys and modern `sb_secret_...` keys seamlessly.
2. Implement `broadcastSignal(topics, payload)` posting `{ messages: topics.map((topic) => ({ topic, event, payload, private: true })) }` to `${supabaseUrl}/realtime/v1/api/broadcast` with `AbortSignal.timeout(4000)` and non-fatal `try/catch`.
3. Implement `publishSignal(topics, payload)` wrapping Next.js `after()` in `try/catch` with a fire-and-forget fallback for non-request contexts.
4. Invoke `publishSignal(...)` in mutation Route Handlers **only after** the database transaction/update succeeds and before returning the JSON response.

### Phase 5: Offline Unit Tests & Live Verification
1. Run an offline test script (directly invoking the Route Handler and `broadcastSignal`) asserting:
   - Unauthenticated `401`, missing-env `503` matrix (all 4 vars), valid customer/staff `200` + `jose.jwtVerify` claim inspection, deleted-user `401`, and unreachable-host non-fatal `false` return.
2. Run an opt-in live simulation script against a real Supabase project to verify end-to-end token minting and `202` acceptance from `/realtime/v1/api/broadcast` (see [03-verification-and-testing.md](./references/03-verification-and-testing.md)).
