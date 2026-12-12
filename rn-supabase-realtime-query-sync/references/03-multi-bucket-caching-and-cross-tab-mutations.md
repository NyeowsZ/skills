# 03 — Multi-Bucket Query Caching, Instant Cross-Tab Mutations & Verification

This reference covers high-throughput tabbed list architecture in TanStack Query v5: single-request multi-bucket page-1 caching (`forEach=true`), isolated pagination (`currentPage > 1`) and debounced search queries, instant cross-tab `setQueryData` transitions on mutations, and a production verification & troubleshooting matrix.

---

## 1. Hierarchical Query Key Factory

Design keys so a single prefix invalidation (`orders()`) refreshes all active list views when Realtime signals arrive, while targeted mutations and page queries stay strictly isolated:

```ts
export const STATUS_TABS = [
  'all',
  'ready',
  'active',
  'unpaid',
  'claimed',
  'cancelled',
  'refunded',
] as const;

export type StatusTab = (typeof STATUS_TABS)[number];

export function getStatusForTab(tab: StatusTab): OrderStatus | undefined {
  switch (tab) {
    case 'ready':     return 'READY_TO_CLAIM';
    case 'active':    return 'AWAITING_PARCEL';
    case 'unpaid':    return 'PAYMENT_REQUIRED';
    case 'claimed':   return 'CLAIMED';
    case 'cancelled': return 'CANCELLED';
    case 'refunded':  return 'REFUNDED';
    case 'all':
    default:          return undefined;
  }
}

export const operatorQueryKeys = {
  all: ['operator'] as const,
  orders: () => [...operatorQueryKeys.all, 'orders'] as const,
  forEachPage1: () => [...operatorQueryKeys.orders(), 'forEach', 1] as const,
  tab: (tab: StatusTab, page = 1) =>
    [...operatorQueryKeys.orders(), 'tab', tab, page] as const,
  search: (query: string, page = 1) =>
    [...operatorQueryKeys.orders(), 'search', query, page] as const,
  detail: (orderId: string) =>
    [...operatorQueryKeys.orders(), 'detail', orderId] as const,
};
```

---

## 2. Three-Tier Query Topology (Page-1 Multi-Bucket + Isolated Paging + Isolated Search)

Fetching each status tab separately causes waterfall spinners on every tab press and stale badge counts. Conversely, storing page 2+ or search results in the same query key as page 1 causes pagination races when users tap tabs rapidly.

Split list reads into three isolated `useQuery` hooks under the shared `orders()` prefix:

```mermaid
flowchart LR
    Q1["forEachPage1Query (key: orders/forEach/1)"] -->|"page === 1 & not searching"| UI["Active Tab List + Badge Counts"]
    Q2["pagedTabQuery (key: orders/tab/tab/page)"] -->|"page > 1 & not searching"| UI
    Q3["searchQueryResult (key: orders/search/debounced/page)"] -->|"searching"| UI
```

