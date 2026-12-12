# 02 — Cross-Platform Storage Adapter, Serialized Write Queues & Expo LAN API Client

## 1. Cross-Platform `SecureStore` + Web `localStorage` Adapter

`expo-secure-store` throws on Web. Wrap it in a thin adapter that checks `Platform.OS === 'web'` (or `typeof window !== 'undefined' && Boolean(window.localStorage)`) and swallows storage exceptions safely so a locked keychain or private-browsing quota error never crashes the JS thread.

```ts
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';

const isWeb = Platform.OS === 'web';

const storageAdapter = {
  async getItem(key: string): Promise<string | null> {
    try {
      if (isWeb) {
        if (typeof window !== 'undefined' && window.localStorage) {
          return window.localStorage.getItem(key);
        }
        return null;
      }
      return await SecureStore.getItemAsync(key);
    } catch {
      return null;
    }
  },

  async setItem(key: string, value: string): Promise<void> {
    try {
      if (isWeb) {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(key, value);
        }
        return;
      }
      await SecureStore.setItemAsync(key, value);
    } catch {}
  },

  async deleteItem(key: string): Promise<void> {
    try {
      if (isWeb) {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.removeItem(key);
        }
        return;
      }
      await SecureStore.deleteItemAsync(key);
    } catch {}
  },
};
```

---

## 2. In-Memory Read-Through Cache for Hot-Path Auth Keys

Every `SecureStore.getItemAsync` crosses the native bridge and hits iOS Keychain / Android Keystore. For tokens read on every HTTP request, add a module-level in-memory cache and **clear it synchronously** on logout before awaiting disk deletion:

```ts
const AUTH_TOKEN_KEY = 'app_auth_token';
const REFRESH_TOKEN_KEY = 'app_refresh_token';

let memoryAuthToken: string | null = null;
let memoryRefreshToken: string | null = null;

export const tokenStorage = {
  async getAuthToken(): Promise<string | null> {
    if (memoryAuthToken) return memoryAuthToken;
    const stored = await storageAdapter.getItem(AUTH_TOKEN_KEY);
    if (stored) memoryAuthToken = stored;
    return stored;
  },

  async setAuthToken(token: string): Promise<void> {
    memoryAuthToken = token;
    await storageAdapter.setItem(AUTH_TOKEN_KEY, token);
  },

  async clearSession(): Promise<void> {
    // Clear memory synchronously so concurrent requests immediately see null
    memoryAuthToken = null;
    memoryRefreshToken = null;
    await Promise.all([
      storageAdapter.deleteItem(AUTH_TOKEN_KEY),
      storageAdapter.deleteItem(REFRESH_TOKEN_KEY),
    ]);
  },
};
```

---

## 3. Promise-Chain Serialized JSON-Array Write Queues

When multiple UI events concurrently append to a JSON array stored under a single key (e.g., marking notifications read or recording seen onboarding steps), naive `get -> parse -> push -> set` calls race and lose updates.

Serialize all mutations for a key family through a module-level `Promise` chain, and have readers `await` the queue first for read-after-write consistency:

```ts
const READ_NOTIFICATIONS_PREFIX = 'app_v1_read_notifications.';

let readNotificationWriteQueue: Promise<void> = Promise.resolve();

async function loadReadNotificationIds(userId: string): Promise<string[]> {
  const raw = await storageAdapter.getItem(READ_NOTIFICATIONS_PREFIX + userId);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string')
      : [];
  } catch {
    return [];
  }
}

export const notificationReadStorage = {
  async getReadNotificationIds(userId: string): Promise<string[]> {
    await readNotificationWriteQueue;
    return loadReadNotificationIds(userId);
  },

  addReadNotificationIds(userId: string, ids: readonly string[]): Promise<void> {
    readNotificationWriteQueue = readNotificationWriteQueue
      .catch(() => {}) // Prevent a prior failure from poisoning the queue
      .then(async () => {
        const stored = new Set(await loadReadNotificationIds(userId));
        const previousSize = stored.size;
        ids.forEach((id) => stored.add(id));
        if (stored.size > previousSize) {
          await storageAdapter.setItem(
            READ_NOTIFICATIONS_PREFIX + userId,
            JSON.stringify([...stored])
          );
        }
      });
    return readNotificationWriteQueue;
  },
};
```

> **Note**: Skipping `storageAdapter.setItem` when `stored.size === previousSize` avoids unnecessary Keychain/Keystore writes on duplicate marks.

---

## 4. Zero-Config Expo LAN IP & Emulator API URL Detection (`config/env.ts`)

Hardcoding `localhost:3000` breaks on physical phones (where `localhost` is the phone itself) and Android Emulators (where host loopback is `10.0.2.2`). Resolve the base URL dynamically in priority order:

