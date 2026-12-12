# 01 — Dual-Runtime TurboModule Bridge & Guarded Entrypoint

This reference documents how to integrate custom native React Native libraries (TurboModules and legacy `NativeModules`) into an Expo app so that **Expo Go** stays 100% crash-free for rapid UI development while **standalone APK / EAS builds** execute full native functionality.

> For Firebase-specific configuration (`google-services.json`, ProGuard rules, `@react-native-firebase` v22+ modular API), see the sibling **`expo-fcm`** skill.

---

## 1. Root Cause: Why Expo Go Crashes on Custom Native Modules

Expo Go is a pre-compiled generic binary distributed through Google Play / App Store. It only contains the Expo SDK's built-in native modules—never third-party C++/Java/Kotlin/Swift native modules.

When a file contains a top-level static ES6 import:

```typescript
// ❌ CRASHES EXPO GO AT BUNDLE INIT TIME
import { getMessaging } from '@react-native-firebase/messaging';
```

Metro evaluates the module's top-level code **before any React component mounts**. Many native libraries immediately execute:

```javascript
TurboModuleRegistry.getEnforcing('NativeRNFBTurboApp');
```

Because that native module is not compiled into Expo Go's binary, React Native throws a fatal initialization error:

```text
[runtime not ready]: Error: Native module NativeRNFBTurboApp is not registered.
```

Relying on `Constants.appOwnership === 'expo'` is brittle across Expo SDK upgrades and custom dev clients. **Querying React Native's live module registry directly** is deterministic and works across Expo Go, Expo Dev Client, EAS Build, and bare `expo run:android` / `expo run:ios`.

---

## 2. Runtime Decision Architecture

```mermaid
flowchart TD
    AppStart["App Launch / Service Call"] --> Check["isNativeModuleAvailable()"]
    Check -->|"Queries TurboModuleRegistry.get & NativeModules"| Registry{"Native Module Registered\nin Current Binary?"}

    Registry -- "No (Expo Go / Web)" --> Fallback["Graceful No-Op Bridge\n- Never executes require()\n- Permissions -> false\n- Tokens / values -> null\n- Listeners -> () => {}\n- Zero console errors or red screens"]

    Registry -- "Yes (Standalone APK / EAS / Dev Client)" --> NativeBridge["Memoized Lazy Native Bridge\n- Lazily require()s native package once\n- Registers headless tasks in index.js\n- Executes full native API"]
```

---

## 3. Reusable Memoized Lazy Bridge Pattern

Use `TurboModuleRegistry.get?.(...)` (non-enforcing—returns `null` instead of throwing) combined with a `NativeModules` fallback for legacy bridge / interop compatibility.

```typescript
// src/services/nativeBridge.ts
import { Platform, TurboModuleRegistry, NativeModules } from 'react-native';

export interface NativeModuleProbe {
  /** TurboModule names registered in New Architecture */
  turboNames: string[];
  /** Legacy NativeModules keys for Old Architecture / interop */
  legacyNames?: string[];
  /** Optional platform allowlist (defaults to iOS & Android, excluding web) */
  allowWeb?: boolean;
}

/**
 * Runtime feature detection directly against React Native's native registries.
 * Never throws; returns false on web or in Expo Go when the native binary lacks the module.
 */
export function isNativeModuleAvailable(probe: NativeModuleProbe): boolean {
  if (!probe.allowWeb && Platform.OS === 'web') return false;

  try {
    const hasTurbo = probe.turboNames.some((name) =>
      Boolean(TurboModuleRegistry.get?.(name))
    );
    if (hasTurbo) return true;

    const legacy = NativeModules as Record<string, unknown> | undefined;
    const hasLegacy = (probe.legacyNames ?? []).some((name) =>
      Boolean(legacy?.[name])
    );
    return hasLegacy;
  } catch {
    return false;
  }
}

/**
 * Creates a memoized lazy loader for a custom native JS package.
 * Distinguishes `undefined` (not yet loaded) from `null` (unavailable / failed)
 * so repeated calls never re-run require() or spam warnings.
 */
export function createLazyNativeLoader<T>(
  probe: NativeModuleProbe,
  loader: () => T,
  label: string
): () => T | null {
  let cached: T | null | undefined = undefined;

  return (): T | null => {
    if (!isNativeModuleAvailable(probe)) return null;

    if (cached !== undefined) {
      return cached;
    }

    try {
      cached = loader();
      return cached;
    } catch (err) {
      console.warn(`[${label}] Native module failed to load:`, err);
      cached = null;
      return null;
    }
  };
}
```

### Example: Applying the Bridge to a Native Messaging Service