```ts
export interface OrdersPageData {
  orders: OrderItem[];
  pagination: {
    totalCount: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
  statusCounts?: Partial<Record<OrderStatus, number>>;
}

const ITEMS_PER_PAGE = 20;

export function useTabbedOrders(
  activeTab: StatusTab,
  currentPage: number,
  searchQuery: string,
  token: string | undefined,
  isRealtimeSubscribed = false
) {
  const queryClient = useQueryClient();
  const [debouncedSearch, setDebouncedSearch] = useState(searchQuery.trim());
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Instant clear when emptied; 300ms debounce while typing
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(trimmed), 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const isSearching = debouncedSearch.length > 0;

  // Adaptive polling: disabled when Realtime subscribed; 15s floor on error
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

  // Tier 1: Single forEach=true fetch populates page 1 of every status bucket + badge counts
  const forEachPage1Query = useQuery<OrdersPageData>({
    queryKey: operatorQueryKeys.forEachPage1(),
    queryFn: ({ signal }) =>
      api.getOrders({ limit: ITEMS_PER_PAGE, offset: 0, forEach: true, token, signal }),
    enabled: !!token,
    refetchInterval: !isSearching && currentPage === 1 ? resolveRefetchInterval : false,
  });

  // Tier 2: Isolated pagination query (page > 1) prevents page-1/page-2 race conditions
  const pagedTabQuery = useQuery<OrdersPageData>({
    queryKey: operatorQueryKeys.tab(activeTab, currentPage),
    queryFn: ({ signal }) =>
      api.getOrders({
        status: getStatusForTab(activeTab),
        limit: ITEMS_PER_PAGE,
        offset: (currentPage - 1) * ITEMS_PER_PAGE,
        token,
        signal,
      }),
    enabled: !!token && !isSearching && currentPage > 1,
    refetchInterval: !isSearching && currentPage > 1 ? resolveRefetchInterval : false,
  });

  // Tier 3: Dedicated search query (never pollutes status tab caches; no background poll jitter)
  const searchQueryResult = useQuery<OrdersPageData>({
    queryKey: operatorQueryKeys.search(debouncedSearch, currentPage),
    queryFn: ({ signal }) =>
      api.getOrders({
        search: debouncedSearch,
        limit: ITEMS_PER_PAGE,
        offset: (currentPage - 1) * ITEMS_PER_PAGE,
        token,
        signal,
      }),
    enabled: !!token && isSearching,
  });

  const activeQuery = isSearching
    ? searchQueryResult
    : currentPage === 1
      ? forEachPage1Query
      : pagedTabQuery;

  const forEachData = forEachPage1Query.data;

  // Badge counts prefer authoritative server statusCounts, falling back to local slice count
  const badgeCounts = useMemo(() => {
    const counts = forEachData?.statusCounts;
    const allOrders = forEachData?.orders ?? [];
    const countFor = (status: OrderStatus) =>
      counts?.[status] ?? allOrders.filter((o) => o.status === status).length;

    return {
      all: forEachData?.pagination.totalCount ?? allOrders.length,
      ready: countFor('READY_TO_CLAIM'),
      active: countFor('AWAITING_PARCEL'),
      unpaid: countFor('PAYMENT_REQUIRED'),
      claimed: countFor('CLAIMED'),
      cancelled: countFor('CANCELLED'),
      refunded: countFor('REFUNDED'),
    };
  }, [forEachData]);

  // Zero-latency tab switching on page 1 via in-memory bucket filtering
  const orders = useMemo(() => {
    if (isSearching) return searchQueryResult.data?.orders ?? [];
    if (currentPage > 1) return pagedTabQuery.data?.orders ?? [];

    const allPage1Orders = forEachData?.orders ?? [];
    const targetStatus = getStatusForTab(activeTab);
    if (!targetStatus) return allPage1Orders.slice(0, ITEMS_PER_PAGE);
    return allPage1Orders.filter((o) => o.status === targetStatus);
  }, [isSearching, searchQueryResult.data, currentPage, pagedTabQuery.data, forEachData, activeTab]);

  // Deduplicated union of cached items across all tiers (useful for quick detail hydration)
  const allCachedOrders = useMemo(() => {
    const map = new Map<string, OrderItem>();
    forEachData?.orders.forEach((o) => map.set(o.id, o));
    pagedTabQuery.data?.orders.forEach((o) => map.set(o.id, o));
    searchQueryResult.data?.orders.forEach((o) => map.set(o.id, o));
    return Array.from(map.values());
  }, [forEachData, pagedTabQuery.data, searchQueryResult.data]);

  // Scoped pull-to-refresh: avoid refetching all tabs while user is inspecting search results
  const refreshOrders = useCallback(async () => {
    if (!token) return;
    setIsRefreshing(true);
    try {
      if (isSearching) {
        await queryClient.refetchQueries({
          queryKey: operatorQueryKeys.search(debouncedSearch, currentPage),
        });
      } else {
        await queryClient.refetchQueries({ queryKey: operatorQueryKeys.orders() });
      }
    } finally {
      setIsRefreshing(false);
    }
  }, [token, isSearching, debouncedSearch, currentPage, queryClient]);

  return {
    orders,
    allCachedOrders,
    badgeCounts,
    isLoadingOrders: activeQuery.isPending && !activeQuery.data,
    isOrdersError: activeQuery.isError,
    isRefreshing,
    refreshOrders,
  };
}
```

### Why `AbortSignal` Forwarding Matters
Passing `{ signal }` from TanStack Query's `queryFn` into `fetch(url, { signal })` guarantees that fast page-flipping (`page 2 -> page 3`) or typing in search cancels superseded HTTP requests at the network layer instead of letting out-of-order responses consume mobile bandwidth.

---

## 3. Instant Cross-Tab Cache Transitions on Mutations

When an operator triggers a state transition (e.g., `unpaid -> active`, `active -> ready`, `ready -> claimed`, `cancelled -> refunded`), waiting for a round-trip list refetch feels sluggish. Immediately patch caches inside `onSuccess` and then call `invalidateQueries({ queryKey: operatorQueryKeys.orders() })` to reconcile authoritative server state.

