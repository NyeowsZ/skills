# 01 — Session-Epoch Realtime Client & Proactive JWT Renewal

This reference details the standalone, React-agnostic Supabase Realtime Broadcast client for React Native / Expo. It enforces `sessionEpoch` isolation against stale async callbacks, foreground-only WebSocket connections, wall-clock token expiry validation, proactive in-place `realtime.setAuth()` renewal, capped exponential backoff with jitter, and explicit `401` / `503` failure routing.

---

## 1. Client State Machine

```mermaid
stateDiagram-v2
    [*] --> disconnected
    disconnected --> connecting : "start() / foregroundResume()"
    connecting --> subscribed : "SUBSCRIBED (retryAttempt=0)"
    connecting --> reconnecting : "transient error / CHANNEL_ERROR / TIMED_OUT"
    connecting --> disabled_503 : "HTTP 503 or missing Supabase env"
    connecting --> disconnected : "HTTP 401 (onUnauthorized) or handleBackground()"

    subscribed --> subscribed : "proactive renewal via realtime.setAuth()"
    subscribed --> reconnecting : "CHANNEL_ERROR / TIMED_OUT / CLOSED (active + auth)"
    subscribed --> disconnected : "handleBackground() / stopAndResetSession()"
    subscribed --> disabled_503 : "renewal HTTP 503"

    reconnecting --> connecting : "backoff+jitter timer fires"
    reconnecting --> subscribed : "SUBSCRIBED (isRejoin=true)"
    reconnecting --> disabled_503 : "HTTP 503"
    reconnecting --> disconnected : "HTTP 401 / handleBackground() / stopAndResetSession()"

    disabled_503 --> connecting : "handleForegroundResume() (retryAttempt=0)"
    disabled_503 --> disconnected : "handleBackground() / stopAndResetSession()"
```

---

## 2. Token Exchange & Signal Contracts

The client expects a backend token-exchange endpoint (see sibling skill `nextjs-supabase-realtime-broadcast`) returning a short-lived HS256 Realtime JWT and private topic name:

```ts
export interface RealtimeTokenResponse {
  readonly token: string;
  readonly channel: string; // e.g. "customer:<userId>" or "staff:orders"
  readonly expiresAt: string; // ISO-8601 timestamp
}

export interface RealtimeEntitySignal {
  readonly event: string;      // e.g. "ORDER_STATUS_CHANGED", "ORDER_CREATED"
  readonly orderId: string;    // Canonical UUID
  readonly ticketCode?: string; // Optional human-readable alias
  readonly status: string;
  readonly updatedAt: string;
}

export interface ApiHttpError {
  readonly statusCode: number;
}
```

> **Note on `statusCode` matching:** Avoid coupling the client tightly to a single concrete error class if multiple modules share it—either check `err instanceof AppApiError` or pass an `extractStatusCode(err): number | null` adapter.

---

## 3. Production Pattern: `RealtimeSignalClient`

