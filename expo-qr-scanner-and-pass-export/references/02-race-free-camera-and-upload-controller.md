# 02 — Race-Free Camera & Upload Scan Controller (plus Match Disambiguation)

This reference covers the scanner state machine (`useQrScanController.ts`), Expo camera plugin configuration, `CameraView` modal integration, and deterministic QR lookup resolution (`qrMatchResolution.ts`).

---

## 1. Required Packages & Expo Config Plugin

```bash
npx expo install expo-camera expo-image-picker
```

Add the `expo-camera` config plugin to `app.json` (or `app.config.js`):

```json
{
  "expo": {
    "plugins": [
      [
        "expo-camera",
        {
          "cameraPermission": "Allow $(PRODUCT_NAME) to use your camera to scan QR codes.",
          "recordAudioAndroid": false,
          "barcodeScannerEnabled": true
        }
      ]
    ]
  }
}
```

Key flags:
- **`recordAudioAndroid: false`**: Prevents unnecessary `RECORD_AUDIO` permission prompts on Android when only scanning barcodes.
- **`barcodeScannerEnabled: true`**: Ensures Google ML Kit / barcode scanning dependencies are bundled in Android builds.

---

## 2. Scanner Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> OpenIdle : isOpen = true (slide in)
    OpenIdle --> CameraActive : cameraIsVisible = true (active + granted + no notice/activity)
    CameraActive --> Searching : onBarcodeScanned -> beginAttempt()
    OpenIdle --> Uploading : handleUploadQrImage() -> beginAttempt()
    CameraActive --> Uploading : handleUploadQrImage() -> beginAttempt()
    Uploading --> CameraActive : picker canceled (attemptRef = null)
    Uploading --> Searching : 1 QR code decoded
    Uploading --> NoticeHeld : 0 or >1 codes or decode error (attemptRef stays locked)
    Searching --> Closing : found OR ambiguous+handler -> handleClose()
    Searching --> NoticeHeld : not-found / ambiguous / network error (attemptRef stays locked)
    NoticeHeld --> CameraActive : user taps "Scan again" -> resetScanner()
    CameraActive --> Closed : handleClose() / BackHandler -> abort attempt
    Uploading --> Closed : handleClose() / BackHandler -> abort attempt
    Searching --> Closed : handleClose() / BackHandler -> abort attempt
    NoticeHeld --> Closed : handleClose() / BackHandler -> abort attempt