### Critical Cache-Key Alignment Gotcha
If page 1 reads from `forEachPage1()` while per-tab caches live under `tab(tab, 1)`, **update both `forEachPage1()` (including `statusCounts`) and `tab(tab, 1)`** inside `moveOrderBetweenTabCaches`. Updating only `tab(tab, 1)` leaves `forEachPage1()` visually stale until the background invalidation completes!

```ts
function findOrderInCaches(
  queryClient: QueryClient,
  orderId: string
): OrderItem | undefined {
  const forEach = queryClient.getQueryData<OrdersPageData>(operatorQueryKeys.forEachPage1());
  const inForEach = forEach?.orders.find((o) => o.id === orderId);
  if (inForEach) return inForEach;

  for (const tab of STATUS_TABS) {
    const data = queryClient.getQueryData<OrdersPageData>(operatorQueryKeys.tab(tab, 1));
    const found = data?.orders.find((o) => o.id === orderId);
    if (found) return found;
  }
  return undefined;
}

export function moveOrderBetweenTabCaches(
  queryClient: QueryClient,
  orderId: string,
  fromTab: StatusTab,
  toTab: StatusTab,
  updater: (order: OrderItem) => OrderItem,
  fallbackOrder?: OrderItem | null
): OrderItem | null {
  const existing = findOrderInCaches(queryClient, orderId) ?? fallbackOrder ?? null;
  if (!existing) return null;

  const updated = updater(existing);
  const fromStatus = getStatusForTab(fromTab);
  const toStatus = getStatusForTab(toTab);

  // 1. Patch multi-bucket page-1 cache + statusCounts for instant tab/badge transition
  queryClient.setQueryData<OrdersPageData>(operatorQueryKeys.forEachPage1(), (prev) => {
    if (!prev) return prev;
    const rest = prev.orders.filter((o) => o.id !== orderId);
    const nextCounts = prev.statusCounts ? { ...prev.statusCounts } : undefined;
    if (nextCounts && fromStatus && fromStatus !== toStatus) {
      nextCounts[fromStatus] = Math.max(0, (nextCounts[fromStatus] ?? 1) - 1);
    }
    if (nextCounts && toStatus && fromStatus !== toStatus) {
      nextCounts[toStatus] = (nextCounts[toStatus] ?? 0) + 1;
    }
    return {
      ...prev,
      orders: [updated, ...rest],
      statusCounts: nextCounts,
    };
  });

  // 2. Patch per-tab page-1 caches if populated (fromTab, toTab, and aggregate 'all')
  queryClient.setQueryData<OrdersPageData>(operatorQueryKeys.tab(fromTab, 1), (prev) => {
    if (!prev) return prev;
    return {
      ...prev,
      orders: prev.orders.filter((o) => o.id !== orderId),
      pagination: {
        ...prev.pagination,
        totalCount: Math.max(0, prev.pagination.totalCount - 1),
      },
    };
  });

  queryClient.setQueryData<OrdersPageData>(operatorQueryKeys.tab(toTab, 1), (prev) => {
    if (!prev) {
      return {
        orders: [updated],
        pagination: { totalCount: 1, limit: 20, offset: 0, hasMore: false },
      };
    }
    const rest = prev.orders.filter((o) => o.id !== orderId);
    return {
      ...prev,
      orders: [updated, ...rest],
      pagination: {
        ...prev.pagination,
        totalCount: prev.pagination.totalCount + 1,
      },
    };
  });

  queryClient.setQueryData<OrdersPageData>(operatorQueryKeys.tab('all', 1), (prev) => {
    if (!prev) return prev;
    const rest = prev.orders.filter((o) => o.id !== orderId);
    return { ...prev, orders: [updated, ...rest] };
  });

  return updated;
}
```

### In-Place Metadata Mutation (Same Status Tab)
For actions that mutate metadata without moving status buckets (e.g., marking a sub-flag like `courierPaid: true`), map across `forEachPage1` and every cached tab, then invalidate:

```ts
const patchInPlace = (orderId: string, patch: Partial<OrderItem>) => {
  queryClient.setQueryData<OrdersPageData>(operatorQueryKeys.forEachPage1(), (prev) => {
    if (!prev) return prev;
    return {
      ...prev,
      orders: prev.orders.map((o) => (o.id === orderId ? { ...o, ...patch } : o)),
    };
  });

  for (const tab of STATUS_TABS) {
    queryClient.setQueryData<OrdersPageData>(operatorQueryKeys.tab(tab, 1), (prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        orders: prev.orders.map((o) => (o.id === orderId ? { ...o, ...patch } : o)),
      };
    });
  }

  void queryClient.invalidateQueries({ queryKey: operatorQueryKeys.orders() });
};
```

---

## 4. Production Verification Checklist

Validate every failure mode before shipping to TestFlight / Play Internal Testing:

