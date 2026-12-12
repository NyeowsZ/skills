---
name: expo-dual-runtime-and-media-pipeline
description: >-
  Production Expo / React Native architecture for shipping custom native modules and
  strictly-budgeted media assets without breaking Expo Go developer velocity. Covers
  (1) TurboModuleRegistry + NativeModules runtime feature detection with memoized lazy
  require() so custom native TurboModule libraries degrade cleanly to no-ops in Expo Go,
  (2) two-pass ceiling-guarded WebP image compression via expo-image-manipulator with
  exact base64 binary byte calculation, and (3) automated Sharp SVG-to-Android-adaptive-icon
  and splash generation paired with an app.config.js raster icon guard.
compatibility: Expo SDK 51+ / React Native 0.74+ / TypeScript / expo-image-manipulator / sharp / Node.js 18+
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Expo Dual-Runtime & Media Pipeline (`expo-dual-runtime-and-media-pipeline`)

A production-tested architecture for Expo React Native apps that need **custom native TurboModules** in standalone/EAS builds while preserving **instant Expo Go UI development**, alongside **strictly-budgeted client-side WebP image compression** and **deterministic Sharp icon/splash asset generation**.

> **Note on Firebase / FCM**: For Firebase-specific native setup (`google-services.json`, ProGuard rules, `@react-native-firebase` v22+ modular API, and EAS APK crash debugging), pair this skill with the sibling **`expo-fcm`** skill. This skill focuses on the reusable dual-runtime TurboModule bridge pattern for *any* native module, plus the WebP compression and Sharp icon pipelines.

---

## When to Use This Skill

- Adding any custom native library (e.g., `@react-native-firebase/*`, Google Sign-In, Bluetooth/BLE, custom camera/biometric TurboModules) to an Expo app without breaking `npx expo start` in **Expo Go**.
- Fixing `[runtime not ready]: Error: Native module <Name> is not registered` crashes caused by `TurboModuleRegistry.getEnforcing(...)` inside Expo Go.
- Guarding headless background handlers in `index.js` so they only register when the native binary actually contains the module.
- Compressing mobile camera photos or tall scrolling screenshots client-side to WebP under a hard backend payload ceiling (e.g., `< 110 KB`) using `expo-image-manipulator`.
- Generating `1024×1024` app icons, Android adaptive foreground/background/monochrome layers with safe-zone insets, splash emblems, and favicons from a single SVG source across one or more apps in a monorepo.
- Preventing Expo prebuild / EAS Build failures caused by `.svg` paths in `app.json` `expo.icon` using an `app.config.js` raster guard.

---

## Core Invariants & Non-Negotiable Gotchas

1. **Never Top-Level `import` Custom Native Libraries**: Static ES6 `import` statements execute at Metro bundle initialization time before any React component mounts. If the imported package calls `TurboModuleRegistry.getEnforcing(...)`, Expo Go crashes immediately with a fatal red screen. Always gate with `TurboModuleRegistry.get?.(...)` + `NativeModules` and load via memoized lazy `require()`.
2. **Distinguish `undefined` vs `null` in Lazy Module Caches**: Initialize the module cache to `undefined` (not yet resolved) and store `null` on failure or absence so subsequent calls short-circuit without repeatedly hitting `require()` or spamming warnings.
3. **Always Return Safe No-Op Contracts**: When the native module is absent (Expo Go or web), permission helpers must return `false`, token/value getters must return `null`, and event listeners must return `() => {}` so UI components remain 100% runtime-agnostic.
4. **Compute Exact Binary Bytes from Base64**: `base64.length` overestimates binary size by ~33% and data URI prefixes (`data:image/webp;base64,`) skew length checks. Strip the prefix and whitespace, account for `=` / `==` padding, and compute `Math.floor((pureBase64.length * 3) / 4) - padding`.
5. **Never Upscale Small Images**: Only push a `{ resize }` action to `expo-image-manipulator` when the source dimension exceeds the target cap (or when source dimensions are unknown). Always pair a primary pass with a second-pass fallback and a hard ceiling `throw`.
6. **Respect Android Adaptive Icon Safe Zones**: Center a `640×640` emblem at `(192, 192)` on a `1024×1024` transparent canvas (`62.5%` coverage) so launcher masks (circle, squircle, teardrop) never clip the logo.
7. **Guard `expo.icon` Against `.svg` in `app.config.js`**: Native build toolchains (`expo prebuild`, `sharp`, EAS Build) require raster PNGs for `expo.icon`. Intercept `.svg` paths in `app.config.js` and map them to the generated `1024×1024` PNG.