1. Explicit `process.env.EXPO_PUBLIC_API_URL` (trimmed, trailing slashes stripped).
2. `Platform.OS === 'web'` -> `http://localhost:3000`.
3. Native Expo Go / Dev Build -> extract LAN IP from `Constants.expoConfig?.hostUri` (with fallbacks to `manifest2?.extra?.expoClient?.hostUri` and `manifest?.debuggerHost`), ignoring `localhost` / `127.0.0.1`.
4. `Platform.OS === 'android'` -> `http://10.0.2.2:3000`.
5. Fallback -> `http://localhost:3000` (iOS Simulator / dev).

```ts
import Constants from 'expo-constants';
import { Platform } from 'react-native';

export function getDetectedApiUrl(defaultPort: number = 3000): string {
  if (process.env.EXPO_PUBLIC_API_URL) {
    return process.env.EXPO_PUBLIC_API_URL.trim().replace(/\/+$/, '');
  }

  if (Platform.OS === 'web') {
    return `http://localhost:${defaultPort}`;
  }

  try {
    const hostUri =
      Constants.expoConfig?.hostUri ||
      (Constants as any).manifest2?.extra?.expoClient?.hostUri ||
      (Constants as any).manifest?.debuggerHost;

    if (hostUri) {
      const ip = hostUri.split(':')[0];
      if (ip && ip !== 'localhost' && ip !== '127.0.0.1') {
        return `http://${ip}:${defaultPort}`;
      }
    }
  } catch {}

  if (Platform.OS === 'android') {
    return `http://10.0.2.2:${defaultPort}`;
  }

  return `http://localhost:${defaultPort}`;
}
```

---

## 5. Resilient `apiFetch` Transport (`services/apiClient.ts`)

Combines:
- **Timeout + External `AbortSignal` Forwarding**: Distinguishes internal timeout aborts (`timedOut && !signal?.aborted`) from caller-initiated cancellations (e.g., TanStack Query unmount cancellation), and removes listeners in `finally`.
- **Backend-Authoritative Error Envelope**: Extracts `data?.message || data?.error || data?.statusMessage` into a typed `ApiError` so UI banners always display the exact server reason.
- **Centralized 401 Dispatch**: Fires the registered `unauthorizedHandler` only when `statusCode === 401`, the request carried an auth token, and `skipUnauthorizedHandler` is not set.

```ts
import { getDetectedApiUrl } from '../config/env';

const DEFAULT_TIMEOUT_MS = 10_000;

export class ApiError extends Error {
  readonly statusCode: number;
  readonly error: string;
  readonly isNetworkError: boolean;
  readonly data?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode: number = 500,
    error: string = 'ApiError',
    isNetworkError: boolean = false,
    data?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.error = error;
    this.isNetworkError = isNetworkError;
    this.data = data;
  }
}

export type ApiFetchOptions = RequestInit & {
  readonly token?: string | null;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly skipUnauthorizedHandler?: boolean;
};

type UnauthorizedHandler = () => void | Promise<void>;
let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

export async function apiFetch<T>(
  endpoint: string,
  options: ApiFetchOptions = {}
): Promise<T> {
  const {
    token,
    baseUrl = getDetectedApiUrl(),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    skipUnauthorizedHandler = false,
    signal,
    headers: customHeaders,
    ...rest
  } = options;

  const url = `${baseUrl}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((customHeaders as Record<string, string>) || {}),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onExternalAbort);
    }
  }

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetch(url, {
      ...rest,
      headers,
      signal: controller.signal,
    });

    const data = await response.json().catch(() => null);

    if (response.ok) {
      return data as T;
    }

    const message =
      data?.message ||
      data?.error ||
      data?.statusMessage ||
      `Request failed with status ${response.status}`;
    const errorType = data?.error || 'ApiError';
    const statusCode = data?.statusCode || response.status;

    if (statusCode === 401 && token && unauthorizedHandler && !skipUnauthorizedHandler) {
      Promise.resolve(unauthorizedHandler()).catch(() => {});
    }

    throw new ApiError(
      message,
      statusCode,
      errorType,
      false,
      data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined
    );
  } catch (err: any) {
    if (err instanceof ApiError) throw err;
    if (err?.name === 'AbortError') {
      if (timedOut && !signal?.aborted) {
        throw new ApiError('Connection timed out. Unable to reach server.', 0, 'NetworkError', true);
      }
      throw err; // Preserve caller-initiated abort for TanStack Query
    }
    throw new ApiError('Network error: Unable to reach server.', 0, 'NetworkError', true);
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
```

---

## 6. Verification Checklist

- [ ] Storage reads/writes work identically on iOS/Android (`SecureStore`) and Web (`localStorage`).
- [ ] Calling `addReadNotificationIds` 5 times concurrently persists all 5 IDs with zero lost writes.
- [ ] `getDetectedApiUrl()` resolves to `EXPO_PUBLIC_API_URL` in production, LAN IP on physical Expo Go, and `10.0.2.2` on Android Emulator.
- [ ] Caller-initiated `AbortController.abort()` rethrows `AbortError` instead of misreporting a timeout.
- [ ] Timeout expiry throws `ApiError` with `isNetworkError: true` and cleans up `timeoutId` and `signal` listeners.