```

### Critical Concurrency Invariants

1. **Single-In-Flight Lock (`attemptRef`)**:
   - `beginAttempt()` refuses to start a second operation if `!isOpen || isClosingRef.current || attemptRef.current`.
   - This eliminates two classic bugs simultaneously: (a) `onBarcodeScanned` firing 15 times in half a second for the same frame, and (b) a live camera frame firing while the user is picking a gallery photo.
2. **Intentional Lock Retention During `notice`**:
   - When a scan produces a non-fatal notice (e.g., "No record matches this QR code"), `attemptRef.current` is **not** cleared in `finally`—only `setActivity(null)` runs.
   - Because `notice` is truthy, `cameraIsVisible` becomes `false` (pausing the camera) and `beginAttempt()` stays locked until the user explicitly taps **"Scan again"** (`resetScanner()` clears `attemptRef.current = null` and `setNotice(null)`).
   - Exception: if the user cancels the image picker (`selection.canceled || !selection.assets[0]`), `attemptRef.current` is cleared immediately so scanning resumes with zero friction.
3. **`AppState` Foreground Gating & Automatic Permission Recovery**:
   - Subscribing to `AppState.addEventListener('change', setAppState)` immediately unmounts `<CameraView>` when the app moves to `background` or `inactive`, preventing Android camera hardware locks.
   - Re-running `Camera.getCameraPermissionsAsync()` whenever `isOpen && appState === 'active'` ensures that if the user was sent to OS Settings via `Linking.openSettings()` (when `permission.canAskAgain === false`), returning to the app immediately unlocks the live preview.
4. **Synchronous `isClosingRef` + `useLayoutEffect` Cleanup**:
   - `handleClose()` guards re-entrancy with `isClosingRef.current = true`, aborts `attemptRef.current`, stops the `Animated.loop` laser, and slides the sheet off-screen before calling `onClose()`.
   - `useLayoutEffect` resets transient state when `isOpen` turns `true` and aborts any dangling `attemptRef.current` on close/unmount.

---

## 3. Production Pattern: `src/hooks/useQrScanController.ts`

> **Platform Capability Flags**: Adjust `CAN_USE_CAMERA` and `CAN_UPLOAD_QR` for your target matrix. Setting `CAN_USE_CAMERA = Platform.OS === 'android' || Platform.OS === 'ios'` enables live camera on both mobile platforms, while setting `CAN_USE_CAMERA = Platform.OS === 'android'` restricts live camera to Android-only hardware fleets while keeping Web/iOS on gallery upload or manual search.

```ts
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import {
  Animated,
  Easing,
  AppState,
  Linking,
  Platform,
  BackHandler,
  Dimensions,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { Camera } from 'expo-camera';
import type { BarcodeType } from 'expo-camera';
import type { QrLookupResult } from '../utils/qrMatchResolution';
import { scanQrImageFromAsset } from '../utils/qrImageScanner';

const SCREEN_HEIGHT = Dimensions.get('window').height || 800;
export const QR_TYPES: BarcodeType[] = ['qr'];
export const QR_SCANNER_SETTINGS = { barcodeTypes: QR_TYPES };
export const IS_ANDROID = Platform.OS === 'android';
export const CAN_USE_CAMERA = Platform.OS === 'android' || Platform.OS === 'ios';
export const CAN_UPLOAD_QR = CAN_USE_CAMERA || Platform.OS === 'web';

type CameraPermission = Awaited<ReturnType<typeof Camera.getCameraPermissionsAsync>>;

export interface UseQrScanControllerArgs<TRecord> {
  isOpen: boolean;
  onClose: () => void;
  onSelectRecord: (record: TRecord, hasDetails: boolean) => void;
  onAmbiguousMatch?: (code: string, matches: TRecord[]) => void;
  findByQrCode: (code: string, signal: AbortSignal) => Promise<QrLookupResult<TRecord>>;
}

export function useQrScanController<TRecord>({
  isOpen,
  onClose,
  onSelectRecord,
  onAmbiguousMatch,
  findByQrCode,
}: UseQrScanControllerArgs<TRecord>) {
  const [rendered, setRendered] = useState(isOpen);
  const [isClosing, setIsClosing] = useState(false);
  const [appState, setAppState] = useState(AppState.currentState);
  const [permission, setPermission] = useState<CameraPermission | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [activity, setActivity] = useState<'uploading' | 'searching' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const scanLineAnim = useRef(new Animated.Value(0)).current;
  const sheetSlideAnim = useRef(new Animated.Value(SCREEN_HEIGHT)).current;
  const scanLoopRef = useRef<Animated.CompositeAnimation | null>(null);
  const isClosingRef = useRef(false);
  const attemptRef = useRef<AbortController | null>(null);

  const cameraIsVisible =
    CAN_USE_CAMERA &&
    isOpen &&
    !isClosing &&
    appState === 'active' &&
    !!permission?.granted &&
    !cameraError &&
    !activity &&
    !notice;

  // Reset transient state on open and abort any in-flight scan/lookup on close/unmount.
  useLayoutEffect(() => {
    if (!isOpen) return;
    setActivity(null);
    setNotice(null);
    setCameraError(null);
    return () => {
      attemptRef.current?.abort();
      attemptRef.current = null;
    };
  }, [isOpen]);

  // Track foreground/background transitions while scanner is open.
  useEffect(() => {
    if (!CAN_USE_CAMERA || !isOpen) return;
    setAppState(AppState.currentState);
    const subscription = AppState.addEventListener('change', setAppState);
    return () => subscription.remove();
  }, [isOpen]);

  // Refresh camera permission every time the app returns to foreground.
  useEffect(() => {
    if (!CAN_USE_CAMERA || !isOpen || appState !== 'active') return;
    let current = true;
    Camera.getCameraPermissionsAsync().then(
      (status) => {
        if (current) setPermission(status);
      },
      () => {
        if (current) setCameraError('Could not check camera access.');
      }
    );
    return () => {
      current = false;
    };
  }, [isOpen, appState]);

  // Animate sheet entrance/exit cleanly.
  useEffect(() => {
    if (isOpen) {
      isClosingRef.current = false;
      setIsClosing(false);
      setRendered(true);
      sheetSlideAnim.setValue(SCREEN_HEIGHT);
      Animated.timing(sheetSlideAnim, {
        toValue: 0,
        duration: 280,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
    } else if (rendered && !isClosingRef.current) {
      Animated.timing(sheetSlideAnim, {
        toValue: SCREEN_HEIGHT,
        duration: 200,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) setRendered(false);
      });
    }
  }, [isOpen]);

  const handleClose = useCallback(() => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    setIsClosing(true);
    attemptRef.current?.abort();
    attemptRef.current = null;

    if (scanLoopRef.current) {
      scanLoopRef.current.stop();
      scanLoopRef.current = null;
    }

    Animated.timing(sheetSlideAnim, {
      toValue: SCREEN_HEIGHT,
      duration: 220,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) {
        setRendered(false);
        onClose();
      }
    });
  }, [onClose, sheetSlideAnim]);

  // Intercept Android hardware back button to run the animated close sequence.
  useEffect(() => {
    if (!IS_ANDROID || !isOpen) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      handleClose();
      return true;
    });
    return () => subscription.remove();
  }, [isOpen, handleClose]);

  // Run the animated scan line only while the live camera preview is visible.
  useEffect(() => {
    if (!cameraIsVisible) return;

    scanLineAnim.setValue(1);
    scanLoopRef.current = Animated.loop(
      Animated.sequence([
        Animated.timing(scanLineAnim, {
          toValue: 0,
          duration: 1800,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(scanLineAnim, {
          toValue: 1,
          duration: 1800,
          easing: Easing.inOut(Easing.quad),
          useNativeDriver: true,
        }),
      ])
    );
    scanLoopRef.current.start();

    return () => {
      if (scanLoopRef.current) {
        scanLoopRef.current.stop();
        scanLoopRef.current = null;
      }
    };
  }, [cameraIsVisible, scanLineAnim]);

  const translateY = scanLineAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [52, 140],
  });

  const handleCameraAccess = async () => {
    try {
      setCameraError(null);
      if (permission?.canAskAgain === false && !permission.granted) {
        await Linking.openSettings();
        return;
      }
      const status = permission?.granted
        ? await Camera.getCameraPermissionsAsync()
        : await Camera.requestCameraPermissionsAsync();
      setPermission(status);
    } catch {
      setCameraError('Could not access the camera.');
    }
  };

  const searchScannedCode = async (code: string, attempt: AbortController) => {
    setActivity('searching');
    try {
      const result = await findByQrCode(code, attempt.signal);
      if (attempt.signal.aborted) return;

      if (result.kind === 'found') {
        handleClose();
        onSelectRecord(result.item, result.hasDetails);
        return;
      }
      if (result.kind === 'ambiguous' && onAmbiguousMatch) {
        handleClose();
        onAmbiguousMatch(code.trim(), result.matches);
        return;
      }
      setNotice(
        result.kind === 'ambiguous'
          ? 'Multiple records match this QR code. Use manual search to choose one.'
          : 'No record matches this QR code.'
      );
    } catch {
      if (!attempt.signal.aborted) {
        setNotice('Could not look up the QR code. Check your connection and try again.');
      }
    } finally {
      if (!attempt.signal.aborted) setActivity(null);
    }
  };

  const beginAttempt = () => {
    if (!isOpen || isClosingRef.current || attemptRef.current) return null;
    const attempt = new AbortController();
    attemptRef.current = attempt;
    return attempt;
  };

  const handleScan = (value: string) => {
    const code = value.trim();
    if (!cameraIsVisible || AppState.currentState !== 'active' || !code) return;
    const attempt = beginAttempt();
    if (attempt) void searchScannedCode(code, attempt);
  };

  const handleUploadQrImage = async () => {
    const attempt = beginAttempt();
    if (!attempt) return;
    setActivity('uploading');
    try {
      const selection = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'] });
      if (attempt.signal.aborted) return;
      if (selection.canceled || !selection.assets[0]) {
        attemptRef.current = null;
        return;
      }

      const codes = await scanQrImageFromAsset(selection.assets[0], QR_TYPES, attempt.signal);
      if (attempt.signal.aborted) return;

      if (codes.length === 1) {
        await searchScannedCode(codes[0], attempt);
        return;
      }
      setNotice(
        codes.length === 0
          ? 'No readable QR code was found. Choose a clear image of the code.'
          : 'Multiple QR codes were found. Choose an image with one code.'
      );
    } catch {
      if (!attempt.signal.aborted) {
        setNotice('Could not read the selected image. Try another image.');
      }
    } finally {
      if (!attempt.signal.aborted) setActivity(null);
    }
  };

  const resetScanner = () => {
    attemptRef.current = null;
    setNotice(null);
  };

  const needsPermission = Boolean(permission && !permission.granted);
  let previewMessage = 'Getting the camera ready…';
  if (!CAN_USE_CAMERA) {
    previewMessage = CAN_UPLOAD_QR
      ? 'Choose a QR image to look up a record.'
      : 'Use manual search to find a record.';
  } else if (needsPermission) {
    previewMessage = 'Allow camera access to scan QR codes.';
  }

  return {
    rendered,
    isClosing,
    permission,
    needsPermission,
    cameraError,
    setCameraError,
    activity,
    notice,
    cameraIsVisible,
    sheetSlideAnim,
    translateY,
    previewMessage,
    handleClose,
    handleCameraAccess,
    handleScan,
    handleUploadQrImage,
    resetScanner,
  };
}
```

---

## 4. Wiring `<CameraView>` in the Scanner Sheet

Keep `<CameraView>` strictly gated on `cameraIsVisible`, disable the upload button while `activity || notice` is active, and render status messages in an accessible `accessibilityLiveRegion="polite"` container:

```tsx
{cameraIsVisible && (
  <CameraView
    style={StyleSheet.absoluteFill}
    facing="back"
    barcodeScannerSettings={QR_SCANNER_SETTINGS}
    onBarcodeScanned={({ data }) => handleScan(data)}
    onMountError={() => setCameraError('Could not start the camera.')}
  />
)}

