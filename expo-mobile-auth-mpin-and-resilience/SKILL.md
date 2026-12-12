---
name: expo-mobile-auth-mpin-and-resilience
description: >-
  Production-tested Expo / React Native mobile authentication, storage, API transport,
  and timer resilience foundations. Covers 4-state MPIN session state machines
  (booting | unauthenticated | locked_mpin | authenticated) with cold-boot pure-JS JWT
  expiry inspection and single-flight 401 routing, cross-platform SecureStore/Web storage
  adapters with in-memory caching and Promise-chain serialized JSON-array write queues,
  zero-config Expo LAN IP/emulator API URL detection with backend-authoritative error
  envelopes, and wall-clock AppState-resilient countdown & locked action-submit hooks.
compatibility: Expo SDK 50+ / React Native / TypeScript / expo-secure-store / expo-constants
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Expo Mobile Auth, MPIN & Resilience (`expo-mobile-auth-mpin-and-resilience`)

A production-tested foundation for building resilient **Expo / React Native** mobile applications that survive cold boots, background suspension, concurrent 401 bursts, race-prone local storage writes, and multi-device LAN/emulator networking without brittle workarounds.

---

## When to Use This Skill

- Designing or refactoring mobile authentication with **MPIN / PIN lock screens** and short-lived access tokens + long-lived refresh tokens.
- Preventing **cold-boot flashes** or stale authenticated screens when a persisted JWT has already expired while the app was closed.
- Eliminating **duplicate 401 logout toasts, navigation resets, and storage clears** when multiple concurrent API calls fail with HTTP 401.
- Decoding JWT `exp` claims in React Native / Hermes **without Node.js `Buffer` polyfills**.
- Building a **cross-platform `expo-secure-store` + Web `localStorage` adapter** with in-memory caching and race-free concurrent JSON array updates.
- Resolving the local backend URL automatically across **physical devices (Metro LAN IP), Android Emulators (`10.0.2.2`), iOS Simulators, and Web**.
- Fixing **frozen or jittery countdown timers** when iOS/Android backgrounds the app or when server polling returns slightly skewed remaining-seconds values.
- Preventing **double-tap duplicate submissions** on critical mobile actions with locked submit state and validation shake triggers.

---

## Core Invariants & Non-Negotiable Gotchas

1. **4-State Session Machine (`booting | unauthenticated | locked_mpin | authenticated`)**: Never model auth as a boolean `isAuthenticated`. Cold boot must start in `booting`, inspect stored tokens, and route to `locked_mpin` when the access token is missing/expired but a refresh token exists.
2. **Pure-JS Fail-Closed JWT Expiry Check**: React Native / Hermes does not ship Node's `Buffer`. Decode base64url payloads with `globalThis.atob` + `TextDecoder` plus a pure-JS base64 fallback, apply a **30-second clock-skew buffer**, and treat any malformed or `exp`-less token as expired (`return true`).
3. **Single-Flight 401 Handling**: Guard centralized 401 handlers with a ref (`isHandlingUnauthorizedRef`) or module-level `unauthorizedInFlight` Promise so 5 parallel 401 responses trigger exactly one token clear, one toast, and one navigation reset.
4. **Never Share Unserialized Read-Modify-Write Storage Keys**: Concurrent writes to JSON array keys (e.g., read notification IDs, seen tutorial flags) in `SecureStore` or `localStorage` will clobber each other. Chain all mutations through a module-level `Promise` queue and `await` the queue before reads.
5. **Distinguish Timeout Aborts from Caller Aborts**: When forwarding an external `AbortSignal` into a timeout-guarded `AbortController`, track `timedOut = true` in the `setTimeout` callback and always clean up both `clearTimeout` and `signal.removeEventListener('abort', ...)` in `finally`.
6. **Wall-Clock Deadlines + `AppState` Resume + Jitter Tolerance**: Never decrement countdowns with `setInterval(s => s - 1, 1000)`. Store a wall-clock `deadlineMs` ref, compute `Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000))`, re-sync on `AppState` `'active'`, and ignore server polling deltas within `CLOCK_JITTER_TOLERANCE_MS` (`3000ms`).

---

## Progressive Disclosure Reference Architecture

Deep implementation templates, state diagrams, and verification checklists are organized into three modular references:

