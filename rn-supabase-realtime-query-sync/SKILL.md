---
name: rn-supabase-realtime-query-sync
description: >-
  Production architecture and implementation guide for synchronizing React Native / Expo
  apps using Supabase Realtime Broadcast (private channels) paired with TanStack Query v5.
  Covers session-epoch isolation against stale async callbacks, AppState foreground-only
  WebSocket teardown and resume, proactive short-lived custom JWT renewal via
  realtime.setAuth, graceful 503 degradation and 401 lock/logout routing, exponential
  backoff with jitter, adaptive polling fallback with error backoff, burst signal
  coalescing, multi-bucket page-1 caching with isolated pagination/search queries,
  instant cross-tab cache transitions, and dual realtime-plus-polling redirect guards.
compatibility: React Native / Expo (SDK 52+), @supabase/supabase-js v2+, @tanstack/react-query v5+, TypeScript 5+
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# React Native Supabase Realtime + TanStack Query Sync (`rn-supabase-realtime-query-sync`)

A production-tested client synchronization architecture for **React Native / Expo** applications pairing **Supabase Realtime Broadcast (private channels)** with **TanStack Query v5**.

Mobile WebSockets fail in ways web browsers rarely expose: OS background suspension kills sockets silently, timers freeze across sleep, short-lived custom JWTs expire mid-session, rapid auth/lock transitions leave stale async promises dangling, and server-side bursts can trigger refetch storms. This skill codifies the complete client lifecycle—treating Realtime Broadcast messages as **thin refetch signals** that drive deterministic TanStack Query cache invalidations, with seamless fallback to adaptive polling whenever Realtime is disconnected or unavailable (`503`).

> **Scope Boundary:** Server-side custom JWT minting, `realtime.messages` RLS policies, and HTTP Broadcast publishing live in the sibling skill `nextjs-supabase-realtime-broadcast`. This skill focuses strictly on the **React Native / Expo client** and **TanStack Query v5 synchronization engine**.

---

## When to Use This Skill

- Building or hardening a **React Native / Expo** client subscribing to private **Supabase Realtime Broadcast** channels authenticated via a custom backend token-exchange endpoint (`{ token, channel, expiresAt }`).
- Fixing zombie WebSockets, duplicate subscriptions, or stale callbacks firing after **MPIN lock, sign-out, account switch, or rapid background/foreground cycling**.
- Implementing **AppState foreground-only WebSocket lifecycle** with wall-clock JWT expiry checks and proactive renewal via `client.realtime.setAuth(token)`.
- Eliminating unnecessary mobile battery/network polling by **disabling `refetchInterval` while Realtime is subscribed** and automatically falling back to error-backed-off polling on disconnect or `503`.
- Preventing refetch storms from rapid backend mutations via **300ms burst signal coalescing** and **initial-join invalidation coalescing**.
- Designing high-throughput mobile list screens with **multi-bucket page-1 caching (`forEach=true`)**, **isolated pagination/search queries**, and **instant cross-tab cache transitions** on mutations.
- Building time-sensitive handoff screens (e.g., QR scan / payment confirmation) using **dual Realtime signal + polling fallback redirects** with baseline-status guards and stack pruning.

---

## Core Invariants & Non-Negotiable Gotchas