{/* Permission & Error Recovery CTA */}
{CAN_USE_CAMERA && !activity && !notice && (cameraError || needsPermission) && (
  <TouchableOpacity accessibilityRole="button" onPress={handleCameraAccess}>
    <Text>
      {needsPermission && !permission?.canAskAgain
        ? 'Open device settings'
        : cameraError
          ? 'Retry camera'
          : 'Allow camera access'}
    </Text>
  </TouchableOpacity>
)}

{/* Notice Dismissal CTA */}
{!activity && notice && (
  <TouchableOpacity accessibilityRole="button" onPress={resetScanner}>
    <Text>Scan again</Text>
  </TouchableOpacity>
)}
```

Note on `pointerEvents`: Set `pointerEvents={isOpen && !isClosing ? 'auto' : 'none'}` on the outer `<Animated.View>` sheet so taps cannot hit closing buttons during the 220ms exit animation.

---

## 5. Deterministic QR Match Disambiguation (`src/utils/qrMatchResolution.ts`)

When scanning carrier waybills, tracking numbers, or recycled ticket codes, multiple database rows may share the same QR string (for example, an older `CANCELLED` or `REFUNDED` record alongside a current active record). Never blindly pick `matches[0]`.

Use a strict priority cascade returning a discriminated union:

1. **Deduplicate by `id`** and exclude transient/uninitialized rows (`PENDING_INITIALIZATION`).
2. **0 candidates** -> `{ kind: 'not-found' }`.
3. **1 candidate** -> `{ kind: 'found', item, hasDetails: false }`.
4. **Multiple candidates**: filter to active statuses (e.g., `READY_TO_CLAIM`, `AWAITING_ITEM`, `PAYMENT_REQUIRED`). If exactly 1 active record exists, it wins.
5. **Multiple active candidates**: filter to paid/confirmed active statuses (`READY_TO_CLAIM`, `AWAITING_ITEM`) over unpaid (`PAYMENT_REQUIRED`). If exactly 1 paid active record exists, it wins.
6. **Remaining ties** -> `{ kind: 'ambiguous', matches: candidates }` so the UI can open a disambiguation list or fall back to manual search.

```ts
export type RecordStatus =
  | 'PENDING_INITIALIZATION'
  | 'PAYMENT_REQUIRED'
  | 'AWAITING_ITEM'
  | 'READY_TO_CLAIM'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'REFUNDED';