---

## Progressive Disclosure Reference Architecture

Deep implementation templates, geometry math, lifecycle diagrams, and verification checklists are organized into three modular references:

- [01-dual-runtime-turbomodule-bridge.md](./references/01-dual-runtime-turbomodule-bridge.md): `TurboModuleRegistry.get?.()` + `NativeModules` feature detection, memoized lazy `require()` bridge factory, guarded `index.js` headless task registration, safe no-op return contracts, and Expo Go vs. EAS runtime matrix.
- [02-two-pass-webp-image-compression.md](./references/02-two-pass-webp-image-compression.md): Exact `getBase64ByteLength()` math, width-capped (OCR/screenshot) vs. longest-side-capped (camera/proof) resize strategies, automatic two-pass fallback, and hard payload ceiling enforcement with `expo-image-manipulator`.
- [03-sharp-adaptive-icons-and-raster-guard.md](./references/03-sharp-adaptive-icons-and-raster-guard.md): Android adaptive icon safe-zone geometry (`1024×1024` canvas, `640×640` emblem at `192, 192`), multi-variant `sharp` SVG-to-PNG generator script, and dynamic `app.config.js` raster icon guard.

---

## Procedural Workflow (4 Phases)

```mermaid
flowchart TD
    P1["Phase 1: Dual-Runtime Native Bridge & Guarded index.js"] --> P2["Phase 2: Ceiling-Guarded WebP Image Pipeline"]
    P2 --> P3["Phase 3: Sharp Adaptive Icon & Splash Generator"]
    P3 --> P4["Phase 4: app.config.js Raster Guard & Dual-Target Verification"]
```

### Phase 1: Dual-Runtime Native Bridge & Guarded `index.js`
1. Identify the native TurboModule and legacy `NativeModules` names for each custom native dependency.
2. Replace all top-level static `import` statements of custom native packages with a memoized lazy `require()` service gated on `Platform.OS !== 'web'` and `TurboModuleRegistry.get?.(...) || NativeModules?.<LegacyName>`.
3. Wrap any headless background task registration in `index.js` with the same runtime guard before `registerRootComponent(App)`.
4. See [01-dual-runtime-turbomodule-bridge.md](./references/01-dual-runtime-turbomodule-bridge.md).

### Phase 2: Ceiling-Guarded WebP Image Pipeline
1. Install `expo-image-manipulator` and implement `getBase64ByteLength()` to measure exact decoded binary bytes.
2. Choose the resize strategy per upload surface: **width-capped** (e.g., `780px` at `0.5` quality, fallback `600px` at `0.35`) for tall portrait OCR screenshots, or **longest-side-capped** (e.g., `800px` at `0.8` quality, fallback `0.6`) for high-detail camera proof photos.
3. Enforce the hard payload ceiling (e.g., `110 * 1024` bytes) after Pass 2 so oversized uploads fail fast on-device before hitting the API.
4. See [02-two-pass-webp-image-compression.md](./references/02-two-pass-webp-image-compression.md).

### Phase 3: Sharp Adaptive Icon & Splash Generator
1. Maintain a single source SVG emblem (with optional light/dark and all-white monochrome variants).
2. Add a `scripts/generate-icons.js` script using `sharp` to emit `icon.png`, `android-icon-foreground.png`, `android-icon-background.png`, `android-icon-monochrome.png`, `splash-icon.png` (`228×228`), and `favicon.png` (`48×48`).
3. Fan out outputs across monorepo apps (guarded with `fs.existsSync()`) so brand assets stay synchronized from one command.
4. See [03-sharp-adaptive-icons-and-raster-guard.md](./references/03-sharp-adaptive-icons-and-raster-guard.md).

### Phase 4: `app.config.js` Raster Guard & Dual-Target Verification
1. Add the dynamic `app.config.js` wrapper to map any `.svg` `config.icon` reference to `./assets/images/icon.png`.
2. Verify **Expo Go**: run `npx expo start`, open in Expo Go, and confirm zero TurboModule errors and full UI/API/compression functionality.
3. Verify **Standalone / EAS Build**: run `npx expo prebuild --clean` or `eas build -p android --profile preview` and confirm native modules activate, adaptive icons render without clipping, and raster icon checks pass.
