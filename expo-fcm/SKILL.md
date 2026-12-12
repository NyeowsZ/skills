---
name: expo-fcm
description: >-
  End-to-end guide and automated validator for Firebase Cloud Messaging (FCM v1)
  across React Native / Expo EAS clients (@react-native-firebase v22+/v27+ modular
  API, R8/ProGuard keep rules, Android 13+ POST_NOTIFICATIONS, check-setup.js) and
  Node.js/Next.js firebase-admin backends (singleton initialization, in-place
  notification replacement, strictly non-fatal dispatch, single-device advisory-locked
  token lifecycle, and stale-token auto-pruning).
compatibility: >-
  Node.js >= 18, Expo SDK >= 50, @react-native-firebase/app & messaging v22+,
  firebase-admin (Node.js/Next.js backend)
metadata:
  version: "2.0.0"
  standard: "agentskills.io"
---

# Expo Firebase Cloud Messaging (`expo-fcm`)

A production-tested, full-stack skill for integrating **Firebase Cloud Messaging (FCM v1)** into **React Native Expo EAS** mobile apps (standalone preview APK or production builds) and **Node.js / Next.js** backends using `firebase-admin`.

---

## Architecture Overview

```mermaid
flowchart TD
    B["Node.js / Next.js Backend (firebase-admin)"] -->|"FCM v1 HTTP API (non-fatal, collapse/tag)"| F["Google FCM v1 Service"]
    F -->|"Native Device Push Token"| M["EAS-Built Android APK / iOS App"]
    M -->|"POST /api/v1/notification/upload-token"| DB[("fcm_tokens DB (Single-Device Policy)")]
    B -->|"Lookup / Auto-Prune Stale Token"| DB
```

---

## When to Use This Skill

- Configuring native push notifications in an Expo app built with EAS (`preview` APK or `production` builds).
- Fixing EAS Android APK startup crashes (~100ms exit) caused by R8/ProGuard stripping Firebase reflection classes.
- Migrating or troubleshooting `@react-native-firebase/messaging` v22+/v27+ modular API errors (`undefined is not a function`).
- Validating `google-services.json`, `app.json` plugins, `eas.json`, and ProGuard rules before triggering an EAS build.
- Implementing a resilient Node.js/Next.js `firebase-admin` FCM v1 dispatcher with in-place notification replacement, dry-run short-circuiting, and automatic stale-token pruning.
- Designing concurrency-safe token registration (`upload-token`) and logout deregistration (`DELETE /token`) endpoints.

---

## Core Invariants & Critical Gotchas

### Client-Side (React Native / Expo EAS)
1. **Legacy vs. Modular API Crash (`undefined is not a function`)**:
   - **Broken**: `messaging().getToken()`, `messaging().requestPermission()`. In `@react-native-firebase/messaging` v22+ through v27+, the default export function `messaging()` is deprecated or undefined.
   - **Fix**: Always use modular functions:
     ```javascript
     import {
       getMessaging,
       getToken,
       requestPermission,
       onMessage,
       onNotificationOpenedApp,
       getInitialNotification,
       setBackgroundMessageHandler,
     } from '@react-native-firebase/messaging';

     const messaging = getMessaging();
     const token = await getToken(messaging);
     ```
2. **R8 / ProGuard Minification Crash on Launch (~100ms Exit)**:
   - In preview/release builds (`enableMinifyInReleaseBuilds=true`), R8 strips Firebase reflection classes, causing immediate `ClassNotFoundException` crashes.
   - **Fix**: Install `expo-build-properties` and add explicit keep rules for `com.google.firebase.**`, `com.google.android.gms.**`, and `io.invertase.firebase.**` in `app.json`.
3. **TypeScript Generics in Plain `.js` Files**:
   - Using `useState<string>('')` inside a `.js` file causes Metro bundler to fail during EAS export embed with `SyntaxError: Unexpected token`. Keep `.js` files pure JavaScript or rename to `.tsx` with `tsconfig.json`.
4. **Android 13+ Runtime Notification Permission**:
   - Android 13 (API 33+) requires `PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)` in addition to Firebase's `requestPermission(messaging)`.

### Backend-Side (`firebase-admin` FCM v1)
5. **Strictly Non-Fatal Dispatch**:
   - Push notification delivery MUST NEVER throw into caller business logic (e.g., order creation or status updates). Always return a structured `{ success, messageId?, reason?, error? }` result.
6. **Multiline Private Key Unescaping**:
   - Environment variables often serialize PEM newlines as literal `\n`. Always unescape with `process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n")` before passing to `cert(...)`, and support `applicationDefault()` fallback.
