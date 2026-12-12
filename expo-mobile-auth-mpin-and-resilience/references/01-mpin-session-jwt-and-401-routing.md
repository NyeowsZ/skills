# 01 — 4-State MPIN Session Machine, Pure-JS JWT Check & Single-Flight 401 Routing

## 1. The 4-State Session State Machine

A boolean `isAuthenticated` flag breaks down on mobile apps that support PIN/MPIN quick unlock. Modeling session state explicitly prevents login-screen flashes on cold boot and cleanly separates "locked with refresh token" from "fully signed out".

```mermaid
stateDiagram-v2
    [*] --> booting
    booting --> authenticated: valid authToken (!isJwtExpired)
    booting --> locked_mpin: missing/expired authToken + refreshToken exists
    booting --> unauthenticated: no valid authToken & no refreshToken

    unauthenticated --> authenticated: login + MPIN create/verify
    locked_mpin --> authenticated: verifyMpin via refreshToken
    locked_mpin --> unauthenticated: switchAccount / refreshToken missing

    authenticated --> locked_mpin: HTTP 401 + refreshToken exists
    authenticated --> unauthenticated: HTTP 401 (no refreshToken) / signOut / deleteAccount
```

```ts
export type SessionStatus = 'booting' | 'unauthenticated' | 'locked_mpin' | 'authenticated';
```

| State | UI Route | Tokens Present |
| :--- | :--- | :--- |
| `booting` | Splash / loading gate | Hydrating from `SecureStore` / `localStorage` |
| `unauthenticated` | Login / Register (or resumed registration draft) | None (or `preAuthToken` mid-login) |
| `locked_mpin` | MPIN unlock screen | `refreshToken` only (`authToken` cleared) |
| `authenticated` | Main app (`home`) | Valid `authToken` (+ optional `refreshToken`) |

---

## 2. Pure-JS Base64url JWT Expiry Inspection (`utils/jwt.ts`)

React Native (Hermes / JSC) does **not** include Node's `Buffer`. Use `globalThis.atob` + `TextDecoder` when available, with a pure-JS base64 decoder fallback. Always fail closed (`return true`) on missing, malformed, or `exp`-less tokens, and apply a **30-second clock-skew buffer** so near-expired tokens are treated as expired before firing a doomed API request.

```ts
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeBase64UrlToUtf8(input: string): string | null {
  try {
    const base64 = input.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);

    if (typeof globalThis.atob === 'function') {
      const binary = globalThis.atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      if (typeof TextDecoder !== 'undefined') {
        return new TextDecoder().decode(bytes);
      }
      return binary;
    }

    // Pure-JS fallback if atob is unavailable
    let output = '';
    for (let i = 0; i < padded.length; i += 4) {
      const c1 = BASE64_CHARS.indexOf(padded[i]);
      const c2 = BASE64_CHARS.indexOf(padded[i + 1]);
      const c3 = padded[i + 2] === '=' ? -1 : BASE64_CHARS.indexOf(padded[i + 2]);
      const c4 = padded[i + 3] === '=' ? -1 : BASE64_CHARS.indexOf(padded[i + 3]);

      if (c1 < 0 || c2 < 0) return null;
      output += String.fromCharCode((c1 << 2) | (c2 >> 4));
      if (c3 >= 0) {
        output += String.fromCharCode(((c2 & 15) << 4) | (c3 >> 2));
      }
      if (c4 >= 0) {
        output += String.fromCharCode(((c3 & 3) << 6) | c4);
      }
    }
    return output;
  } catch {
    return null;
  }
}

/**
 * Checks whether a JWT is expired (or malformed) using its `exp` claim.
 * Applies a small clock-skew buffer so near-expired tokens are treated as expired.
 */
export function isJwtExpired(token: string | null | undefined, skewSeconds: number = 30): boolean {
  if (!token || typeof token !== 'string') return true;

  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return true;

  const decoded = decodeBase64UrlToUtf8(parts[1]);
  if (!decoded) return true;

  try {
    const payload = JSON.parse(decoded) as { exp?: unknown };
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return true;
    }
    return payload.exp * 1000 <= Date.now() + skewSeconds * 1000;
  } catch {
    return true;
  }
}
```

---

## 3. Cold-Boot Hydration Pattern

Hydrate all session keys concurrently with `Promise.all` inside a mount `useEffect`. If `storedAuth` is expired, **immediately delete it** from storage so subsequent reads never pick it up, then branch on `storedRefresh`:

```ts
useEffect(() => {
  let isMounted = true;

  const initStorage = async () => {
    try {
      const [storedPreAuth, storedAuth, storedRefresh, storedProfile] = await Promise.all([
        appStorage.getPreAuthToken(),
        appStorage.getAuthToken(),
        appStorage.getRefreshToken(),
        appStorage.getUserProfile(),
      ]);
      if (!isMounted) return;

      if (storedPreAuth) setPreAuthToken(storedPreAuth);
      if (storedProfile) setUser(storedProfile);

      if (storedAuth && !isJwtExpired(storedAuth, 30)) {
        setAuthToken(storedAuth);
        setSessionStatus('authenticated');
        resetNavigationTo('home');
        return;
      }

      if (storedAuth) {
        // Expired access token: wipe it before routing
        await appStorage.clearAuthToken();
      }

      if (storedRefresh) {
        setSessionStatus('locked_mpin');
        resetNavigationTo('mpin_login');
      } else {
        // Optional: resume multi-step registration draft (e.g., pending email OTP)
        const regDraft = await appStorage.getRegistrationDraft();
        if (regDraft && regDraft.currentStep === 3 && regDraft.email.trim().length > 0) {
          resetNavigationTo('register');
        }
        setSessionStatus('unauthenticated');
      }
    } catch {
      if (isMounted) setSessionStatus('unauthenticated');
    }
  };

  initStorage();
  return () => {
    isMounted = false;
  };
}, [resetNavigationTo]);
```

