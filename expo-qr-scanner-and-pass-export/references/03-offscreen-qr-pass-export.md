# 03 — Offscreen Branded QR Pass Capture & MediaLibrary Export

This reference details how to render a scannable, branded QR pass offscreen using `react-native-view-shot` and export it reliably to the user's photo gallery with `expo-media-library`, complete with ISO quiet-zone framing, SVG rasterization fidelity, race-free permission handling, minimum loading smoothing, and guaranteed temporary-file cleanup.

---

## 1. Required Packages

```bash
npx expo install expo-media-library react-native-svg
npm install react-native-view-shot react-native-qrcode-svg
# Optional (for morphing pill-to-circle save feedback button):
npx expo install react-native-reanimated
```

> **Expo SDK `expo-media-library` API Note**:
> - **Modern Expo SDK (default export in SDK 54+/58+, formerly `expo-media-library/next`)**: Call `await MediaLibrary.Asset.create(imageUri)`.
> - **Legacy Expo SDK (`expo-media-library/legacy` or SDK 52/53)**: Call `await MediaLibrary.saveToLibraryAsync(imageUri)` or `await MediaLibrary.createAssetAsync(imageUri)`.
> Check your installed `expo-media-library` TypeScript definitions and configure any required iOS `NSPhotoLibraryAddUsageDescription` / Android media permissions via the `expo-media-library` config plugin if targeting store builds.

---

## 2. Export Pipeline & Offscreen Layering

```mermaid
flowchart TD
    T["User taps Save Pass"] --> G1{"saveInProgress.current || passSaved?"}
    G1 -->|"Yes"| STOP["No-op (idempotent)"]
    G1 -->|"No"| G2{"Platform.OS === 'web'?"}
    G2 -->|"Yes"| WEB["Set graceful unavailable error"]
    G2 -->|"No"| G3{"captureRef.current ready?"}
    G3 -->|"No"| WAIT["Set 'Still preparing' error"]
    G3 -->|"Yes"| LOCK["saveInProgress = true; savingStartedAt = Date.now()"]
    LOCK --> PERM["await MediaLibrary.requestPermissionsAsync()"]
    PERM -->|"!granted"| ERR1["Set permission denied error"]
    PERM -->|"granted"| STALE{"captureRef.current === capturedInstance?"}
    STALE -->|"No (pass changed)"| ERR2["Abort stale export"]
    STALE -->|"Yes"| CAP["imageUri = await galleryImage.capture()"]
    CAP --> SAVE["await MediaLibrary.Asset.create(imageUri)"]
    SAVE --> SMOOTH["Pad remaining time up to MIN_SAVE_LOADING_MS (650ms)"]
    SMOOTH --> DONE["setSavedQrValue(qrValue)"]
    ERR1 --> FIN["finally: if (imageUri) releaseCapture(imageUri); unlock & stop loading"]
    ERR2 --> FIN
    DONE --> FIN
```

---

## 3. Authoritative Quiet-Zone QR Frame (`QrCodeFrame.tsx`)

Exported passes are only useful if scanners can read them on the first pass. Guarantee an explicit ISO/IEC 18004 quiet zone directly inside your reusable `QrCodeFrame`:

- **Geometry**: `QR_SIZE = 168`, `FRAME_SIZE = 208` -> **`20px` pure white quiet zone on all four sides** inside a crisp light border.
- **High Contrast**: Dark `#0f172a` modules on `#ffffff` background (never transparent).
- **Memoization**: Wrap `<QRCode />` in `useMemo(..., [value])` so sibling animations, countdowns, or privacy toggles never re-compute the QR SVG matrix.
- **State Overlays**: Support dimmed overlays (`completed` / `expired`) on the live screen while omitting `overlayState` in the offscreen gallery export component.