7. **In-Place Notification Replacement**:
   - Pass a stable `notifId` (e.g., `orderId`) to set Android `notification.tag` + `android.collapseKey` and iOS `apns.headers["apns-collapse-id"]` so status updates replace existing tray banners instead of stacking duplicates.
8. **Automatic Stale-Token Pruning**:
   - When Firebase returns `messaging/registration-token-not-registered` or `messaging/invalid-registration-token`, immediately delete the dead token from the database.

---

## Progressive Disclosure Reference Architecture

- [backend-fcm-v1-dispatch.md](./references/backend-fcm-v1-dispatch.md): Complete Node.js/Next.js `firebase-admin` architecture—environment config, singleton init, Drizzle/PostgreSQL schema, non-fatal `sendFcmNotification()` with in-place replacement & stale-token pruning, advisory-locked token upload/delete routes, and integration test checklist.
- [implementation-template.js](./references/implementation-template.js): Ready-to-use Expo React Native client template using the v22+/v27+ modular API, Android 13+ permission flow, foreground/background/cold-start listeners, and live event logger.
- [check-setup.js](./scripts/check-setup.js): Automated pre-build CLI validator for `google-services.json`, `app.json`, ProGuard rules, `package.json`, legacy API usage, and `eas.json`.

---

## Step-by-Step Workflow

### Phase 1: Mobile Client Setup (Expo EAS)

1. **Install Dependencies**:
   ```bash
   npx expo install @react-native-firebase/app @react-native-firebase/messaging expo-build-properties expo-clipboard
   ```
2. **Add Firebase Credentials**:
   - Register your Android app in Firebase Console with your exact `android.package` (e.g., `com.example.app`).
   - Place `google-services.json` in the root of your Expo project.
3. **Configure `app.json`**:
   ```json
   {
     "expo": {
       "android": {
         "package": "com.example.app",
         "googleServicesFile": "./google-services.json"
       },
       "plugins": [
         "@react-native-firebase/app",
         "@react-native-firebase/messaging",
         [
           "expo-build-properties",
           {
             "android": {
               "extraProguardRules": "-keep class com.google.firebase.** { *; }\n-dontwarn com.google.firebase.**\n-keep class com.google.android.gms.** { *; }\n-dontwarn com.google.android.gms.**\n-keep class io.invertase.firebase.** { *; }\n-dontwarn io.invertase.firebase.**"
             }
           }
         ]
       ]
     }
   }
   ```
4. **Configure `eas.json` for Standalone APK Testing**:
   ```json
   {
     "cli": { "version": ">= 14.0.0" },
     "build": {
       "preview": {
         "distribution": "internal",
         "android": { "buildType": "apk" }
       }
     }
   }
   ```
5. **Register Background Message Handler (`index.js`)**:
   ```javascript
   import { registerRootComponent } from 'expo';
   import { getMessaging, setBackgroundMessageHandler } from '@react-native-firebase/messaging';
   import App from './App';

   try {
     const messaging = getMessaging();
     setBackgroundMessageHandler(messaging, async (remoteMessage) => {
       console.log('[FCM Background] Received:', remoteMessage);
     });
   } catch (err) {
     console.log('[FCM Background] Registration error:', err);
   }

   registerRootComponent(App);
   ```
6. **Wire Token Retrieval & Listeners (`App.js`)**:
   - Follow [references/implementation-template.js](./references/implementation-template.js) for Android 13+ permissions, `getToken`, `onMessage`, `onNotificationOpenedApp`, `getInitialNotification`, and `onTokenRefresh`.

### Phase 2: Backend Dispatch & Token Lifecycle (`firebase-admin`)

1. Install `firebase-admin` in your Node.js/Next.js backend.
2. Implement the singleton initializer, `sendFcmNotification()`, and token registration/deregistration routes documented in [references/backend-fcm-v1-dispatch.md](./references/backend-fcm-v1-dispatch.md).
3. On mobile login and `onTokenRefresh`, `POST` the native FCM token to `/api/v1/notification/upload-token`; on logout, call `DELETE /api/v1/notification/token`.

### Phase 3: Automated Verification & EAS Build

1. Run the setup validator against your mobile project directory:
   ```bash
   node scripts/check-setup.js /path/to/mobile-project
   ```
2. Verify Metro bundling before cloud builds:
   ```bash
   npx expo export --platform android
   ```
3. Trigger the EAS preview APK build:
   ```bash
   eas build -p android --profile preview
   ```
4. Run your backend notification lifecycle tests (auth guards, single-device overwrite, dry-run short-circuit, logout deletion) as detailed in [references/backend-fcm-v1-dispatch.md](./references/backend-fcm-v1-dispatch.md).