- [01-mpin-session-jwt-and-401-routing.md](./references/01-mpin-session-jwt-and-401-routing.md): 4-state MPIN session state machine, cold-boot hydration, pure-JS base64url JWT decoder & `isJwtExpired`, dual-path MPIN verification, and single-flight 401 routing.
- [02-storage-adapter-write-queues-and-api-client.md](./references/02-storage-adapter-write-queues-and-api-client.md): Cross-platform `SecureStore` / Web `localStorage` adapter, in-memory token cache, Promise-chain serialized JSON-array write queues, zero-config Expo LAN IP/emulator URL detection, and timeout/401/error-envelope `apiFetch`.
- [03-wall-clock-countdowns-and-action-submit.md](./references/03-wall-clock-countdowns-and-action-submit.md): Wall-clock `AppState`-resilient countdown hooks (`useClaimCountdown`, `useDeadlineCountdown`), `CLOCK_JITTER_TOLERANCE_MS` reconciliation, and the `useActionSubmit` locked submission hook.

---

## Procedural Workflow (5 Phases)

```mermaid
flowchart TD
    P1["Phase 1: Storage Adapter & Serialized Queues"] --> P2["Phase 2: Pure-JS JWT Utility & Env URL Detection"]
    P2 --> P3["Phase 3: Resilient API Client & 401 Hook"]
    P3 --> P4["Phase 4: 4-State Auth & MPIN Session Context"]
    P4 --> P5["Phase 5: Wall-Clock Countdowns & Locked Submit"]
```

### Phase 1: Storage Adapter & Serialized Queues
1. Implement the cross-platform `SecureStore` / Web `localStorage` adapter with safe `try/catch` fallbacks.
2. Add in-memory caches for hot-path auth tokens/profiles and invalidate them synchronously in `clearSession()`.
3. Wrap any JSON-array read-modify-write keys in a Promise-chain write queue (`queue = queue.then(...)`).
4. See [02-storage-adapter-write-queues-and-api-client.md](./references/02-storage-adapter-write-queues-and-api-client.md).

### Phase 2: Pure-JS JWT Utility & Zero-Config Env URL Detection
1. Add `utils/jwt.ts` with `decodeBase64UrlToUtf8` (with `atob` + pure-JS fallback) and `isJwtExpired(token, 30)`.
2. Add `config/env.ts` with `getDetectedApiUrl()` resolving `EXPO_PUBLIC_API_URL` -> Web `localhost` -> Metro `hostUri` LAN IP -> Android `10.0.2.2` -> `localhost`.

### Phase 3: Resilient API Client & Centralized 401 Hook
1. Implement `apiFetch<T>` with `AbortController` timeout + external `AbortSignal` forwarding and `finally` cleanup.
2. Extract backend-authoritative error messages (`data?.message || data?.error || data?.statusMessage`) into a typed `ApiError`.
3. Wire `setUnauthorizedHandler` with single-flight protection (`unauthorizedInFlight` or ref guard) and `skipUnauthorizedHandler` opt-out for auth endpoints.

### Phase 4: 4-State Auth & MPIN Session Context
1. Model `SessionStatus = 'booting' | 'unauthenticated' | 'locked_mpin' | 'authenticated'`.
2. On cold boot, hydrate tokens in parallel, validate `authToken` via `isJwtExpired(storedAuth, 30)`, and route expired sessions with a `refreshToken` to `locked_mpin`.
3. Support dual-path MPIN verification (`preAuthToken` for fresh login vs. `refreshToken` for locked session resume).
4. See [01-mpin-session-jwt-and-401-routing.md](./references/01-mpin-session-jwt-and-401-routing.md).

### Phase 5: Wall-Clock Countdowns & Locked Action Submit
1. Replace any decrementing `setInterval` timers with wall-clock `deadlineMs` + `AppState` `'active'` resume hooks.
2. Guard server-polled deadline updates with `CLOCK_JITTER_TOLERANCE_MS = 3000`.
3. Wrap critical mutation buttons with `useActionSubmit` to prevent double-taps and drive validation shake feedback.
4. See [03-wall-clock-countdowns-and-action-submit.md](./references/03-wall-clock-countdowns-and-action-submit.md).
