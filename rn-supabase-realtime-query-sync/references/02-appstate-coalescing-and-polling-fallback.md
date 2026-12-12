# 02 — AppState Lifecycle, Burst Coalescing & Adaptive Polling Fallback

This reference bridges `RealtimeSignalClient` with **TanStack Query v5** across React Native `AppState` transitions, detailing both end-user (detail-aware) and operator (high-throughput burst) sync hooks, adaptive polling fallback, and dual Realtime + polling redirect listeners.

---

## 1. TanStack Query Client & AppState Focus Manager

### 1.1 End-User App (`queryClient.ts`)
End-user apps benefit from automatic refetch on foreground via `focusManager` plus a **4xx no-retry predicate** (never waste retries on `400`/`401`/`403`/`404` client errors):

```ts
import { AppState, type AppStateStatus, Platform } from 'react-native';
import { QueryClient, focusManager } from '@tanstack/react-query';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      retry: (failureCount, error) => {
        const status = extractStatusCode(error);
        if (status !== null && status >= 400 && status < 500) {
          return false;
        }
        return failureCount < 1;
      },
    },
  },
});

/**
 * Mount once in root _layout.tsx:
 *   useEffect(() => setupQueryFocusManager(), []);
 */
export function setupQueryFocusManager(): () => void {
  if (Platform.OS === 'web') {
    return () => {};
  }

  const onAppStateChange = (status: AppStateStatus) => {
    focusManager.setFocused(status === 'active');
  };

  const subscription = AppState.addEventListener('change', onAppStateChange);
  return () => {
    subscription.remove();
  };
}
```

### 1.2 High-Throughput Operator Dashboard (`operatorQueryClient.ts`)
Operator terminals (POS/counter apps) already explicitly invalidate `orders()` inside their `AppState` resume handler. Setting `refetchOnWindowFocus: false` avoids redundant double-fetches on resume, while a tighter `staleTime` (`4_000ms`) keeps counter lists crisp:

```ts
import { QueryClient } from '@tanstack/react-query';

export const operatorQueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 4_000,
      refetchOnWindowFocus: false,
    },
  },
});
```

---

## 2. End-User Sync Hook: Initial-Join Coalescing & Alias <-> UUID Resolution

When a customer opens a detail screen by human-readable alias (e.g., `ticketCode: "TKT-1042"`) instead of canonical UUID (`orderId`), a Realtime signal carrying only `orderId` (or both) must still invalidate the active detail cache. Additionally, on cold launch the list query and WebSocket subscribe finish within milliseconds of each other—coalescing initial-join invalidation within a `2000ms` window prevents a duplicate cold-start fetch.