```ts
import { AppState, Platform } from 'react-native';
import {
  createClient,
  type RealtimeChannel,
  type SupabaseClient,
} from '@supabase/supabase-js';

export type RealtimeConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'subscribed'
  | 'reconnecting'
  | 'disabled_503';

export interface RealtimeSignalClientOptions {
  readonly supabaseUrl: string | undefined;
  readonly supabaseAnonKey: string | undefined;
  readonly broadcastEvent?: string; // defaults to 'order_signal'
  readonly getAuthToken: () => string | null;
  readonly mintRealtimeToken: (authToken: string) => Promise<RealtimeTokenResponse>;
  readonly getErrorStatusCode: (err: unknown) => number | null;
  readonly onUnauthorized: () => Promise<void> | void;
  readonly onSignal: (signal: RealtimeEntitySignal) => void;
  readonly onSubscribed: (info: { readonly isRejoin: boolean }) => void;
  readonly onStatusChange?: (status: RealtimeConnectionStatus) => void;
}

const BACKOFF_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000, 30_000] as const;
const TOKEN_RENEWAL_BUFFER_MS = 60_000;
const MIN_RENEWAL_DELAY_MS = 15_000;
const FALLBACK_TOKEN_TTL_MS = 14 * 60_000;

function isAppActive(): boolean {
  return Platform.OS === 'web' || AppState.currentState === 'active';
}

function isRealtimeSignalPayload(value: unknown): value is RealtimeEntitySignal {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.event === 'string' &&
    typeof record.orderId === 'string' &&
    typeof record.status === 'string' &&
    typeof record.updatedAt === 'string'
  );
}

/**
 * Standalone Supabase Realtime Broadcast client for React Native / Expo.
 * Enforces session-epoch isolation, AppState foreground-only connections,
 * wall-clock token expiry checks on resume, proactive JWT renewal via
 * realtime.setAuth, graceful 503 degradation, and immediate 401 lock routing.
 */
export class RealtimeSignalClient {
  private readonly options: RealtimeSignalClientOptions;
  private readonly broadcastEvent: string;
  private supabase: SupabaseClient | null = null;
  private channel: RealtimeChannel | null = null;

  private sessionEpoch = 0;
  private status: RealtimeConnectionStatus = 'disconnected';
  private retryAttempt = 0;
  private hasCompletedInitialJoin = false;
  private hadDropOrError = false;

  private currentRealtimeToken: string | null = null;
  private currentChannelTopic: string | null = null;
  private tokenExpiresAtMs = 0;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private renewalTimer: ReturnType<typeof setTimeout> | null = null;
  private isConnectingInFlight = false;

  constructor(options: RealtimeSignalClientOptions) {
    this.options = options;
    this.broadcastEvent = options.broadcastEvent ?? 'order_signal';
  }

  getStatus(): RealtimeConnectionStatus {
    return this.status;
  }

  /**
   * Starts or resumes the realtime connection if authenticated and foregrounded.
   */
  start(): void {
    if (!this.options.getAuthToken() || !isAppActive()) {
      return;
    }

    if (
      this.status === 'subscribed' ||
      this.status === 'connecting' ||
      this.isConnectingInFlight
    ) {
      return;
    }

    void this.connect(this.sessionEpoch);
  }

  /**
   * Handles AppState returning to 'active' while authenticated.
   */
  handleForegroundResume(): void {
    if (!this.options.getAuthToken() || !isAppActive()) {
      return;
    }

    // Re-probe from disabled_503 on explicit foreground resume
    if (this.status === 'disabled_503') {
      this.retryAttempt = 0;
    }

    if (this.status === 'subscribed') {
      // Wall-clock check: OS background sleep freezes JS timers
      if (this.isTokenExpiringSoon()) {
        void this.renewTokenAndResubscribe(this.sessionEpoch);
      }
      return;
    }

    this.clearReconnectTimer();
    void this.connect(this.sessionEpoch);
  }

  /**
   * Tears down active channel and timers when backgrounded.
   * Advances sessionEpoch to invalidate any in-flight connect/mint promises,
   * while preserving token/join metadata for fast foreground resume if still valid.
   */
  handleBackground(): void {
    this.sessionEpoch += 1;
    this.teardownConnection('disconnected');
  }

  /**
   * Full teardown for MPIN lock, sign out, 401 revocation, or account switch.
   * Clears cached token, topic, retry state, and initial-join flags.
   */
  stopAndResetSession(): void {
    this.sessionEpoch += 1;
    this.hasCompletedInitialJoin = false;
    this.hadDropOrError = false;
    this.currentRealtimeToken = null;
    this.currentChannelTopic = null;
    this.tokenExpiresAtMs = 0;
    this.retryAttempt = 0;
    this.teardownConnection('disconnected');
  }

  private setStatus(next: RealtimeConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.options.onStatusChange?.(next);
  }

  private isTokenExpiringSoon(): boolean {
    if (!this.currentRealtimeToken || !this.currentChannelTopic || !this.tokenExpiresAtMs) {
      return true;
    }
    return Date.now() >= this.tokenExpiresAtMs - TOKEN_RENEWAL_BUFFER_MS;
  }

  private ensureSupabaseClient(): SupabaseClient | null {
    if (!this.options.supabaseUrl || !this.options.supabaseAnonKey) {
      return null;
    }
    if (!this.supabase) {
      this.supabase = createClient(
        this.options.supabaseUrl,
        this.options.supabaseAnonKey,
        {
          auth: {
            persistSession: false,
            autoRefreshToken: false,
            detectSessionInUrl: false,
          },
        }
      );
    }
    return this.supabase;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearRenewalTimer(): void {
    if (this.renewalTimer) {
      clearTimeout(this.renewalTimer);
      this.renewalTimer = null;
    }
  }

  private teardownChannel(): void {
    if (this.supabase && this.channel) {
      try {
        void this.supabase.removeChannel(this.channel);
      } catch {
        // Ignore cleanup errors during teardown
      }
    }
    this.channel = null;
  }

  private teardownConnection(nextStatus: RealtimeConnectionStatus): void {
    this.isConnectingInFlight = false;
    this.clearReconnectTimer();
    this.clearRenewalTimer();
    this.teardownChannel();
    this.setStatus(nextStatus);
  }

  private async mintFreshTokenIfNeeded(epoch: number): Promise<boolean> {
    if (!this.isTokenExpiringSoon()) {
      return true;
    }

    const authToken = this.options.getAuthToken();
    if (!authToken || epoch !== this.sessionEpoch || !isAppActive()) {
      return false;
    }

    const res = await this.options.mintRealtimeToken(authToken);
    if (epoch !== this.sessionEpoch || !isAppActive()) {
      return false;
    }

    this.currentRealtimeToken = res.token;
    this.currentChannelTopic = res.channel;
    const parsedExp = Date.parse(res.expiresAt);
    this.tokenExpiresAtMs = Number.isFinite(parsedExp)
      ? parsedExp
      : Date.now() + FALLBACK_TOKEN_TTL_MS;

    return true;
  }

  private scheduleProactiveRenewal(epoch: number): void {
    this.clearRenewalTimer();
    if (!this.tokenExpiresAtMs || epoch !== this.sessionEpoch) {
      return;
    }

    const delayMs = Math.max(
      MIN_RENEWAL_DELAY_MS,
      this.tokenExpiresAtMs - Date.now() - TOKEN_RENEWAL_BUFFER_MS
    );

    this.renewalTimer = setTimeout(() => {
      if (epoch !== this.sessionEpoch || !isAppActive()) {
        return;
      }
      void this.renewTokenAndResubscribe(epoch);
    }, delayMs);
  }

  private async renewTokenAndResubscribe(epoch: number): Promise<void> {
    if (epoch !== this.sessionEpoch || !isAppActive()) return;
    this.currentRealtimeToken = null;
    this.tokenExpiresAtMs = 0;

    const client = this.ensureSupabaseClient();
    if (!client) {
      this.teardownConnection('disabled_503');
      return;
    }

    try {
      const ok = await this.mintFreshTokenIfNeeded(epoch);
      if (!ok || epoch !== this.sessionEpoch || !this.currentRealtimeToken) {
        return;
      }
      // Refresh JWT in-place on the live WebSocket without tearing down the channel
      await client.realtime.setAuth(this.currentRealtimeToken);
      this.scheduleProactiveRenewal(epoch);
    } catch (err) {
      this.handleConnectError(err, epoch);
    }
  }

  private scheduleReconnect(epoch: number): void {
    this.clearReconnectTimer();
    if (epoch !== this.sessionEpoch || !isAppActive() || !this.options.getAuthToken()) {
      return;
    }

    const baseDelay =
      BACKOFF_DELAYS_MS[Math.min(this.retryAttempt, BACKOFF_DELAYS_MS.length - 1)];
    const jitter = Math.floor(Math.random() * 500);
    this.retryAttempt += 1;

    this.setStatus('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      if (epoch !== this.sessionEpoch || !isAppActive()) {
        return;
      }
      void this.connect(epoch);
    }, baseDelay + jitter);
  }

  private handleConnectError(err: unknown, epoch: number): void {
    if (epoch !== this.sessionEpoch) return;

    const statusCode = this.options.getErrorStatusCode(err);
    if (statusCode === 401) {
      this.stopAndResetSession();
      void this.options.onUnauthorized();
      return;
    }
    if (statusCode === 503) {
      this.teardownConnection('disabled_503');
      return;
    }

    this.hadDropOrError = true;
    this.teardownChannel();
    this.scheduleReconnect(epoch);
  }

  private async connect(epoch: number): Promise<void> {
    if (
      epoch !== this.sessionEpoch ||
      this.isConnectingInFlight ||
      !this.options.getAuthToken() ||
      !isAppActive()
    ) {
      return;
    }

    const client = this.ensureSupabaseClient();
    if (!client) {
      this.teardownConnection('disabled_503');
      return;
    }

    this.isConnectingInFlight = true;
    this.setStatus(this.retryAttempt > 0 ? 'reconnecting' : 'connecting');

    try {
      const ready = await this.mintFreshTokenIfNeeded(epoch);
      if (
        !ready ||
        epoch !== this.sessionEpoch ||
        !this.currentRealtimeToken ||
        !this.currentChannelTopic
      ) {
        this.isConnectingInFlight = false;
        return;
      }

      this.teardownChannel();
      await client.realtime.setAuth(this.currentRealtimeToken);

      if (epoch !== this.sessionEpoch || !isAppActive()) {
        this.isConnectingInFlight = false;
        return;
      }

      const channel = client
        .channel(this.currentChannelTopic, { config: { private: true } })
        .on('broadcast', { event: this.broadcastEvent }, (payload) => {
          if (epoch !== this.sessionEpoch) return;
          const signal = (payload as { payload?: unknown })?.payload ?? payload;
          if (isRealtimeSignalPayload(signal)) {
            this.options.onSignal(signal);
          }
        })
        .subscribe((state) => {
          if (epoch !== this.sessionEpoch) return;

          if (state === 'SUBSCRIBED') {
            this.isConnectingInFlight = false;
            this.retryAttempt = 0;
            this.setStatus('subscribed');
            this.scheduleProactiveRenewal(epoch);

            const isRejoin = this.hasCompletedInitialJoin && this.hadDropOrError;
            this.hasCompletedInitialJoin = true;
            this.hadDropOrError = false;
            this.options.onSubscribed({ isRejoin });
            return;
          }

          if (state === 'CHANNEL_ERROR' || state === 'TIMED_OUT' || state === 'CLOSED') {
            this.isConnectingInFlight = false;
            this.hadDropOrError = true;
            this.clearRenewalTimer();
            this.teardownChannel();
            if (isAppActive() && this.options.getAuthToken()) {
              this.scheduleReconnect(epoch);
            } else {
              this.setStatus('disconnected');
            }
          }
        });

      this.channel = channel;
    } catch (err) {
      this.isConnectingInFlight = false;
      this.handleConnectError(err, epoch);
    }
  }
}
```

