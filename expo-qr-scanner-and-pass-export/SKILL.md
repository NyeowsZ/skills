---
name: expo-qr-scanner-and-pass-export
description: >-
  Production patterns for cross-platform QR scanning (live camera and gallery image
  uploads) and offscreen branded QR pass gallery export in Expo / React Native and Web.
  Covers multi-pass hybrid image decoding (expo-camera scanFromURLAsync fast path,
  expo-image-manipulator normalization, pure-JS upng-js + RGBA alpha-over-white
  ISO/IEC 18004 quiet-zone padding, jsQR inversion fallback, 2x2 box-filter moire
  downscaling, and Web HTMLCanvasElement rendering), race-free AbortController
  camera/upload controllers with AppState/BackHandler/permission settings handling,
  deterministic match disambiguation, and offscreen react-native-view-shot +
  expo-media-library pass export with guaranteed tmpfile cleanup.
compatibility: >-
  Expo SDK 52+ / React Native / TypeScript / expo-camera / expo-image-manipulator /
  expo-image-picker / expo-media-library / react-native-view-shot /
  react-native-qrcode-svg / upng-js / jsqr
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Expo QR Scanner & Branded Pass Export (`expo-qr-scanner-and-pass-export`)

A production-tested architecture for reliable **end-to-end QR code workflows** across Expo / React Native (Android, iOS) and Web:

1. **Multi-Pass Hybrid Gallery QR Decoder**: Decodes real-world screenshots, tightly cropped 1:1 QR PNGs, transparent dark-mode codes, inverted codes, and close-up photos with screen moire that routinely defeat vanilla `expo-camera` `scanFromURLAsync`.
2. **Race-Free Camera & Upload Scan Controller**: Coordinates live `CameraView` scanning and `expo-image-picker` uploads through a single-in-flight `AbortController` lock, `AppState` foreground gating, permanent-denial settings deep-linking, Android `BackHandler`, and deterministic match disambiguation.
3. **Offscreen Branded QR Pass Export**: Renders an ISO/IEC 18004 quiet-zone compliant QR pass offscreen via `react-native-view-shot` (`useRenderInContext: true`, `result: 'tmpfile'`) and saves it to the device gallery via `expo-media-library` with guaranteed temporary-file cleanup.

---

## When to Use This Skill

- Building or debugging a gallery QR image upload scanner in Expo / React Native where `Camera.scanFromURLAsync` misses tightly cropped, transparent, inverted, oversized, or low-contrast QR codes.
- Adding cross-platform (Android, iOS, and Web) image QR decoding without relying on Node `Buffer` polyfills or native C++ barcode forks.
- Implementing a live `CameraView` modal/sheet that suffers from duplicate scan callbacks, race conditions between live camera scans and gallery uploads, leaked Android camera sessions on backgrounding, or broken permission recovery after "Don't ask again".
- Resolving scanned QR codes against records where historical/cancelled entities share the same tracking or ticket identifier.
- Generating downloadable, branded QR pass images (with SVG logos and `react-native-qrcode-svg`) and saving them to the user's photo gallery without UI flicker, blank SVG captures, or cached tmpfile leaks.

---

## Core Invariants & Non-Negotiable Gotchas