```typescript
// src/services/pushService.ts
import { Platform, PermissionsAndroid } from 'react-native';
import { createLazyNativeLoader } from './nativeBridge';

export interface RemotePushMessage {
  messageId?: string;
  notification?: { title?: string; body?: string };
  data?: Record<string, string>;
}

const getNativeMessaging = createLazyNativeLoader<any>(
  {
    turboNames: ['NativeRNFBTurboApp', 'NativeRNFBTurboMessaging'],
    legacyNames: ['RNFBAppModule', 'NativeRNFBTurboApp'],
  },
  // Metro requires a static string literal inside require()
  () => require('@react-native-firebase/messaging'),
  'PushService'
);

/** Permissions -> returns false in Expo Go */
export async function requestPushPermission(): Promise<boolean> {
  const mod = getNativeMessaging();
  if (!mod) return false;

  try {
    // Android 13+ (API 33+) requires explicit POST_NOTIFICATIONS runtime permission
    if (Platform.OS === 'android' && Platform.Version >= 33) {
      const granted = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
      );
      if (granted !== PermissionsAndroid.RESULTS.GRANTED) {
        return false;
      }
    }

    const messaging = mod.getMessaging();
    const authStatus = await mod.requestPermission(messaging);
    return authStatus === 1 || authStatus === 2; // AUTHORIZED | PROVISIONAL
  } catch (err) {
    console.warn('[PushService] Error requesting permissions:', err);
    return false;
  }
}

/** Token/value getters -> returns null in Expo Go */
export async function getDevicePushToken(): Promise<string | null> {
  const mod = getNativeMessaging();
  if (!mod) return null;

  try {
    const messaging = mod.getMessaging();
    const token = await mod.getToken(messaging);
    return token || null;
  } catch (err) {
    console.warn('[PushService] Error getting device token:', err);
    return null;
  }
}

/** Event listeners -> returns () => {} no-op unsubscriber in Expo Go */
export function onForegroundPush(
  handler: (message: RemotePushMessage) => void
): () => void {
  const mod = getNativeMessaging();
  if (!mod) return () => {};

  try {
    const messaging = mod.getMessaging();
    const unsubscribe = mod.onMessage(messaging, async (msg: any) => {
      handler(msg as RemotePushMessage);
    });
    return typeof unsubscribe === 'function' ? unsubscribe : () => {};
  } catch (err) {
    console.warn('[PushService] Error attaching foreground listener:', err);
    return () => {};
  }
}

/** One-shot cold-start checks -> returns immediately in Expo Go */
export async function checkInitialPush(
  handler: (message: RemotePushMessage) => void
): Promise<void> {
  const mod = getNativeMessaging();
  if (!mod) return;

  try {
    const messaging = mod.getMessaging();
    const initial = await mod.getInitialNotification(messaging);
    if (initial) {
      handler(initial as RemotePushMessage);
    }
  } catch (err) {
    console.warn('[PushService] Error checking initial notification:', err);
  }
}
```

> **Metro Bundler Rule**: Always pass a **static string literal** directly to `require('package-name')` inside the `loader` callback. Dynamic variables like `require(pkgName)` fail Metro's static dependency graph resolution.

---

## 4. Guarded Top-Level `index.js` (Headless Background Tasks)

Headless background handlers (such as background push handlers or background location tasks) must be registered at the app entrypoint **outside** the React component tree, before `registerRootComponent(App)`. Guard them with the exact same registry check:

```javascript
// index.js
import React from 'react';
import { Platform, TurboModuleRegistry, NativeModules } from 'react-native';
import { registerRootComponent } from 'expo';
import { ExpoRoot } from 'expo-router';

// Only initialize headless native background handler when compiled into the binary
const isNativeMessagingAvailable =
  Platform.OS !== 'web' &&
  Boolean(
    TurboModuleRegistry.get?.('NativeRNFBTurboApp') ||
    TurboModuleRegistry.get?.('NativeRNFBTurboMessaging') ||
    NativeModules?.RNFBAppModule ||
    NativeModules?.NativeRNFBTurboApp
  );

if (isNativeMessagingAvailable) {
  try {
    const { getMessaging, setBackgroundMessageHandler } = require('@react-native-firebase/messaging');
    const messaging = getMessaging();
    setBackgroundMessageHandler(messaging, async (remoteMessage) => {
      console.log('[Background] Headless message received:', remoteMessage?.messageId);
    });
  } catch (e) {
    console.warn('[Background] Native headless init skipped:', e?.message || e);
  }
}

export function App() {
  const ctx = require.context('./src/app');
  return React.createElement(ExpoRoot, { context: ctx });
}

registerRootComponent(App);
```

---

## 5. Runtime Behavior Matrix

| Capability | Expo Go (Local Dev) | Standalone APK / EAS / Dev Client |
| :--- | :--- | :--- |
| **UI, Layouts, Styling** | 100% Functional | 100% Functional |
| **Expo Router Navigation** | 100% Functional | 100% Functional |
| **REST APIs & SecureStore** | 100% Functional | 100% Functional |
| **Custom Native TurboModule** | Gracefully disabled (`null` / `false` / `() => {}`) | **Active** (full native execution) |
| **Headless Background Task (`index.js`)** | Skipped cleanly | **Active** (registered before root mount) |
| **Console / RedBox** | Clean (zero TurboModule errors) | Normal native telemetry |

---

## 6. Failure Modes & Verification Checklist

### Common Failure Modes
- **Accidental static `import` in a type-only file**: If you import a type from a native package, always use `import type { ... } from '...'` so TypeScript erases it completely at compile time.
- **Calling `TurboModuleRegistry.getEnforcing()`**: Always use optional-chained `TurboModuleRegistry.get?.()` in detection code; `getEnforcing()` throws by design.
- **Forgetting `typeof unsubscribe === 'function'`**: Some native listener APIs return `undefined` on error; always normalize to `() => {}` so React `useEffect` cleanup functions never throw `TypeError: unsubscribe is not a function`.

### Verification Checklist
- [ ] Zero top-level value `import` statements for custom native packages anywhere in `src/` or `index.js`.
- [ ] `npx expo start` opens cleanly in Expo Go with zero red screens and zero `Native module ... is not registered` warnings.
- [ ] Every exported service function returns a valid no-op (`false`, `null`, `() => {}`, or `void`) when `isNativeModuleAvailable()` is `false`.
- [ ] Standalone build (`npx expo run:android` or `eas build -p android --profile preview`) resolves `isNativeModuleAvailable() === true` and executes the real native module.