---

## 4. Deep Dive on Critical Mechanisms

### 4.1 Why `sessionEpoch` Beats Boolean Flags
A single `isStopped` boolean breaks when `background -> foreground` happens while an HTTP token-mint call is still in flight:
1. Request A starts minting at `t=0` (`epoch = 1`).
2. User backgrounds the app at `t=100ms` (`handleBackground()` sets `sessionEpoch = 2`).
3. User immediately foregrounds the app at `t=200ms` (`connect(2)` starts Request B).
4. Request A resolves at `t=300ms`. With a boolean flag (`isStopped === false`), Request A would proceed and open a duplicate channel!
5. With `epoch !== this.sessionEpoch` (`1 !== 2`), Request A aborts silently before mutating token state or creating a channel.

### 4.2 `handleBackground()` vs `stopAndResetSession()`
| Property | `handleBackground()` | `stopAndResetSession()` |
|---|---|---|
| `sessionEpoch` | Incremented (`+= 1`) | Incremented (`+= 1`) |
| Channel & Timers | Torn down (`removeChannel`, clear timers) | Torn down (`removeChannel`, clear timers) |
| Cached Realtime Token & Topic | **Preserved** (reused on quick resume if `!isTokenExpiringSoon()`) | **Cleared** (prevents cross-account token reuse) |
| `hasCompletedInitialJoin` / `hadDropOrError` | **Preserved** | **Reset to `false`** |
| Trigger | `AppState` leaves `'active'` (`'background'` / `'inactive'`) | Sign-out, MPIN lock, `401`, account switch, unmount |