export interface ScannableRecord {
  id: string;
  status: RecordStatus;
}

export type QrLookupResult<T extends ScannableRecord = ScannableRecord> =
  | { kind: 'found'; item: T; hasDetails: boolean }
  | { kind: 'ambiguous'; matches: T[] }
  | { kind: 'not-found' };

export const PAID_ACTIVE_QR_STATUSES: ReadonlySet<RecordStatus> = new Set<RecordStatus>([
  'READY_TO_CLAIM',
  'AWAITING_ITEM',
]);

export const ACTIVE_QR_STATUSES: ReadonlySet<RecordStatus> = new Set<RecordStatus>([
  'READY_TO_CLAIM',
  'AWAITING_ITEM',
  'PAYMENT_REQUIRED',
]);

export function isActiveQrStatus(status: RecordStatus): boolean {
  return ACTIVE_QR_STATUSES.has(status);
}

export function resolveQrMatches<T extends ScannableRecord>(
  matches: readonly T[]
): QrLookupResult<T> {
  const uniqueMatches = new Map<string, T>();
  for (const record of matches) {
    if (record.status === 'PENDING_INITIALIZATION') continue;
    if (!uniqueMatches.has(record.id)) {
      uniqueMatches.set(record.id, record);
    }
  }

  const candidates = Array.from(uniqueMatches.values());
  if (candidates.length === 0) return { kind: 'not-found' };
  if (candidates.length === 1) {
    return { kind: 'found', item: candidates[0], hasDetails: false };
  }

  const activeMatches = candidates.filter((item) => ACTIVE_QR_STATUSES.has(item.status));
  if (activeMatches.length === 1) {
    return { kind: 'found', item: activeMatches[0], hasDetails: false };
  }

  if (activeMatches.length > 1) {
    const paidActiveMatches = activeMatches.filter((item) =>
      PAID_ACTIVE_QR_STATUSES.has(item.status)
    );
    if (paidActiveMatches.length === 1) {
      return { kind: 'found', item: paidActiveMatches[0], hasDetails: false };
    }
  }

  return { kind: 'ambiguous', matches: candidates };
}
```

---

## 6. Verification Checklist

- [ ] Rapidly waving a valid QR code in front of the live camera fires `findByQrCode` **exactly once**.
- [ ] Tapping **Upload QR Image** while the camera is live does not allow a background camera frame to hijack the lookup.
- [ ] Canceling the OS image picker immediately resumes the live camera preview with no stuck spinner.
- [ ] Selecting an image with no QR code shows a notice, pauses the camera, and tapping **Scan again** resumes scanning.
- [ ] Selecting an image with two QR codes displays the multi-code notice instead of silently picking one.
- [ ] Denying camera permission permanently (`canAskAgain === false`) changes the button to **Open device settings** (`Linking.openSettings()`), and returning after enabling permission activates the preview automatically.
- [ ] Backgrounding the app unmounts `<CameraView>` and stops the scan-line loop; foregrounding restores it cleanly.
- [ ] Pressing Android hardware back while a network lookup is in flight aborts the `AbortSignal` and closes the sheet cleanly without stale state updates.