---

## 4. Dual-Path MPIN Verification

The MPIN screen serves two distinct flows:
1. **Fresh Login (`preAuthToken` present)**: User just verified email/password and must complete 2nd-factor MPIN verification (`authApi.verifyMpin`).
2. **Locked Session Resume (`refreshToken` present, no `preAuthToken`)**: Access token expired; user unlocks the app with MPIN (`authApi.refreshToken`).

```ts
const verifyMpin = useCallback(async (mpin: string): Promise<void> => {
  const activePreAuth = preAuthToken || (await appStorage.getPreAuthToken());

  if (activePreAuth) {
    const res = await authApi.verifyMpin({ preAuthToken: activePreAuth, mpin });
    setAuthToken(res.authToken);
    setSessionStatus('authenticated');
    if (res.user) setUser(res.user);
    setPreAuthToken(null);
    showToast(res.statusMessage || 'Signed in successfully.');
    setActiveScreen('home');
    return;
  }

  const storedRefresh = await appStorage.getRefreshToken();
  if (storedRefresh) {
    const res = await authApi.refreshToken({ refreshToken: storedRefresh, mpin });
    setAuthToken(res.authToken);
    setSessionStatus('authenticated');
    showToast(res.statusMessage || 'Session resumed.');
    setActiveScreen('home');
    return;
  }

  showToast('Session expired. Please sign in again.');
  setSessionStatus('unauthenticated');
  setActiveScreen('login');
  throw new Error('SESSION_EXPIRED');
}, [preAuthToken, showToast, setActiveScreen]);
```

---

## 5. Single-Flight 401 Routing

When a screen mounts and fires 3–5 parallel queries after a token expires, all of them return HTTP 401 simultaneously. Without single-flight deduplication, the app fires multiple toasts, duplicate navigation resets, and racing storage clears.

### Pattern A: React Ref Guard (inside `AuthSessionProvider`)

```ts
const isHandlingUnauthorizedRef = useRef<boolean>(false);

const handleUnauthorized = useCallback(async () => {
  if (isHandlingUnauthorizedRef.current) return;
  isHandlingUnauthorizedRef.current = true;
  try {
    await appStorage.clearAuthToken();
    setAuthToken(null);
    const refresh = await appStorage.getRefreshToken();
    if (refresh) {
      setSessionStatus('locked_mpin');
      showToast('Session expired. Enter your MPIN to continue.');
      resetNavigationTo('mpin_login');
    } else {
      queryClient.clear();
      setUser(null);
      setSessionStatus('unauthenticated');
      resetNavigationTo('login');
    }
  } finally {
    isHandlingUnauthorizedRef.current = false;
  }
}, [queryClient, showToast, resetNavigationTo]);

useEffect(() => {
  setUnauthorizedHandler(handleUnauthorized);
  return () => setUnauthorizedHandler(null);
}, [handleUnauthorized]);
```

### Pattern B: Module-Level Promise Deduplication (inside `apiClient.ts`)

For simpler single-token apps (e.g., staff/admin apps without MPIN), deduplicate directly in the HTTP client so all concurrent callers `await` the same teardown Promise:

```ts
let unauthorizedHandler: (() => void | Promise<void>) | null = null;
let unauthorizedInFlight: Promise<void> | null = null;

export function setUnauthorizedHandler(handler: (() => void | Promise<void>) | null): void {
  unauthorizedHandler = handler;
}

async function handleUnauthorized(): Promise<void> {
  if (unauthorizedInFlight) {
    await unauthorizedInFlight;
    return;
  }
  unauthorizedInFlight = (async () => {
    try {
      await appStorage.clearSession();
      if (unauthorizedHandler) {
        await unauthorizedHandler();
      }
    } finally {
      unauthorizedInFlight = null;
    }
  })();
  await unauthorizedInFlight;
}
```

---

## 6. Clean Session Teardown (`resetSessionState`)

Centralize sign-out, account switching, and post-deletion cleanup into one helper. Support `skipRemotePushDelete` for account deletion (where the backend already purged the user and a remote FCM delete call would 401):

```ts
const resetSessionState = useCallback(
  async (options?: { skipRemotePushDelete?: boolean }) => {
    if (authToken && !options?.skipRemotePushDelete) {
      try {
        await notificationApi.deleteToken(authToken);
      } catch (e) {
        console.warn('[Push] Token cleanup warning:', e);
      }
    }
    await appStorage.clearAllTokens();
    queryClient.clear();
    setPreAuthToken(null);
    setAuthToken(null);
    setUser(null);
    setSessionStatus('unauthenticated');
    clearDrafts();
    resetNavigationState();
  },
  [authToken, queryClient, clearDrafts, resetNavigationState]
);
```

---

## 7. Verification Checklist

- [ ] Cold boot with an expired `authToken` + valid `refreshToken` clears `authToken` and lands directly on `locked_mpin` without flashing `home` or `login`.
- [ ] Cold boot with a malformed JWT string fails closed (`isJwtExpired === true`) without throwing an unhandled exception.
- [ ] Firing 3 concurrent authenticated requests with an expired token triggers `handleUnauthorized` exactly once.
- [ ] Unmounting `AuthSessionProvider` resets `setUnauthorizedHandler(null)` so stale closures are never invoked.
- [ ] Signing out clears TanStack Query cache (`queryClient.clear()`), all stored tokens, and local drafts.
