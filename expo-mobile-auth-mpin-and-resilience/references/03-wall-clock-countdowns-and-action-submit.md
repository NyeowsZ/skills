# 03 — Wall-Clock AppState-Resilient Countdowns & Locked Action Submit

## 1. Why Naive `setInterval` Countdowns Break on Mobile

Decrementing React state inside `setInterval(() => setSecs(s => s - 1), 1000)` fails in two ways on iOS and Android:
1. **Background Suspension**: When the user switches apps or locks the screen, the OS suspends JS timers. Returning 90 seconds later shows the timer frozen where it left off.
2. **Polling Jitter**: When a background poll returns `remainingSeconds` from the server, 500–1500ms of network latency causes the displayed countdown to jump backward or forward every poll cycle.

### The Wall-Clock Formula

Anchor the timer to an absolute Unix timestamp (`deadlineMsRef.current`) and derive remaining seconds on every tick and on `AppState` `'active'` resume:

```ts
const remainingSecs = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
```

---

## 2. Server-Reconciled Countdown Hook (`useClaimCountdown.ts`)

Use `CLOCK_JITTER_TOLERANCE_MS = 3000` so server polling only overwrites the local `deadlineRef` when the drift exceeds 3 seconds (e.g., server extended or cancelled the window), keeping the UI tick smooth.

```ts
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, AppStateStatus, Platform } from 'react-native';

interface UseWindowCountdownParams {
  readonly isActive?: boolean;
  readonly expiresAt?: string | null;
  readonly remainingSeconds?: number;
}

interface UseWindowCountdownResult {
  readonly remainingSecs: number;
  readonly timeFormatted: string;
  readonly startLocalWindow: (durationSeconds: number) => void;
  readonly resetCountdown: () => void;
}

const CLOCK_JITTER_TOLERANCE_MS = 3000;

function computeRemainingFromDeadline(deadlineMs: number | null): number {
  if (deadlineMs === null) return 0;
  return Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
}

export function useWindowCountdown({
  isActive,
  expiresAt,
  remainingSeconds,
}: UseWindowCountdownParams): UseWindowCountdownResult {
  const deadlineRef = useRef<number | null>(null);
  const [remainingSecs, setRemainingSecs] = useState<number>(0);

  const syncFromDeadline = useCallback(() => {
    const next = computeRemainingFromDeadline(deadlineRef.current);
    setRemainingSecs((prev) => (prev === next ? prev : next));
  }, []);

  // Reconcile server-provided window into a stable local deadline timestamp
  useEffect(() => {
    if (!isActive) {
      if (deadlineRef.current !== null) {
        deadlineRef.current = null;
        setRemainingSecs(0);
      }
      return;
    }

    let nextDeadline: number | null = null;
    if (typeof remainingSeconds === 'number' && remainingSeconds > 0) {
      nextDeadline = Date.now() + remainingSeconds * 1000;
    } else if (expiresAt) {
      const parsed = Date.parse(expiresAt);
      if (Number.isFinite(parsed)) {
        nextDeadline = parsed;
      }
    }

    if (nextDeadline === null) {
      deadlineRef.current = null;
      setRemainingSecs(0);
      return;
    }

    const currentDeadline = deadlineRef.current;
    if (
      currentDeadline === null ||
      Math.abs(nextDeadline - currentDeadline) > CLOCK_JITTER_TOLERANCE_MS
    ) {
      deadlineRef.current = nextDeadline;
      setRemainingSecs(computeRemainingFromDeadline(nextDeadline));
    }
  }, [isActive, expiresAt, remainingSeconds]);

  // 1-second tick derived from deadline timestamp (only active while > 0)
  const isCounting = remainingSecs > 0;
  useEffect(() => {
    if (!isCounting) return;
    const timer = setInterval(syncFromDeadline, 1000);
    return () => clearInterval(timer);
  }, [isCounting, syncFromDeadline]);

  // Recalculate immediately when returning from background on native platforms
  useEffect(() => {
    if (Platform.OS === 'web') return;

    const handleAppStateChange = (nextState: AppStateStatus) => {
      if (nextState === 'active') {
        syncFromDeadline();
      }
    };

    const subscription = AppState.addEventListener('change', handleAppStateChange);
    return () => subscription.remove();
  }, [syncFromDeadline]);

  const startLocalWindow = useCallback((durationSeconds: number) => {
    const safeSeconds = Math.max(0, durationSeconds);
    deadlineRef.current = Date.now() + safeSeconds * 1000;
    setRemainingSecs(safeSeconds);
  }, []);

  const resetCountdown = useCallback(() => {
    deadlineRef.current = null;
    setRemainingSecs(0);
  }, []);

  const mm = Math.floor(remainingSecs / 60);
  const ss = remainingSecs % 60;
  const timeFormatted = `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;

  return { remainingSecs, timeFormatted, startLocalWindow, resetCountdown };
}
```

### Lightweight Variant (`useDeadlineCountdown.ts`)

When you only need a single numeric countdown seeded from `isActive` and `initialSeconds` (with automatic `clearInterval` on reaching `0`):

```ts
import { useState, useEffect, useRef } from 'react';
import { AppState, AppStateStatus } from 'react-native';