| # | Invariant / Gotcha | Why It Matters & Required Pattern |
|---|---|---|
| 1 | **Monotonic `sessionEpoch` Guard on Every Async Boundary** | Increment `sessionEpoch` on `handleBackground()` and `stopAndResetSession()`. Capture `const epoch = this.sessionEpoch` before every `await`, timer, broadcast listener, and `.subscribe()` callback, and abort immediately when `epoch !== this.sessionEpoch`. Prevents zombie sockets and cross-account signal leaks. |
| 2 | **Disable Supabase Auth Persistence on Mobile Client** | Initialize `createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } })`. When using custom backend JWTs, Supabase's built-in GoTrue session storage and refresh loops conflict with `realtime.setAuth(token)`. |
| 3 | **Foreground-Only Sockets & Wall-Clock Expiry Checks** | Mobile OSes suspend JS timers in the background. Tear down channels on `background`/`inactive` (`handleBackground`), and on `active` (`handleForegroundResume`) compare `Date.now() >= tokenExpiresAtMs - 60_000` rather than trusting `setTimeout` drift. |
| 4 | **Proactive In-Place Renewal via `realtime.setAuth`** | Schedule renewal at `Math.max(15_000, tokenExpiresAtMs - Date.now() - 60_000)`. Mint a fresh token and call `client.realtime.setAuth(token)` in-place so the channel stays subscribed without dropping signals. |
| 5 | **Distinct `401` vs `503` vs Transient Failure Routing** | `401` immediately calls `stopAndResetSession()` + `onUnauthorized()` (lock/sign-out). `503` (or missing env) enters `disabled_503` / `unavailable_503` to stop reconnect loops and yield to polling—only re-probing on explicit foreground resume. Transient errors/drops trigger capped backoff `[1s, 2s, 4s, 8s, 15s, 30s]` + `0–499ms` random jitter. |
| 6 | **Distinguish Initial Join vs Rejoin (`isRejoin`)** | Track `hasCompletedInitialJoin` and `hadDropOrError`. Compute `isRejoin = hasCompletedInitialJoin && hadDropOrError` on `SUBSCRIBED`. Initial join coalesces against fresh mount data (`2000ms` window); genuine rejoins always invalidate to recover missed signals during downtime. |
| 7 | **Zero Idle Polling When Subscribed + 15s Error Backoff** | Pass `isRealtimeSubscribed` into query hooks: return `false` for `refetchInterval` while subscribed, and fall back to `query.state.status === 'error' ? Math.max(baseMs, 15_000) : baseMs` when disconnected or `503`. |
| 8 | **Coalesce Bursts & Bridge Alias <-> Canonical IDs** | High-throughput operator feeds batch incoming `orderId`s in a `Set` for `300ms` before flushing one list invalidation + deduplicated detail invalidations. User detail screens maintain a bidirectional `alias <-> canonicalId` map (e.g., `ticketCode` <-> UUID) so signals invalidate regardless of which key opened the screen. |
| 9 | **Isolate Page-1 Multi-Bucket, Page 2+, and Search Queries** | Use separate TanStack Query keys for `forEachPage1`, `tab(tab, page > 1)`, and `search(debounced, page)`—passing `signal` (`AbortSignal`) to cancel stale requests and preventing pagination/search responses from corrupting page-1 bucket caches. |
| 10 | **Idempotent Dual-Trigger Redirects (`hasRedirectedRef`)** | Screens driven by both Realtime signals and fallback polling must guard navigation with `hasRedirectedRef`, `isMountedRef`, and `baselineStatusRef` so simultaneous triggers never double-push screens or fire on stale initialization transitions. |

---

## Progressive Disclosure Reference Architecture

Deep implementation templates, state diagrams, edge-case analyses, and verification checklists are organized into three focused references:

- [01-session-epoch-realtime-client.md](./references/01-session-epoch-realtime-client.md): Complete standalone `RealtimeSignalClient` class with `sessionEpoch` isolation, `createClient` non-persisting config, `mintFreshTokenIfNeeded`, proactive `realtime.setAuth` renewal, exponential backoff with jitter, `401`/`503` failure routing, and `isRejoin` state machine.
- [02-appstate-coalescing-and-polling-fallback.md](./references/02-appstate-coalescing-and-polling-fallback.md): `QueryClient` + `setupQueryFocusManager` (4xx no-retry rule), user-scoped sync hook (`INITIAL_JOIN_COALESCE_WINDOW_MS` + alias/UUID cache invalidation), high-throughput operator sync hook (`300ms` `Set`-based burst coalescing), adaptive `refetchInterval` fallback, and dual Realtime + polling redirect listener with stack pruning.
- [03-multi-bucket-caching-and-cross-tab-mutations.md](./references/03-multi-bucket-caching-and-cross-tab-mutations.md): Hierarchical query key factories, `forEach=true` multi-bucket page-1 caching vs isolated pagination and debounced search queries, instant cross-tab `setQueryData` transitions (`moveEntityBetweenTabCaches` + `forEachPage1` alignment), verification checklist, and troubleshooting matrix.

---

## Procedural Workflow (5 Phases)

```mermaid
flowchart TD
    P1["Phase 1: QueryClient & AppState Focus Manager"] --> P2["Phase 2: Session-Epoch Realtime Client"]
    P2 --> P3["Phase 3: Sync Hooks & Burst Coalescing"]
    P3 --> P4["Phase 4: Adaptive Polling & Multi-Bucket Queries"]
    P4 --> P5["Phase 5: Cross-Tab Mutations, Redirect Guards & Verification"]
```