```tsx
import React, { useMemo } from 'react';
import { View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';

export type QrOverlayState = 'completed' | 'expired';

export interface QrCodeFrameProps {
  readonly value: string;
  readonly overlayState?: QrOverlayState;
  readonly completedBadge?: React.ReactNode;
  readonly expiredBadge?: React.ReactNode;
}

const QR_SIZE = 168;
const FRAME_SIZE = 208; // 168px QR + 20px quiet zone on all 4 sides

export const QrCodeFrame: React.FC<QrCodeFrameProps> = ({
  value,
  overlayState,
  completedBadge,
  expiredBadge,
}) => {
  const isDimmed = Boolean(overlayState);

  const memoizedQr = useMemo(
    () => (
      <QRCode
        value={value}
        size={QR_SIZE}
        color="#0f172a"
        backgroundColor="#ffffff"
      />
    ),
    [value]
  );

  return (
    <View style={{ width: '100%', alignItems: 'center', justifyContent: 'center', paddingVertical: 20 }}>
      <View
        style={{
          width: FRAME_SIZE,
          height: FRAME_SIZE,
          backgroundColor: '#ffffff',
          borderRadius: 16,
          borderWidth: 1,
          borderColor: '#edf2f7',
          padding: 20,
          alignItems: 'center',
          justifyContent: 'center',
          position: 'relative',
        }}
      >
        <View style={{ opacity: isDimmed ? 0.08 : 1 }}>{memoizedQr}</View>

        {overlayState === 'completed' && completedBadge && (
          <View style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center' }}>
            {completedBadge}
          </View>
        )}

        {overlayState === 'expired' && expiredBadge && (
          <View style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center' }}>
            {expiredBadge}
          </View>
        )}
      </View>
    </View>
  );
};
```

---

## 4. Offscreen Branded Pass Surface (`QrPassGalleryImage.tsx`)

### Why Behind-Screen Absolute Layering Beats `opacity: 0` or `display: 'none'`

- `display: 'none'` skips native layout completely -> `capture()` fails or outputs a `0x0` image.
- `opacity: 0` causes iOS/Android hardware compositors to skip or output a blank/transparent bitmap.
- Rendering `<QrPassGalleryImage>` **first** inside the root container with `position: 'absolute', top: 0, left: 0, right: 0`—behind an opaque `flex: 1` foreground container—gives the capture view real full-width native layout while keeping it 100% invisible to users.
- Setting `pointerEvents="none"`, `accessibilityElementsHidden` (iOS), and `importantForAccessibility="no-hide-descendants"` (Android) ensures touches and screen readers (VoiceOver/TalkBack) never interact with the hidden export surface.
- **`useRenderInContext: true`**: Instructs `react-native-view-shot` to draw via the native graphics context instead of a screen snapshot, which is critical for crisp rasterization of `react-native-svg` (`QRCode`, brand logo) on offscreen/occluded views.
- **`result: 'tmpfile'`**: Writes the PNG directly to native temporary storage and passes only a lightweight `file://` URI over the React Native bridge instead of megabytes of base64 text.