### 4.3 Backoff & Renewal Timing Formulas
- **Reconnect Delay:**
  ```text
  delay_ms = BACKOFF_DELAYS_MS[min(retryAttempt, 5)] + floor(random() * 500)
  // Schedule: 1s -> 2s -> 4s -> 8s -> 15s -> 30s (+ 0..499ms jitter)
  ```
  Jitter prevents thundering-herd token-mint storms when a backend restarts or Wi-Fi drops for an entire store/office simultaneously.
- **Proactive Renewal Delay:**
  ```text
  delay_ms = max(15_000, tokenExpiresAtMs - Date.now() - 60_000)
  ```
  Mints a fresh JWT 60 seconds before expiry, clamps to at least 15 seconds to avoid tight loops on clock skew, and falls back to `Date.now() + 14 * 60_000` if `Date.parse(res.expiresAt)` is non-finite.

### 4.4 Broadcast Envelope Unwrapping
Depending on `@supabase/supabase-js` version and whether messages arrive via HTTP Broadcast API or WebSocket broadcast, the listener callback receives `{ type: 'broadcast', event, payload: <signal> }` or the signal object directly. Always unwrap:
```ts
const signal = (payload as { payload?: unknown })?.payload ?? payload;
if (isRealtimeSignalPayload(signal)) {
  this.options.onSignal(signal);
}
```
Validate required fields with a runtime type guard before passing signals into TanStack Query invalidation logic.