```ts
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus, Platform } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import {
  RealtimeSignalClient,
  type RealtimeConnectionStatus,
  type RealtimeEntitySignal,
} from '../services/realtimeSignalClient';
import { userQueryKeys } from '../query/queryClient';

const INITIAL_JOIN_COALESCE_WINDOW_MS = 2000;

interface UseEntityRealtimeSyncParams {
  readonly authToken: string | null;
  readonly isAuthenticated: boolean;
  readonly selectedIdOrAlias: string | null;
  readonly items: readonly { readonly id: string; readonly ticketCode?: string | null }[];
  readonly onUnauthorized: () => Promise<void> | void;
  readonly onSignal?: (signal: RealtimeEntitySignal) => void;
}

export function useEntityRealtimeSync({
  authToken,
  isAuthenticated,
  selectedIdOrAlias,
  items,
  onUnauthorized,
  onSignal,
}: UseEntityRealtimeSyncParams) {
  const queryClient = useQueryClient();
  const [realtimeStatus, setRealtimeStatus] =
    useState<RealtimeConnectionStatus>('disconnected');

  // Ref mirrors keep the Realtime client mounted across state/prop changes
  const authTokenRef = useRef<string | null>(authToken);
  const selectedIdRef = useRef<string | null>(selectedIdOrAlias);
  const onUnauthorizedRef = useRef(onUnauthorized);
  const onSignalRef = useRef(onSignal);
  const aliasToIdMapRef = useRef<Map<string, string>>(new Map());
  const clientRef = useRef<RealtimeSignalClient | null>(null);

  useEffect(() => { authTokenRef.current = authToken; }, [authToken]);
  useEffect(() => { selectedIdRef.current = selectedIdOrAlias; }, [selectedIdOrAlias]);
  useEffect(() => { onUnauthorizedRef.current = onUnauthorized; }, [onUnauthorized]);
  useEffect(() => { onSignalRef.current = onSignal; }, [onSignal]);

  // 1. Warm alias -> canonical UUID map from list data
  useEffect(() => {
    for (const item of items) {
      if (item.ticketCode && item.id) {
        aliasToIdMapRef.current.set(item.ticketCode, item.id);
      }
    }
  }, [items]);

  // 2. Also hydrate map from any active detail cache opened by alias
  const syncAliasMapFromDetailCache = useCallback(
    (idOrAlias: string | null) => {
      if (!idOrAlias) return;
      const cached = queryClient.getQueryData<{ id?: string; ticketCode?: string }>(
        userQueryKeys.orderDetail(idOrAlias)
      );
      if (cached?.ticketCode && cached?.id) {
        aliasToIdMapRef.current.set(cached.ticketCode, cached.id);
      }
    },
    [queryClient]
  );

  const invalidateOrderQueries = useCallback(
    (signal?: RealtimeEntitySignal) => {
      void queryClient.invalidateQueries({ queryKey: userQueryKeys.orders() });

      const activeIdOrAlias = selectedIdRef.current;
      syncAliasMapFromDetailCache(activeIdOrAlias);

      if (signal) {
        if (signal.ticketCode && signal.orderId) {
          aliasToIdMapRef.current.set(signal.ticketCode, signal.orderId);
        }

        void queryClient.invalidateQueries({
          queryKey: userQueryKeys.orderDetail(signal.orderId),
        });
        if (signal.ticketCode) {
          void queryClient.invalidateQueries({
            queryKey: userQueryKeys.orderDetail(signal.ticketCode),
          });
        }

        // If the active detail screen used an alias or UUID, invalidate its exact key
        if (activeIdOrAlias) {
          const mappedCanonical = aliasToIdMapRef.current.get(activeIdOrAlias);
          if (
            activeIdOrAlias === signal.orderId ||
            activeIdOrAlias === signal.ticketCode ||
            mappedCanonical === signal.orderId
          ) {
            void queryClient.invalidateQueries({
              queryKey: userQueryKeys.orderDetail(activeIdOrAlias),
            });
          }
        }
        return;
      }

      if (activeIdOrAlias) {
        void queryClient.invalidateQueries({
          queryKey: userQueryKeys.orderDetail(activeIdOrAlias),
        });
      }
    },
    [queryClient, syncAliasMapFromDetailCache]
  );

  const invalidateOrdersListCoalesced = useCallback(() => {
    const state = queryClient.getQueryState(userQueryKeys.ordersList());
    const lastUpdatedAt = state?.dataUpdatedAt ?? 0;
    if (Date.now() - lastUpdatedAt < INITIAL_JOIN_COALESCE_WINDOW_MS) {
      return;
    }
    void queryClient.invalidateQueries({ queryKey: userQueryKeys.orders() });
  }, [queryClient]);

  // Instantiate standalone client once per QueryClient
  useEffect(() => {
    const client = new RealtimeSignalClient({
      supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL,
      supabaseAnonKey: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY,
      getAuthToken: () => authTokenRef.current,
      mintRealtimeToken: (token) => realtimeApi.mintToken(token),
      getErrorStatusCode: extractStatusCode,
      onUnauthorized: () => onUnauthorizedRef.current(),
      onSignal: (signal) => {
        invalidateOrderQueries(signal);
        onSignalRef.current?.(signal);
      },
      onSubscribed: ({ isRejoin }) => {
        if (isRejoin) {
          // Always reconcile after a socket drop or error
          invalidateOrderQueries();
          return;
        }
        invalidateOrdersListCoalesced();
      },
      onStatusChange: setRealtimeStatus,
    });

    clientRef.current = client;
    return () => {
      client.stopAndResetSession();
      clientRef.current = null;
    };
  }, [invalidateOrderQueries, invalidateOrdersListCoalesced]);

  // Auth lifecycle gate: start on login, full teardown + map clear on lock/logout
  useEffect(() => {
    const client = clientRef.current;
    if (!client) return;

    if (isAuthenticated && authToken) {
      client.start();
    } else {
      aliasToIdMapRef.current.clear();
      client.stopAndResetSession();
    }
  }, [isAuthenticated, authToken]);

  // AppState foreground/background lifecycle
  useEffect(() => {
    if (Platform.OS === 'web') return;

    const handleAppStateChange = (nextState: AppStateStatus) => {
      const client = clientRef.current;
      if (!client) return;

      if (nextState === 'active') {
        if (authTokenRef.current) {
          client.handleForegroundResume();
          invalidateOrderQueries();
        }
      } else if (nextState === 'background' || nextState === 'inactive') {
        client.handleBackground();
      }
    };

    const sub = AppState.addEventListener('change', handleAppStateChange);
    return () => sub.remove();
  }, [invalidateOrderQueries]);

  return {
    realtimeStatus,
    isRealtimeSubscribed: realtimeStatus === 'subscribed',
    invalidateOrdersListCoalesced,
  };
}
```