```tsx
import type { Ref } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import ViewShot, { type ViewShotRef } from 'react-native-view-shot';
import { QrCodeFrame } from './QrCodeFrame';

export interface QrPassGalleryImageProps {
  captureRef: Ref<ViewShotRef>;
  brandName: string;
  logo?: React.ReactNode;
  ticketCode: string;
  qrValue: string;
  subtitle?: string;
  itemName?: string;
  amountLabel: string;
  formattedAmount?: string;
}

export function QrPassGalleryImage({
  captureRef,
  brandName,
  logo,
  ticketCode,
  qrValue,
  subtitle = 'Present this QR code at the counter',
  itemName,
  amountLabel,
  formattedAmount,
}: QrPassGalleryImageProps) {
  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.captureLayer}
    >
      <ViewShot
        ref={captureRef}
        options={{
          format: 'png',
          result: 'tmpfile',
          fileName: 'branded_qr_pass',
          useRenderInContext: true,
        }}
        style={styles.canvas}
      >
        <View style={styles.header}>
          {logo}
          <Text style={styles.brandText}>{brandName}</Text>
        </View>

        <View style={styles.body}>
          <View style={styles.card}>
            <View style={styles.ticketHeader}>
              <Text style={styles.ticketLabel}>PASS CODE</Text>
              <Text style={styles.ticketValue}>{ticketCode}</Text>
            </View>

            <QrCodeFrame value={qrValue} />

            <Text style={styles.subtitle}>{subtitle}</Text>
          </View>

          {itemName && (
            <View style={styles.detailsCard}>
              <Text style={styles.sectionTitle}>DETAILS</Text>
              <Text style={styles.itemName}>{itemName}</Text>
              {formattedAmount !== undefined && (
                <View style={styles.amountRow}>
                  <Text style={styles.amountLabel}>{amountLabel}</Text>
                  <Text style={styles.amountValue}>{formattedAmount}</Text>
                </View>
              )}
            </View>
          )}
        </View>
      </ViewShot>
    </View>
  );
}

const styles = StyleSheet.create({
  captureLayer: { position: 'absolute', top: 0, left: 0, right: 0 },
  canvas: { backgroundColor: '#2563eb' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 20,
    paddingVertical: 24,
  },
  brandText: { fontSize: 20, fontWeight: '700', lineHeight: 26, color: '#ffffff' },
  body: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    backgroundColor: '#f1f5f9',
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 12,
  },
  card: {
    marginBottom: 14,
    width: '100%',
    alignItems: 'center',
    borderRadius: 20,
    borderWidth: 1,
    borderColor: '#edf2f7',
    backgroundColor: '#ffffff',
    padding: 20,
  },
  ticketHeader: {
    width: '100%',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#f1f5f9',
    paddingBottom: 16,
  },
  ticketLabel: { fontSize: 11, fontWeight: '700', letterSpacing: 0.65, color: '#94a3b8' },
  ticketValue: {
    marginTop: 4,
    fontFamily: 'monospace',
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: 0.5,
    color: '#0f172a',
  },
  subtitle: {
    maxWidth: 260,
    textAlign: 'center',
    fontSize: 12.5,
    lineHeight: 18,
    color: '#64748b',
  },
  detailsCard: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#edf2f7',
    backgroundColor: '#ffffff',
    padding: 16,
  },
  sectionTitle: { fontSize: 11, fontWeight: '700', letterSpacing: 0.65, color: '#94a3b8' },
  itemName: { marginTop: 8, fontSize: 15, fontWeight: '700', color: '#0f172a' },
  amountRow: {
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: '#f1f5f9',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  amountLabel: { fontSize: 13, color: '#64748b' },
  amountValue: { fontSize: 15, fontWeight: '700', color: '#0f172a' },
});
```

---

## 5. Safe Export Handler (`handleSavePhoto`) & Screen Mounting

Mount `<QrPassGalleryImage key={qrValue} ... />` **first** in the root container behind the opaque screen view, and only when the pass data is ready and active:

```tsx
import { useRef, useState } from 'react';
import { Platform, View } from 'react-native';
import * as MediaLibrary from 'expo-media-library';
import { releaseCapture, type ViewShotRef } from 'react-native-view-shot';
import { QrPassGalleryImage } from './QrPassGalleryImage';

const MIN_SAVE_LOADING_MS = 650;

export function useQrPassExport(qrValue: string) {
  const [isSavingPass, setIsSavingPass] = useState(false);
  const [savedQrValue, setSavedQrValue] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveInProgress = useRef(false);
  const galleryImageRef = useRef<ViewShotRef | null>(null);

  // Scoping saved state to qrValue automatically resets the button if the pass changes.
  const passSaved = savedQrValue === qrValue;

  const handleSavePhoto = async () => {
    if (saveInProgress.current || passSaved) return;

    if (Platform.OS === 'web') {
      setSaveError('Saving to the device gallery is only available in the mobile app.');
      return;
    }

    const galleryImage = galleryImageRef.current;
    if (!galleryImage) {
      setSaveError('QR pass is still preparing. Try again in a moment.');
      return;
    }

    saveInProgress.current = true;
    const savingStartedAt = Date.now();
    setIsSavingPass(true);
    setSaveError(null);
    let imageUri: string | undefined;

    try {
      const permission = await MediaLibrary.requestPermissionsAsync();
      if (!permission.granted) {
        setSaveError('Allow photo library access to save this QR pass.');
        return;
      }

      // Guard against the pass unmounting or re-keying while the OS permission sheet was open.
      if (galleryImageRef.current !== galleryImage) {
        setSaveError('QR pass updated while requesting permission. Please try again.');
        return;
      }

      imageUri = await galleryImage.capture();
      await MediaLibrary.Asset.create(imageUri);

      // Smooth out ultra-fast captures so loading-to-checkmark animations never flicker.
      const remainingLoadingTime = MIN_SAVE_LOADING_MS - (Date.now() - savingStartedAt);
      if (remainingLoadingTime > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, remainingLoadingTime));
      }

      setSavedQrValue(qrValue);
    } catch {
      setSaveError('Could not save the QR pass to your gallery. Please try again.');
    } finally {
      if (imageUri) releaseCapture(imageUri);
      saveInProgress.current = false;
      setIsSavingPass(false);
    }
  };

  return {
    galleryImageRef,
    isSavingPass,
    passSaved,
    saveError,
    handleSavePhoto,
  };
}
```