- [ ] **Session-Epoch Race Test:** Start login -> immediately background app before token-mint HTTP returns -> foreground again. Verify only **one** WebSocket channel subscribes and the aborted mint response does not overwrite `currentRealtimeToken`.
- [ ] **MPIN Lock / Logout / Account Switch:** Trigger `stopAndResetSession()` mid-connection. Verify `realtimeStatus === 'disconnected'`, cached token/topic are `null`, `aliasToIdMapRef` is cleared, and no signals from User A invalidate User B's cache.
- [ ] **Background Teardown & Wall-Clock Resume:** Background app for longer than JWT TTL (or mock `tokenExpiresAtMs` to `Date.now() + 30_000`), then foreground. Verify `handleForegroundResume()` mints a fresh token instead of reusing the expired JWT.
- [ ] **Proactive Renewal:** Shorten token TTL to 90s in staging. Confirm `scheduleProactiveRenewal` fires at ~30s (`90s - 60s`), calls `client.realtime.setAuth(newToken)` without disconnecting, and schedules the next renewal.
- [ ] **`503` Graceful Degradation & Recovery:** Disable Realtime on backend (`REALTIME_ENABLED=false` -> `503`). Confirm client enters `disabled_503`, stops reconnect retries, and polling automatically resumes (`refetchInterval !== false`). Re-enable backend, background and foreground app -> confirm client recovers to `subscribed` and stops polling.
- [ ] **`401` Session Revocation:** Revoke user token on backend. Confirm client calls `stopAndResetSession()`, invokes `onUnauthorized()`, and does **not** retry token minting.
- [ ] **300ms Burst Coalescing:** Trigger 10 mutations within 200ms on an operator channel. Confirm TanStack Query issues **1** `orders()` refetch + deduplicated detail refetches rather than 10 list fetches.
- [ ] **Dual Realtime + Polling Redirect Deduplication:** Open handoff/QR screen, trigger status transition while both Realtime and polling are active. Confirm `replaceScreen` runs **exactly once**, hardware Back skips pruned workflow screens, and `PENDING_INITIALIZATION -> PAYMENT_REQUIRED` does not trigger a false redirect.

---

## 5. Troubleshooting Matrix

| Symptom | Root Cause | Fix |
|---|---|---|
| Duplicate `order_signal` events fire after backgrounding and resuming | `removeChannel` was skipped or an in-flight `connect()` resolved after `handleBackground()` without checking `sessionEpoch` | Increment `sessionEpoch` in `handleBackground()` and guard every `await`, timer, and `.on('broadcast')` callback with `if (epoch !== this.sessionEpoch) return;` |
| App hits `POST /realtime/token` in a tight loop when Realtime is disabled | `503` fell through to `scheduleReconnect()` instead of halting in `disabled_503` | Handle `statusCode === 503` explicitly via `teardownConnection('disabled_503')`; only retry on `handleForegroundResume()` |
| Supabase client throws AsyncStorage / GoTrue refresh errors | Default `createClient` enables `persistSession` and `autoRefreshToken` | Pass `{ auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } }` |
| Polling continues even when WebSocket shows `subscribed` | Query hook didn't receive live `isRealtimeSubscribed` or `refetchInterval` wasn't returning `false` | Return `false` from `resolveRefetchInterval` whenever `isRealtimeSubscribed === true` |
| Detail screen stays stale after Realtime signal when opened via QR / ticket code | Detail query was keyed by `ticketCode`, while broadcast only sent canonical `orderId` | Maintain `aliasToIdMapRef` hydrated from list data, detail cache, and signals; invalidate both `signal.orderId`, `signal.ticketCode`, and `activeIdOrAlias` |
| Cold launch triggers two identical `GET /orders` requests 200ms apart | Mount fetch and initial Realtime `SUBSCRIBED` callback both fetched the list | Gate initial-join invalidation on `Date.now() - lastUpdatedAt >= 2000` (`INITIAL_JOIN_COALESCE_WINDOW_MS`); bypass coalescing only when `isRejoin === true` |
| Cross-tab mutation moves item only after network refetch finishes | `moveOrderBetweenTabCaches` patched `tab(tab, 1)` but page 1 rendered from `forEachPage1()` | Patch `forEachPage1()` (orders array + `statusCounts`) alongside `tab(fromTab, 1)`, `tab(toTab, 1)`, and `tab('all', 1)` |
| Pressing Back from Order Details returns to an already-completed QR screen | Navigation used `navigate()` or omitted stack pruning on live redirect | Use `replaceScreen` with `pruneScreens` removing transient workflow screens (`qr_screen`, `payment_verification`, `create_order`) |