1. **Quiet-Zone & Alpha-Over-White Padding (ISO/IEC 18004)**: Native ML Kit, Apple Vision, Web `BarcodeDetector`, and `jsQR` frequently return zero hits when a QR code fills the image edge-to-edge (1:1 crop) or has a transparent background (rendered black by native decoders). Always composite RGBA onto solid white (`#FFFFFF`) and add a quiet-zone border of `max(48px, round(max(w, h) * 0.30))` on all four sides.
2. **Pure-JS Base64 & Copy-Safe `ArrayBuffer` on Hermes**: Never assume Node's `Buffer` exists or pass `Uint8Array.buffer` directly to `UPNG.decode`/`UPNG.encode` (views may carry a non-zero `byteOffset` or oversized backing slab). Use zero-dependency lookup-table base64 helpers (`0x3000`-byte chunking, a multiple of 3) and copy typed arrays into exact-length `ArrayBuffer` instances.
3. **2x2 Box-Filter Moire Downscaling + `attemptBoth` Inversion**: Close-up photographs of screens introduce pixel-grid moire and oversized finder patterns; dark-theme exports produce light-on-dark QR codes. Pair `jsQR(..., { inversionAttempts: 'attemptBoth' })` with a 2x2 box-filter half-scale pass (`(s00 + s01 + s10 + s11) >> 2`) whenever `max(paddedWidth, paddedHeight) >= 480`.
4. **Always Close Web `ImageBitmap`**: On Web (`scanPaddedWeb`), call `bitmap.close()` inside a `finally` block to avoid leaking GPU texture memory, and set `ctx.imageSmoothingEnabled = scale < 1` so upscaled low-res QR modules keep razor-sharp edges.
5. **Single-In-Flight `AbortController` Lock**: Live `onBarcodeScanned` fires on every video frame. Gate both live scans and gallery uploads behind a single `attemptRef: RefObject<AbortController | null>`. Keep `attemptRef.current` held while displaying an error/notice banner so the camera cannot re-trigger an infinite loop on the same unreadable code; release it only on picker cancel, explicit `resetScanner()`, or sheet close/unmount.
6. **Foreground-Only `CameraView` Mounting**: Mount `<CameraView>` only when `canUseCamera && isOpen && !isClosing && appState === 'active' && !!permission?.granted && !cameraError && !activity && !notice`. Re-query `Camera.getCameraPermissionsAsync()` whenever `AppState` returns to `'active'` so users returning from `Linking.openSettings()` recover seamlessly.
7. **Offscreen `ViewShot` Layout & `useRenderInContext: true`**: Never hide the capture surface with `display: 'none'` or `opacity: 0` (native rasterizers skip or blank invisible views). Position the capture layer behind the opaque root UI (`position: 'absolute', top: 0, left: 0, right: 0`) with `pointerEvents="none"`, `accessibilityElementsHidden`, and `importantForAccessibility="no-hide-descendants"`, and enable `useRenderInContext: true` so SVG QR codes and vector logos render reliably.
8. **Guaranteed `releaseCapture(imageUri)` in `finally` & Stale-Ref Guard**: Always key the offscreen pass by `qrValue`, verify `captureRef.current === captureInstance` after `await MediaLibrary.requestPermissionsAsync()`, and call `releaseCapture(imageUri)` in `finally` so temporary PNG files never accumulate in app cache.

---

## Progressive Disclosure Reference Architecture

Deep implementation code, pixel math, state machines, and verification checklists are organized into three focused references:

- [01-hybrid-gallery-qr-decoder.md](./references/01-hybrid-gallery-qr-decoder.md): Multi-pass hybrid image QR decoder (`scanQrImageFromAsset`, `scanPaddedNative`, `scanPaddedWeb`, `scanPaddedPngBytes`, `padRgbaOverWhite`, `downscaleRgbaHalf`, pure-JS base64 helpers, tuning table, and Node.js unit-testability).
- [02-race-free-camera-and-upload-controller.md](./references/02-race-free-camera-and-upload-controller.md): Race-free `useQrScanController` hook (`AbortController` lock, `AppState` camera gating, `canAskAgain === false` -> `Linking.openSettings()`, Android `BackHandler`, native-driver sheet/laser animations), `CameraView` modal wiring, Expo plugin config, and deterministic `resolveQrMatches` disambiguation.
- [03-offscreen-qr-pass-export.md](./references/03-offscreen-qr-pass-export.md): ISO-padded `QrCodeFrame`, offscreen `QrPassGalleryImage` (`ViewShot` with `useRenderInContext: true` & `result: 'tmpfile'`), `handleSavePhoto` (`MediaLibrary.Asset.create`, ref-identity guard, minimum loading smoothing, `releaseCapture` cleanup), and animated morphing save button.

---

## Procedural Workflow (5 Phases)