### Root Screen Layer Order

```tsx
<View style={{ flex: 1, backgroundColor: '#215CD4' }}>
  {/* 1. Offscreen capture layer (mounted behind opaque UI, keyed by qrValue) */}
  {Platform.OS !== 'web' && isPassReady && !isPassCompleted && (
    <QrPassGalleryImage
      key={qrValue}
      captureRef={galleryImageRef}
      brandName="AcmeApp"
      ticketCode={ticketCode}
      qrValue={qrValue}
      itemName={itemName}
      amountLabel="Total"
      formattedAmount={formattedAmount}
    />
  )}

  {/* 2. Opaque visible screen container that completely covers the capture layer */}
  <View style={{ flex: 1, backgroundColor: '#215CD4' }}>
    {/* Header, ScrollView, visible QrCodeFrame, QrSaveButton, and saveError alert */}
  </View>
</View>
```

---

## 6. Optional UX Polish: Morphing Save Button & Privacy Decoupling

1. **Minimum Loading Smoothing (`MIN_SAVE_LOADING_MS = 650`)**: Local ViewShot + MediaLibrary writes often complete in `40–120ms`. Without a minimum loading floor, a spinner button flashes abruptly into a green checkmark and looks glitchy. Computing `MIN_SAVE_LOADING_MS - (Date.now() - savingStartedAt)` only delays when capture finishes faster than 650ms.
2. **Reanimated Morphing Button**: Collapse the full-width button (`availableWidth` captured via `onLayout`) into a `48x48` circle while `saving` or `saved`, animate an SVG spinner with `withRepeat` (cancelled in cleanup via `cancelAnimation(spin)`), and draw the checkmark via animated `strokeDashoffset` (`24 -> 0`) on `Animated.createAnimatedComponent(Path)`. Announce state changes via `accessibilityLabel`, `accessibilityState={{ busy: saving, disabled: !idle }}`, and `accessibilityLiveRegion="polite"`.
3. **Privacy-Aware On-Screen vs. Exported Layout**: Because `<QrPassGalleryImage>` is separate from the visible screen card, you can mask sensitive fields on-screen by default (e.g., `'••••••••••••'` with an eye-toggle for shoulder-surfing protection) while deciding explicitly whether exported gallery passes display full item details or remain redacted.

---

## 7. Verification Checklist

- [ ] Saved PNG appears in the device's Photos / Gallery app with crisp SVG logo, monospace ticket code, and unclipped `20px` white QR quiet zone (not blank or cropped).
- [ ] On-screen pass UI shows zero flicker or peeking from the offscreen `QrPassGalleryImage` layer on both portrait and small-screen devices.
- [ ] Screen readers (TalkBack / VoiceOver) completely ignore the hidden `QrPassGalleryImage` subtree.
- [ ] Double-tapping **Save Pass** only triggers one capture and saves one photo.
- [ ] Switching to a different pass (`qrValue` changes) resets `passSaved` to `false` and remounts `QrPassGalleryImage` via `key={qrValue}`.
- [ ] Denying photo permission shows an accessible `accessibilityRole="alert"` error message without leaving the button stuck in `saving` state.
- [ ] Temporary capture files are cleaned up (`releaseCapture(imageUri)` in `finally`) on both success and failure paths.
- [ ] **End-to-End Round-Trip**: Open the scanner from [02-race-free-camera-and-upload-controller.md](./02-race-free-camera-and-upload-controller.md), tap **Upload QR Image**, pick the exported gallery pass PNG, and confirm `scanQrImageFromAsset` decodes the exact `qrValue`.