export function useDeadlineCountdown({
  isActive,
  initialSeconds,
  fallbackActiveSeconds = 0,
}: {
  isActive: boolean;
  initialSeconds?: number;
  fallbackActiveSeconds?: number;
}): number {
  const seedSeconds = isActive ? Math.max(0, initialSeconds ?? fallbackActiveSeconds) : 0;
  const deadlineMsRef = useRef<number>(seedSeconds > 0 ? Date.now() + seedSeconds * 1000 : 0);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(seedSeconds);

  useEffect(() => {
    const nextSeed = isActive ? Math.max(0, initialSeconds ?? fallbackActiveSeconds) : 0;
    if (nextSeed <= 0) {
      deadlineMsRef.current = 0;
      setRemainingSeconds(0);
      return;
    }

    deadlineMsRef.current = Date.now() + nextSeed * 1000;
    setRemainingSeconds(nextSeed);

    const syncRemaining = () => {
      const diffMs = deadlineMsRef.current - Date.now();
      const next = diffMs > 0 ? Math.ceil(diffMs / 1000) : 0;
      setRemainingSeconds((prev) => (prev === next ? prev : next));
      return next;
    };

    const interval = setInterval(() => {
      if (syncRemaining() <= 0) clearInterval(interval);
    }, 1000);

    const subscription = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'active') syncRemaining();
    });

    return () => {
      clearInterval(interval);
      subscription.remove();
    };
  }, [isActive, initialSeconds, fallbackActiveSeconds]);

  return remainingSeconds;
}
```

---

## 3. Locked Action Submit Hook (`useActionSubmit.ts`)

Critical mobile mutations (confirming a handoff, submitting an MPIN, deleting an account) must prevent double-taps, expose loading/error state for button animations, and keep the button locked on success until the modal closes or navigates away (avoiding a post-success re-tap race).

```ts
import { useState, useCallback } from 'react';
import { Alert } from 'react-native';

export type ButtonActionState = 'idle' | 'loading' | 'success';

export function useActionSubmit() {
  const [isLocked, setIsLocked] = useState(false);
  const [btnState, setBtnState] = useState<ButtonActionState>('idle');
  const [hasError, setHasError] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [shakeTrigger, setShakeTrigger] = useState(0);

  const triggerValidationError = useCallback((message: string) => {
    setHasError(true);
    setErrorMessage(message);
    setShakeTrigger((c) => c + 1);
  }, []);

  const clearError = useCallback(() => {
    setHasError(false);
    setErrorMessage('');
  }, []);

  const reset = useCallback(() => {
    setIsLocked(false);
    setBtnState('idle');
    setHasError(false);
    setErrorMessage('');
  }, []);

  const runSubmit = useCallback(
    async (
      task: () => Promise<void>,
      errorTitle: string,
      fallbackErrorMessage: string
    ): Promise<boolean> => {
      setHasError(false);
      setErrorMessage('');
      setIsLocked(true);
      setBtnState('loading');
      try {
        await task();
        return true;
      } catch (err: any) {
        setIsLocked(false);
        setBtnState('idle');
        Alert.alert(errorTitle, err?.message || fallbackErrorMessage);
        return false;
      }
    },
    []
  );

  return {
    isLocked,
    btnState,
    hasError,
    errorMessage,
    shakeTrigger,
    triggerValidationError,
    clearError,
    reset,
    runSubmit,
  };
}
```

### Usage Notes
- Disable the submit button whenever `isLocked` is `true`.
- Incrementing `shakeTrigger` lets an animated input wrapper replay a horizontal shake animation on repeated invalid submissions even when `errorMessage` hasn't changed.
- On success (`runSubmit` returns `true`), call `reset()` only when reopening a reusable modal—not immediately before navigation—so users cannot double-submit during screen transitions.

---

## 4. Verification Checklist

- [ ] Backgrounding the app for 30 seconds and returning immediately drops the displayed countdown by ~30 seconds.
- [ ] Server polling with ±1–2s network jitter does not cause the timer to jump backward or stutter.
- [ ] Reaching `0` clears the interval and stops unnecessary re-renders.
- [ ] Double-tapping a `useActionSubmit`-guarded button fires `task()` once; on failure, `isLocked` resets to `false` and `Alert.alert` displays the backend error message.