```mermaid
flowchart TD
    P1["Phase 1: Packages & Expo Config Plugins"] --> P2["Phase 2: Hybrid Gallery QR Decoder (qrImageScanner.ts)"]
    P2 --> P3["Phase 3: Race-Free Scan Controller & Match Resolution"]
    P3 --> P4["Phase 4: Offscreen Branded QR Pass & MediaLibrary Export"]
    P4 --> P5["Phase 5: Cross-Platform & Round-Trip Verification"]
```

### Phase 1: Packages & Expo Config Plugins
1. Install scanner dependencies (`expo-camera`, `expo-image-manipulator`, `expo-image-picker`, `upng-js`, `jsqr`, `@types/upng-js`) and pass-export dependencies (`react-native-view-shot`, `expo-media-library`, `react-native-qrcode-svg`, `react-native-svg`).
2. Configure the `expo-camera` config plugin in `app.json` / `app.config.js` with `cameraPermission`, `recordAudioAndroid: false`, and `barcodeScannerEnabled: true`.
3. Rebuild your Expo development client / native binary (`npx expo prebuild` or EAS Build) whenever native permissions or plugins change.

### Phase 2: Multi-Pass Hybrid Gallery QR Decoder
1. Implement `src/utils/qrImageScanner.ts` with pure-JS base64 utilities (`base64ToUint8Array`, `uint8ArrayToBase64`), `padRgbaOverWhite`, `downscaleRgbaHalf`, and `scanPaddedPngBytes`.
2. Wire `scanQrImageFromAsset` to run `scanFromURLAsync` as the zero-overhead fast path, falling back to `scanPaddedWeb` on Web and `scanPaddedNative` (`ImageManipulator.manipulateAsync` -> `scanPaddedPngBytes`) on Android/iOS.
3. Propagate `AbortSignal` across every async step and preserve the initial error if fallback decoding yields no codes.
4. Follow [01-hybrid-gallery-qr-decoder.md](./references/01-hybrid-gallery-qr-decoder.md) for the complete drop-in module and geometry constants.

### Phase 3: Race-Free Camera & Upload Controller + Disambiguation
1. Implement `src/hooks/useQrScanController.ts` with the single-in-flight `attemptRef` (`AbortController`), `cameraIsVisible` composite gate, `AppState` foreground listener, OS settings recovery (`Linking.openSettings()`), Android `BackHandler`, and native-driver animations.
2. Implement deterministic lookup resolution (`resolveQrMatches`) to distinguish `found`, `ambiguous`, and `not-found` without silently picking cancelled/historical records.
3. Mount `<CameraView>` strictly behind `cameraIsVisible` and wire the upload button to `handleUploadQrImage`.
4. Follow [02-race-free-camera-and-upload-controller.md](./references/02-race-free-camera-and-upload-controller.md).

### Phase 4: Offscreen Branded QR Pass & MediaLibrary Export
1. Build an authoritative `QrCodeFrame` component with an explicit white quiet zone (`20px` padding around a `168px` QR matrix) and memoized `<QRCode />`.
2. Build `QrPassGalleryImage` wrapped in `<ViewShot options={{ format: 'png', result: 'tmpfile', fileName: 'branded_pass', useRenderInContext: true }}>` and mount it behind the main opaque screen container (`pointerEvents="none"`, hidden from accessibility).
3. Implement `handleSavePhoto` with a synchronous `saveInProgress` ref lock, `MediaLibrary.requestPermissionsAsync()`, post-permission ref-identity check, `MediaLibrary.Asset.create(imageUri)`, minimum loading smoothing (`650ms`), and `releaseCapture(imageUri)` in `finally`.
4. Follow [03-offscreen-qr-pass-export.md](./references/03-offscreen-qr-pass-export.md).

### Phase 5: Cross-Platform & Round-Trip Verification
1. Unit-test `scanPaddedPngBytes` directly in Node.js against tightly cropped, transparent, inverted, and noisy PNG fixtures.
2. Verify live camera scanning, permission denial -> OS Settings recovery, backgrounding/foregrounding, and rapid close cancellation on physical devices.
3. Run an end-to-end round-trip check: export a branded QR pass via `handleSavePhoto`, inspect the saved PNG in the device gallery, then select that exact gallery image in the scanner modal and confirm fast-path decoding succeeds on the first pass.