---

## 3. High-Throughput Operator Sync Hook: 300ms Burst Coalescing

On shared operator channels (e.g., `staff:orders`), batch jobs, webhooks, or concurrent terminal operators can emit 5–20 signals within a few hundred milliseconds. Invalidating TanStack Query on every single event causes overlapping refetch storms.

Buffer incoming IDs in a `Set<string>` under a single **300ms trailing timer**, and guard `AppState` with an edge-triggered `wasActive` check so iOS `active -> inactive -> background` transitions only tear down once:

```ts
import { useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import {
  RealtimeSignalClient,
  type RealtimeConnectionStatus,
  type RealtimeEntitySignal,
} from '../services/realtimeSignalClient';
import { operatorQueryKeys } from '../query/operatorQueryClient';

const SIGNAL_COALESCE_MS = 300;

export function useOperatorRealtimeSync(
  token: string | null,
  logout: () => Promise<void> | void
) {
  const queryClient = useQueryClient();
  const [realtimeStatus, setRealtimeStatus] =
    useState<RealtimeConnectionStatus>('disconnected');

  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;

  const logoutRef = useRef(logout);
  logoutRef.current = logout;

  const clientRef = useRef<RealtimeSignalClient | null>(null);
  const pendingIdsRef = useRef<Set<string>>(new Set());
  const coalesceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const flushInvalidations = () => {
      coalesceTimerRef.current = null;
      const entityIds = Array.from(pendingIdsRef.current);
      pendingIdsRef.current.clear();

      void queryClient.invalidateQueries({ queryKey: operatorQueryKeys.orders() });
      for (const id of entityIds) {
        void queryClient.invalidateQueries({ queryKey: operatorQueryKeys.detail(id) });
      }
    };

    const scheduleInvalidation = (signal: RealtimeEntitySignal) => {
      if (signal.orderId) {
        pendingIdsRef.current.add(signal.orderId);
      }
      if (coalesceTimerRef.current) {
        return; // Already armed; accumulate into current 300ms window
      }
      coalesceTimerRef.current = setTimeout(flushInvalidations, SIGNAL_COALESCE_MS);
    };

    const client = new RealtimeSignalClient({
      supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL,
      supabaseAnonKey: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY,
      getAuthToken: () => tokenRef.current,
      mintRealtimeToken: (t) => operatorRealtimeApi.mintToken(t),
      getErrorStatusCode: extractStatusCode,
      onUnauthorized: () => { void logoutRef.current(); },
      onSignal: scheduleInvalidation,
      onSubscribed: ({ isRejoin }) => {
        if (isRejoin) {
          void queryClient.invalidateQueries({ queryKey: operatorQueryKeys.orders() });
        }
      },
      onStatusChange: setRealtimeStatus,
    });

    clientRef.current = client;
    if (tokenRef.current) {
      client.start();
    }

    // Edge-triggered AppState listener avoids double-teardown on inactive -> background
    let previousState: string = AppState.currentState ?? 'active';
    const subscription = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      const wasActive = previousState === 'active';
      previousState = nextState;

      if (nextState === 'active' && !wasActive) {
        if (tokenRef.current) {
          client.handleForegroundResume();
          void queryClient.invalidateQueries({ queryKey: operatorQueryKeys.orders() });
        }
      } else if (nextState !== 'active' && wasActive) {
        client.handleBackground();
      }
    });

    return () => {
      subscription.remove();
      if (coalesceTimerRef.current) {
        clearTimeout(coalesceTimerRef.current);
        coalesceTimerRef.current = null;
      }
      pendingIdsRef.current.clear();
      client.stopAndResetSession();
      clientRef.current = null;
    };
  }, [queryClient]);

  useEffect(() => {
    const client = clientRef.current;
    if (!client) return;

    if (token) {
      client.start();
    } else {
      client.stopAndResetSession();
    }
  }, [token]);

  return {
    realtimeStatus,
    isRealtimeSubscribed: realtimeStatus === 'subscribed',
  };
}
```