### Phase 1: QueryClient & AppState Focus Manager
1. Define prefix-addressable query keys (`all`, `orders()`, `forEachPage1()`, `tab(tab, page)`, `search(q, page)`, `detail(idOrAlias)`).
2. Configure `QueryClient` with a **4xx no-retry predicate** (`statusCode >= 400 && statusCode < 500 ? false : failureCount < 1`).
3. Wire `setupQueryFocusManager()` in your root layout (`_layout.tsx`) to bridge `AppState` transitions to TanStack Query's `focusManager.setFocused(status === 'active')` (or set `refetchOnWindowFocus: false` on operator dashboards where the Realtime sync hook owns foreground invalidation explicitly).
4. See [02-appstate-coalescing-and-polling-fallback.md](./references/02-appstate-coalescing-and-polling-fallback.md).

### Phase 2: Session-Epoch Realtime Client
1. Build the standalone, React-agnostic `RealtimeSignalClient` class accepting `{ getAuthToken, mintRealtimeToken, onUnauthorized, onSignal, onSubscribed, onStatusChange }`.
2. Enforce `sessionEpoch` checks before and after every `await`, timer callback, broadcast handler, and `.subscribe()` status callback.
3. Implement `handleForegroundResume()`, `handleBackground()`, `stopAndResetSession()`, wall-clock `isTokenExpiringSoon()`, proactive `scheduleProactiveRenewal()`, and `BACKOFF_DELAYS_MS` + jitter reconnection.
4. Route `401` to full session teardown + `onUnauthorized()`, and `503` / missing env to `disabled_503` (halting reconnect loops until foreground resume).
5. See [01-session-epoch-realtime-client.md](./references/01-session-epoch-realtime-client.md).

### Phase 3: Sync Hooks & Burst Coalescing
1. Store changing React props (`authToken`, `selectedId`, callbacks) in `useRef` mirrors so the Realtime client mounts once and never recreates sockets on re-renders.
2. Connect/disconnect in a dedicated auth effect (`isAuthenticated && authToken ? client.start() : client.stopAndResetSession()`).
3. Wire `AppState.addEventListener('change', ...)` to `handleForegroundResume()` + foreground invalidation and `handleBackground()`.
4. Apply the right coalescing strategy:
   - **Customer / End-User App**: `2000ms` initial-join coalesce window + bidirectional `alias <-> canonicalId` detail cache invalidation.
   - **Staff / Operator App**: `300ms` trailing burst coalesce timer batching `pendingEntityIdsRef` into one list invalidation + deduplicated detail invalidations.
5. See [02-appstate-coalescing-and-polling-fallback.md](./references/02-appstate-coalescing-and-polling-fallback.md).

### Phase 4: Adaptive Polling & Multi-Bucket Queries
1. Expose `isRealtimeSubscribed` (`realtimeStatus === 'subscribed'`) from the sync hook or top-level provider.
2. Disable `refetchInterval` when `isRealtimeSubscribed` is `true`; fall back to `resolveRefetchInterval` (with `>= 15_000ms` error backoff) when `false`.
3. Separate `forEachPage1Query` (page 1 across all status buckets + badge counts), `pagedTabQuery` (`currentPage > 1`), and `searchQueryResult` (300ms debounced search), forwarding TanStack Query's `AbortSignal` into every fetch.
4. See [03-multi-bucket-caching-and-cross-tab-mutations.md](./references/03-multi-bucket-caching-and-cross-tab-mutations.md).

### Phase 5: Cross-Tab Mutations, Redirect Guards & Verification
1. On mutation `onSuccess`, apply instant local cache transitions across source tab, destination tab, aggregate `'all'` tab, and `forEachPage1` bucket/counts before calling `invalidateQueries` to reconcile authoritative server state.
2. For time-sensitive handoff screens (QR / payment verification), combine a provider-fanned Realtime signal listener with short-interval fallback polling guarded by `hasRedirectedRef`, `isMountedRef`, `baselineStatusRef`, and stack pruning.
3. Run the lifecycle verification matrix in [03-multi-bucket-caching-and-cross-tab-mutations.md](./references/03-multi-bucket-caching-and-cross-tab-mutations.md) across foreground/background flaps, 503 degradation, 401 revocation, and burst mutations.