---

## 4. Adaptive Polling Fallback (Zero Idle Polling When Subscribed)

Pass `isRealtimeSubscribed` into list and detail hooks so polling automatically shuts off while the WebSocket is healthy and resumes with error-backoff protection whenever the socket disconnects or degrades to `503`:

```ts
const pollingInterval = isRealtimeSubscribed ? false : BASE_POLLING_INTERVAL_MS;

const resolveRefetchInterval = useCallback(
  (query: { state: { status: string } }) => {
    if (pollingInterval === false) return false;
    return query.state.status === 'error'
      ? Math.max(pollingInterval, 15_000)
      : pollingInterval;
  },
  [pollingInterval]
);
```

| Realtime Status | `isRealtimeSubscribed` | Query Status | Effective `refetchInterval` |
|---|---|---|---|
| `subscribed` | `true` | `success` or `error` | `false` (zero polling) |
| `connecting` / `reconnecting` / `disconnected` / `disabled_503` | `false` | `success` | `BASE_POLLING_INTERVAL_MS` (e.g., `5_000ms`) |
| `connecting` / `reconnecting` / `disconnected` / `disabled_503` | `false` | `error` | `Math.max(BASE_POLLING_INTERVAL_MS, 15_000)` |

---

## 5. Dual Realtime Signal + Polling Fallback Screen Redirect

Time-sensitive handoff screens (such as a QR pass waiting to be scanned by staff or a payment verification screen) require instant redirection on status change—even when Realtime is temporarily unavailable.

### 5.1 Provider Signal Fan-Out (`Set<Listener>`)
Mount `useEntityRealtimeSync` once in a top-level provider and expose an isolated pub/sub fan-out so child screens can react to raw signals without opening extra sockets:

```ts
const signalListenersRef = useRef<Set<(signal: RealtimeEntitySignal) => void>>(new Set());

const handleSignal = useCallback((signal: RealtimeEntitySignal) => {
  signalListenersRef.current.forEach((listener) => {
    try {
      listener(signal);
    } catch (err) {
      console.warn('[Realtime] Signal listener error:', err);
    }
  });
}, []);

const subscribeToSignals = useCallback(
  (listener: (signal: RealtimeEntitySignal) => void) => {
    signalListenersRef.current.add(listener);
    return () => {
      signalListenersRef.current.delete(listener);
    };
  },
  []
);
```

### 5.2 Screen Detail Query + Dual-Trigger Redirect Hook
On the handoff screen, wire the detail query to poll rapidly **only when Realtime is not subscribed**:
```ts
export const HANDOFF_FALLBACK_POLL_INTERVAL_MS = 3000;

const { data: detail, refetch } = useEntityDetailQuery(authToken, selectedId, {
  refetchInterval: isRealtimeSubscribed ? false : HANDOFF_FALLBACK_POLL_INTERVAL_MS,
});
```

Then attach the dual-trigger redirect hook with four critical safety guards:
1. **`hasRedirectedRef`**: Guarantees at-most-once navigation even if Realtime and a polling response arrive concurrently.
2. **`isMountedRef`**: Prevents navigation or state updates if the user backs out while `await refetch()` is in flight.
3. **`baselineStatusRef` + `trackedKeyRef`**: Captures the initial status per viewed entity key and absorbs benign hydration transitions (e.g., `PENDING_INITIALIZATION -> PAYMENT_REQUIRED`) and creation echoes (`ORDER_CREATED`).
4. **Stack Pruning (`pruneScreens`)**: Replaces the screen and prunes transient workflow routes (`['qr_screen', 'payment_verification', 'create_order', 'order_details']`) so pressing hardware Back never returns the user to a completed QR/payment screen.

```ts
const PRUNE_ON_UPDATE_SCREENS = [
  'qr_screen',
  'payment_verification',
  'create_order',
  'order_details',
] as const;

export function useLiveTransitionRedirect({
  orderId,
  ticketCode,
  currentStatus,
  refetchDetail,
  subscribeToSignals,
  replaceScreen,
  showToast,
}: UseLiveTransitionRedirectParams) {
  const queryClient = useQueryClient();
  const [isUpdating, setIsUpdating] = useState(false);

  const isMountedRef = useRef(true);
  const hasRedirectedRef = useRef(false);
  const baselineStatusRef = useRef<string | undefined>(undefined);
  const trackedKeyRef = useRef('');
  const refetchRef = useRef(refetchDetail);

  useEffect(() => { refetchRef.current = refetchDetail; }, [refetchDetail]);
  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  const redirectToDetail = useCallback(
    async (opts: {
      nextStatus?: string;
      resolvedOrderId?: string | null;
      resolvedTicketCode?: string | null;
      shouldRefetch: boolean;
    }) => {
      if (hasRedirectedRef.current) return;
      hasRedirectedRef.current = true;

      if (opts.shouldRefetch) {
        if (opts.nextStatus && opts.nextStatus !== 'CANCELLED') {
          setIsUpdating(true);
        }
        try {
          await refetchRef.current();
        } catch {
          // Proceed to detail screen even if immediate refetch fails
        }
      }

      void queryClient.invalidateQueries({ queryKey: userQueryKeys.orders() });
      if (!isMountedRef.current) return;

      showToast(getTransitionToast(opts.nextStatus));
      replaceScreen('order_details', {
        orderId: opts.resolvedOrderId || orderId,
        ticketCode: opts.resolvedTicketCode || ticketCode || null,
        pruneScreens: PRUNE_ON_UPDATE_SCREENS,
      });
    },
    [orderId, ticketCode, queryClient, showToast, replaceScreen]
  );

  // Path A (Fallback): Detect status changes from TanStack Query polling/cache
  const activeKey = orderId || ticketCode || '';
  useEffect(() => {
    if (trackedKeyRef.current !== activeKey) {
      trackedKeyRef.current = activeKey;
      hasRedirectedRef.current = false;
      baselineStatusRef.current = currentStatus;
      return;
    }

    if (hasRedirectedRef.current || !currentStatus) return;

    const baseline = baselineStatusRef.current;
    if (!baseline) {
      baselineStatusRef.current = currentStatus;
      return;
    }

    // Absorb stale init-to-initial-state hydration without false redirect
    if (baseline === 'PENDING_INITIALIZATION' && currentStatus === 'PAYMENT_REQUIRED') {
      baselineStatusRef.current = currentStatus;
      return;
    }

    if (currentStatus !== baseline) {
      void redirectToDetail({ nextStatus: currentStatus, shouldRefetch: false });
    }
  }, [activeKey, currentStatus, redirectToDetail]);

  // Path B (Primary): Instant redirect on matching Supabase Realtime broadcast
  useEffect(() => {
    const matchIds = new Set([orderId, ticketCode].filter((v): v is string => Boolean(v)));
    if (matchIds.size === 0) return;

    return subscribeToSignals((signal) => {
      if (hasRedirectedRef.current) return;
      if (signal.event === 'ORDER_CREATED') return;

      const matches =
        matchIds.has(signal.orderId) ||
        Boolean(signal.ticketCode && matchIds.has(signal.ticketCode));
      if (!matches) return;

      if (baselineStatusRef.current && signal.status === baselineStatusRef.current) {
        return;
      }

      if (
        signal.status === 'PAYMENT_REQUIRED' &&
        (!baselineStatusRef.current || baselineStatusRef.current === 'PENDING_INITIALIZATION')
      ) {
        baselineStatusRef.current = 'PAYMENT_REQUIRED';
        return;
      }

      void redirectToDetail({
        nextStatus: signal.status,
        resolvedOrderId: signal.orderId,
        resolvedTicketCode: signal.ticketCode,
        shouldRefetch: true,
      });
    });
  }, [orderId, ticketCode, subscribeToSignals, redirectToDetail]);

  return { isUpdating };
}
```
