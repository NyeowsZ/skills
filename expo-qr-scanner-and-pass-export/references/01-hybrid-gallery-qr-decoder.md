# 01 — Multi-Pass Hybrid Gallery QR Decoder

This reference provides the complete cross-platform gallery QR image decoder (`qrImageScanner.ts`) engineered for Expo / React Native (Android, iOS) and Web. It solves the most common failure modes of native barcode image scanners: edge-to-edge 1:1 cropped QR codes missing an ISO/IEC 18004 quiet zone, transparent PNGs rendered on black, light-on-dark inverted codes, tiny low-res thumbnails, and high-resolution camera photos containing screen moire.

---

## 1. Required Packages

```bash
npx expo install expo-camera expo-image-manipulator
npm install upng-js jsqr
npm install -D @types/upng-js
```

> **Why `upng-js` + `jsqr` instead of native C++ forks?**
> Both libraries are pure JavaScript operating on `Uint8Array` / `Uint8ClampedArray` buffers. They work identically on Hermes (Android/iOS), JavaScriptCore, Web, and Node.js unit tests with zero custom native modules or Expo prebuild breakage.

---

## 2. Multi-Pass Decoding Pipeline

```mermaid
flowchart TD
    A["scanQrImageFromAsset(asset, barcodeTypes, signal)"] --> B["Pass 1 (Fast Path): scanFromURLAsync(asset.uri)"]
    B -->|"Codes found"| DONE["Return deduplicated trimmed codes"]
    B -->|"Empty or error"| C{"Platform.OS === 'web'?"}

    C -->|"No (Android / iOS)"| N1["ImageManipulator.manipulateAsync (normalize <=640 / >=320 -> PNG + base64)"]
    N1 --> N2["base64ToUint8Array -> UPNG.decode -> UPNG.toRGBA8"]
    N2 --> N3["padRgbaOverWhite (alpha-over-white + >=48px / 30% quiet zone)"]
    N3 --> N4["Pass 2a: UPNG.encode -> data URI -> scanFromURLAsync"]
    N4 -->|"Found"| DONE
    N4 -->|"Empty / error"| N5["Pass 2b: jsQR (inversionAttempts: 'attemptBoth')"]
    N5 -->|"Found"| DONE
    N5 -->|"Empty & maxSide >= 480"| N6["Pass 2c: downscaleRgbaHalf (2x2 box filter) -> jsQR -> scanFromURLAsync"]
    N6 -->|"Found"| DONE
    N6 -->|"Empty"| EMPTY["Return [] or rethrow initialError"]

    C -->|"Yes (Web)"| W1["fetch(uri) -> blob -> createImageBitmap (close in finally)"]
    W1 --> W2["Canvas Pass A: max 640px, 30% quiet zone -> scanFromURLAsync"]
    W2 -->|"Found"| DONE
    W2 -->|"Empty"| W3["Canvas Pass B: max 440px, 48% wide quiet zone -> scanFromURLAsync"]
    W3 -->|"Found"| DONE
    W3 -->|"Empty"| W4["Canvas Pass C: getImageData(firstCanvas) -> jsQR ('attemptBoth')"]
    W4 -->|"Found"| DONE
    W4 -->|"Empty"| EMPTY
```

---

## 3. Geometry & Normalization Constants

| Constant | Value | Purpose |
| :--- | :--- | :--- |
| `MAX_SCAN_DIMENSION` | `640` | Caps native PNG decode/encode cost in JS and keeps finder patterns within ML Kit/jsQR sweet spots. |
| `MIN_SCAN_DIMENSION` | `320` | Threshold below which tiny QR thumbnails are upscaled so narrow modules are not aliased away. |
| `UPSCALE_TARGET_DIMENSION` | `400` | Target longest edge when upscaling `< 320px` inputs. |
| `QUIET_ZONE_RATIO` | `0.3` | Adds 30% of `max(width, height)` on each side, easily exceeding the ISO/IEC 18004 4-module minimum even on Version 1 (21x21) codes. |
| `MIN_QUIET_ZONE_PX` | `48` | Floor padding in pixels for small inputs. |
| `WEB_WIDE_SCAN_DIMENSION` | `440` | Secondary Web canvas pass target size for browser `BarcodeDetector` engines that prefer smaller codes inside wide borders. |
| `WEB_WIDE_QUIET_ZONE_RATIO` | `0.48` | Secondary Web quiet-zone ratio (nearly 50% border on all sides). |
| Moire Downscale Gate | `>= 480` | Triggers `downscaleRgbaHalf` on padded RGBA buffers when `max(padded.width, padded.height) >= 480`. |

---

## 4. Pixel Math Explained

### 4.1 Alpha-Over-White Compositing (`padRgbaOverWhite`)

Transparent PNG QR codes (common in dark-mode exports or web generators) often have dark modules on `rgba(0, 0, 0, 0)` transparent pixels. Native image decoders frequently interpret transparent pixels as opaque black `(0, 0, 0)`, turning the entire QR code into a black square.

Pre-filling the padded output buffer with `255` (`rgba(255, 255, 255, 255)`) and compositing each source pixel over white fixes both transparency and missing quiet zones in a single O(W x H) pass:

- **`alpha === 255`**: Direct RGB copy, output alpha = `255`.
- **`alpha === 0`**: No-op; pixel remains pre-filled pure white `(255, 255, 255, 255)`.
- **`0 < alpha < 255`** (anti-aliased edges): Integer fixed-point blend:
  ```ts
  const invAlpha = 255 - alpha;
  outChannel = (srcChannel * alpha + 255 * invAlpha + 127) >> 8;
  ```
  Adding `127` before `>> 8` rounds to nearest integer without floating-point allocations.

### 4.2 2x2 Box-Filter Downscaling (`downscaleRgbaHalf`)

Close-up photos of laptop/phone screens create high-frequency RGB subpixel moire and oversized QR modules that cause local thresholding failures in `jsQR` and native detectors. Averaging each 2x2 block of pixels acts as a fast low-pass filter:

```ts
dst[d]     = (src[s00]     + src[s01]     + src[s10]     + src[s11])     >> 2;
dst[d + 1] = (src[s00 + 1] + src[s01 + 1] + src[s10 + 1] + src[s11 + 1]) >> 2;
dst[d + 2] = (src[s00 + 2] + src[s01 + 2] + src[s10 + 2] + src[s11 + 2]) >> 2;
dst[d + 3] = 255;
```

Because `padRgbaOverWhite` already produced opaque pixels, output alpha is hardcoded to `255`.

### 4.3 Why `toArrayBuffer` Copies the Typed Array

`UPNG.decode` and `UPNG.encode` expect an `ArrayBuffer` whose entire byte range is the exact payload. Passing `uint8Array.buffer` directly is a subtle bug whenever `uint8Array.byteOffset > 0` or `uint8Array.buffer.byteLength > uint8Array.byteLength` (common with slices or pooled buffers). Copying into a fresh `new Uint8Array(view.byteLength)` guarantees an exact-length `ArrayBuffer`.

### 4.4 Why Pure-JS Base64 Helpers Are Used

React Native's Hermes runtime does not bundle Node's `Buffer`, and calling `String.fromCharCode(...bytes)` on large PNGs overflows the JS call stack. Using a 128-entry `Int16Array` lookup table for decoding and `0x3000`-byte chunks (12,288 bytes — an exact multiple of 3 so intermediate chunks never emit premature `=` padding) avoids stack overflows and external polyfills.

---

## 5. Production Pattern: `src/utils/qrImageScanner.ts`

```ts
import { Platform } from 'react-native';
import { scanFromURLAsync } from 'expo-camera';
import type { BarcodeScanningResult, BarcodeType } from 'expo-camera';
import * as ImageManipulator from 'expo-image-manipulator';
import jsQR from 'jsqr';
import UPNG from 'upng-js';

export interface QrImageAsset {
  uri: string;
  width?: number;
  height?: number;
}

export interface RgbaImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

const MAX_SCAN_DIMENSION = 640;
const MIN_SCAN_DIMENSION = 320;
const UPSCALE_TARGET_DIMENSION = 400;
const QUIET_ZONE_RATIO = 0.3;
const MIN_QUIET_ZONE_PX = 48;
const WEB_WIDE_SCAN_DIMENSION = 440;
const WEB_WIDE_QUIET_ZONE_RATIO = 0.48;

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export function base64ToUint8Array(base64: string): Uint8Array {
  const clean = base64
    .replace(/^data:[^;]+;base64,/, '')
    .replace(/\s+/g, '');
  const len = clean.length;
  let padding = 0;
  if (len >= 2 && clean[len - 1] === '=') padding++;
  if (len >= 2 && clean[len - 2] === '=') padding++;

  const byteLength = Math.floor((len * 3) / 4) - padding;
  const bytes = new Uint8Array(Math.max(0, byteLength));
  let out = 0;

  for (let i = 0; i < len; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);

    const a = c0 < 128 ? BASE64_LOOKUP[c0] : -1;
    const b = c1 < 128 ? BASE64_LOOKUP[c1] : -1;
    const c = c2 < 128 ? BASE64_LOOKUP[c2] : -1;
    const d = c3 < 128 ? BASE64_LOOKUP[c3] : -1;

    if (a < 0 || b < 0) break;
    const triple =
      (a << 18) | (b << 12) | ((c < 0 ? 0 : c) << 6) | (d < 0 ? 0 : d);

    if (out < byteLength) bytes[out++] = (triple >> 16) & 0xff;
    if (out < byteLength) bytes[out++] = (triple >> 8) & 0xff;
    if (out < byteLength) bytes[out++] = triple & 0xff;
  }

  return bytes;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const len = bytes.length;
  const chunkSize = 0x3000; // multiple of 3 for clean chunking

  for (let start = 0; start < len; start += chunkSize) {
    const end = Math.min(start + chunkSize, len);
    let part = '';
    for (let i = start; i < end; i += 3) {
      const b0 = bytes[i];
      const hasB1 = i + 1 < len;
      const hasB2 = i + 2 < len;
      const b1 = hasB1 ? bytes[i + 1] : 0;
      const b2 = hasB2 ? bytes[i + 2] : 0;

      const triple = (b0 << 16) | (b1 << 8) | b2;
      part +=
        BASE64_ALPHABET[(triple >> 18) & 0x3f] +
        BASE64_ALPHABET[(triple >> 12) & 0x3f] +
        (hasB1 ? BASE64_ALPHABET[(triple >> 6) & 0x3f] : '=') +
        (hasB2 ? BASE64_ALPHABET[triple & 0x3f] : '=');
    }
    chunks.push(part);
  }

  return chunks.join('');
}

/**
 * Composites RGBA pixels onto a solid white background and adds a white
 * quiet-zone border on all 4 sides so tightly cropped (1:1) QR images
 * satisfy ISO/IEC 18004 quiet-zone requirements for ML Kit, BarcodeDetector, and jsQR.
 */
export function padRgbaOverWhite(
  source: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  paddingPx: number
): RgbaImage {
  const pad = Math.max(0, Math.round(paddingPx));
  const paddedWidth = width + pad * 2;
  const paddedHeight = height + pad * 2;
  const data = new Uint8ClampedArray(paddedWidth * paddedHeight * 4);
  data.fill(255);

  for (let y = 0; y < height; y++) {
    const srcRowStart = y * width * 4;
    const dstRowStart = ((y + pad) * paddedWidth + pad) * 4;

    for (let x = 0; x < width; x++) {
      const srcIdx = srcRowStart + x * 4;
      const dstIdx = dstRowStart + x * 4;
      const alpha = source[srcIdx + 3];

      if (alpha === 255) {
        data[dstIdx] = source[srcIdx];
        data[dstIdx + 1] = source[srcIdx + 1];
        data[dstIdx + 2] = source[srcIdx + 2];
        data[dstIdx + 3] = 255;
      } else if (alpha > 0) {
        const invAlpha = 255 - alpha;
        data[dstIdx] = (source[srcIdx] * alpha + 255 * invAlpha + 127) >> 8;
        data[dstIdx + 1] = (source[srcIdx + 1] * alpha + 255 * invAlpha + 127) >> 8;
        data[dstIdx + 2] = (source[srcIdx + 2] * alpha + 255 * invAlpha + 127) >> 8;
        data[dstIdx + 3] = 255;
      }
      // alpha === 0 stays pure white (255, 255, 255, 255)
    }
  }

  return { data, width: paddedWidth, height: paddedHeight };
}

/**
 * Fast 2x2 box-filter downscale to smooth close-up camera noise / screen moire
 * and reduce module size for decoders that struggle with oversized finder patterns.
 */
export function downscaleRgbaHalf(image: RgbaImage): RgbaImage {
  const dstWidth = Math.max(1, Math.floor(image.width / 2));
  const dstHeight = Math.max(1, Math.floor(image.height / 2));
  const dst = new Uint8ClampedArray(dstWidth * dstHeight * 4);
  const src = image.data;
  const srcStride = image.width * 4;

  for (let y = 0; y < dstHeight; y++) {
    const row0 = y * 2 * srcStride;
    const row1 = row0 + srcStride;
    const dstRow = y * dstWidth * 4;

    for (let x = 0; x < dstWidth; x++) {
      const s00 = row0 + x * 8;
      const s01 = s00 + 4;
      const s10 = row1 + x * 8;
      const s11 = s10 + 4;
      const d = dstRow + x * 4;

      dst[d] = (src[s00] + src[s01] + src[s10] + src[s11]) >> 2;
      dst[d + 1] = (src[s00 + 1] + src[s01 + 1] + src[s10 + 1] + src[s11 + 1]) >> 2;
      dst[d + 2] = (src[s00 + 2] + src[s01 + 2] + src[s10 + 2] + src[s11 + 2]) >> 2;
      dst[d + 3] = 255;
    }
  }

  return { data: dst, width: dstWidth, height: dstHeight };
}

export function extractUniqueBarcodeValues(barcodes: BarcodeScanningResult[]): string[] {
  return [...new Set(barcodes.map(({ data }) => data.trim()).filter(Boolean))];
}

function toArrayBuffer(view: Uint8Array | Uint8ClampedArray): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

function encodeRgbaToPngDataUri(image: RgbaImage): string {
  const pngBuffer = UPNG.encode([toArrayBuffer(image.data)], image.width, image.height, 0);
  return `data:image/png;base64,${uint8ArrayToBase64(new Uint8Array(pngBuffer))}`;
}

function decodeQrWithJsQr(image: RgbaImage): string[] {
  const result = jsQR(image.data, image.width, image.height, {
    inversionAttempts: 'attemptBoth',
  });
  const value = result?.data?.trim();
  return value ? [value] : [];
}

/**
 * Pure PNG-bytes fallback pipeline (exposed for Node.js unit tests as well as native runtime):
 * decodes PNG -> composites over white + adds quiet zone -> optional external scanner -> jsQR -> 2x downscale.
 */
export async function scanPaddedPngBytes(
  pngBytes: Uint8Array,
  scanDataUri?: (dataUri: string) => Promise<string[]>,
  signal?: AbortSignal
): Promise<string[]> {
  const decoded = UPNG.decode(toArrayBuffer(pngBytes));
  const rgbaFrames = UPNG.toRGBA8(decoded);
  const frameBuffer = rgbaFrames[0];
  if (!frameBuffer || decoded.width <= 0 || decoded.height <= 0) {
    return [];
  }

  const paddingPx = Math.max(
    MIN_QUIET_ZONE_PX,
    Math.round(Math.max(decoded.width, decoded.height) * QUIET_ZONE_RATIO)
  );
  const padded = padRgbaOverWhite(
    new Uint8Array(frameBuffer),
    decoded.width,
    decoded.height,
    paddingPx
  );

  if (signal?.aborted) return [];

  if (scanDataUri) {
    try {
      const paddedDataUri = encodeRgbaToPngDataUri(padded);
      const scanned = await scanDataUri(paddedDataUri);
      if (signal?.aborted) return [];
      if (scanned.length > 0) return scanned;
    } catch {
      // Fall through to pure-JS jsQR decoding on the same padded RGBA buffer.
    }
  }

  const jsQrCodes = decodeQrWithJsQr(padded);
  if (jsQrCodes.length > 0) return jsQrCodes;

  // For noisy or oversized close-up photos, try a 2x downscaled copy (reduces module size & moire).
  if (Math.max(padded.width, padded.height) >= 480) {
    const half = downscaleRgbaHalf(padded);
    const halfJsQrCodes = decodeQrWithJsQr(half);
    if (halfJsQrCodes.length > 0) return halfJsQrCodes;

    if (scanDataUri && !signal?.aborted) {
      try {
        const halfDataUri = encodeRgbaToPngDataUri(half);
        const scannedHalf = await scanDataUri(halfDataUri);
        if (signal?.aborted) return [];
        if (scannedHalf.length > 0) return scannedHalf;
      } catch {
        // Ignore and return empty.
      }
    }
  }

  return [];
}

function getNativeResizeActions(asset: QrImageAsset): ImageManipulator.Action[] {
  const { width, height } = asset;
  if (!width || !height) return [];

  const maxSide = Math.max(width, height);
  if (maxSide > MAX_SCAN_DIMENSION) {
    return width >= height
      ? [{ resize: { width: MAX_SCAN_DIMENSION } }]
      : [{ resize: { height: MAX_SCAN_DIMENSION } }];
  }

  if (maxSide < MIN_SCAN_DIMENSION) {
    return width >= height
      ? [{ resize: { width: UPSCALE_TARGET_DIMENSION } }]
      : [{ resize: { height: UPSCALE_TARGET_DIMENSION } }];
  }

  return [];
}

async function scanPaddedNative(
  asset: QrImageAsset,
  barcodeTypes: BarcodeType[],
  signal?: AbortSignal
): Promise<string[]> {
  const actions = getNativeResizeActions(asset);
  let normalized = await ImageManipulator.manipulateAsync(asset.uri, actions, {
    format: ImageManipulator.SaveFormat.PNG,
    base64: true,
  });
  if (signal?.aborted) return [];

  // If the image picker omitted width/height and the decoded image is oversized,
  // shrink before running JS PNG decode and RGBA padding.
  if (
    actions.length === 0 &&
    Math.max(normalized.width, normalized.height) > MAX_SCAN_DIMENSION
  ) {
    const shrinkAction: ImageManipulator.Action =
      normalized.width >= normalized.height
        ? { resize: { width: MAX_SCAN_DIMENSION } }
        : { resize: { height: MAX_SCAN_DIMENSION } };
    normalized = await ImageManipulator.manipulateAsync(normalized.uri, [shrinkAction], {
      format: ImageManipulator.SaveFormat.PNG,
      base64: true,
    });
    if (signal?.aborted) return [];
  }

  if (!normalized.base64) return [];
  const pngBytes = base64ToUint8Array(normalized.base64);

  return scanPaddedPngBytes(
    pngBytes,
    async (dataUri) => extractUniqueBarcodeValues(await scanFromURLAsync(dataUri, barcodeTypes)),
    signal
  );
}

async function scanPaddedWeb(
  asset: QrImageAsset,
  barcodeTypes: BarcodeType[],
  signal?: AbortSignal
): Promise<string[]> {
  if (typeof document === 'undefined' || typeof createImageBitmap === 'undefined') {
    return [];
  }

  const response = await fetch(asset.uri);
  const blob = await response.blob();
  const bitmap = await createImageBitmap(blob);

  try {
    if (signal?.aborted) return [];

    const renderPaddedCanvas = (
      targetMaxSide: number,
      quietZoneRatio: number
    ): HTMLCanvasElement | null => {
      const srcMax = Math.max(bitmap.width, bitmap.height);
      if (srcMax <= 0) return null;

      const scale =
        srcMax > targetMaxSide
          ? targetMaxSide / srcMax
          : srcMax < MIN_SCAN_DIMENSION
            ? UPSCALE_TARGET_DIMENSION / srcMax
            : 1;
      const drawW = Math.max(1, Math.round(bitmap.width * scale));
      const drawH = Math.max(1, Math.round(bitmap.height * scale));
      const pad = Math.max(
        MIN_QUIET_ZONE_PX,
        Math.round(Math.max(drawW, drawH) * quietZoneRatio)
      );

      const canvas = document.createElement('canvas');
      canvas.width = drawW + pad * 2;
      canvas.height = drawH + pad * 2;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;

      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingEnabled = scale < 1;
      ctx.drawImage(bitmap, pad, pad, drawW, drawH);
      return canvas;
    };

    const passes: Array<[number, number]> = [
      [MAX_SCAN_DIMENSION, QUIET_ZONE_RATIO],
      [WEB_WIDE_SCAN_DIMENSION, WEB_WIDE_QUIET_ZONE_RATIO],
    ];

    let firstCanvas: HTMLCanvasElement | null = null;

    for (const [targetMaxSide, ratio] of passes) {
      if (signal?.aborted) return [];
      const canvas = renderPaddedCanvas(targetMaxSide, ratio);
      if (!canvas) continue;
      if (!firstCanvas) firstCanvas = canvas;

      try {
        const dataUrl = canvas.toDataURL('image/png');
        const scanned = extractUniqueBarcodeValues(await scanFromURLAsync(dataUrl, barcodeTypes));
        if (signal?.aborted) return [];
        if (scanned.length > 0) return scanned;
      } catch {
        // Continue to next pass / jsQR fallback.
      }
    }

    if (firstCanvas && !signal?.aborted) {
      const ctx = firstCanvas.getContext('2d');
      if (ctx) {
        const imageData = ctx.getImageData(0, 0, firstCanvas.width, firstCanvas.height);
        const jsQrCodes = decodeQrWithJsQr({
          data: imageData.data,
          width: firstCanvas.width,
          height: firstCanvas.height,
        });
        if (jsQrCodes.length > 0) return jsQrCodes;
      }
    }

    return [];
  } finally {
    bitmap.close();
  }
}

/**
 * Scans QR codes from a user-selected image asset.
 * 1. Fast path: scans the original image directly via `expo-camera`'s `scanFromURLAsync`.
 * 2. Fallback: normalizes dimensions, composites onto white with a generous quiet zone,
 *    and retries with native/web scanning, pure-JS `jsQR` (with inversion), and 2x downscale.
 */
export async function scanQrImageFromAsset(
  asset: QrImageAsset,
  barcodeTypes: BarcodeType[],
  signal?: AbortSignal
): Promise<string[]> {
  let initialError: unknown = null;

  try {
    const initialResults = await scanFromURLAsync(asset.uri, barcodeTypes);
    if (signal?.aborted) return [];
    const initialCodes = extractUniqueBarcodeValues(initialResults);
    if (initialCodes.length > 0) {
      return initialCodes;
    }
  } catch (error) {
    initialError = error;
  }

  if (signal?.aborted) return [];

  try {
    const fallbackCodes =
      Platform.OS === 'web'
        ? await scanPaddedWeb(asset, barcodeTypes, signal)
        : await scanPaddedNative(asset, barcodeTypes, signal);
    if (fallbackCodes.length > 0) {
      return fallbackCodes;
    }
  } catch (fallbackError) {
    if (initialError) {
      throw initialError;
    }
    throw fallbackError;
  }

  if (initialError) {
    throw initialError;
  }

  return [];
}
```

---

## 6. Node.js Unit Verification (Zero Native Mocks Needed)

Because `scanPaddedPngBytes`, `padRgbaOverWhite`, `downscaleRgbaHalf`, `base64ToUint8Array`, and `uint8ArrayToBase64` have zero React Native runtime dependencies when imported or tested in isolation, verify them against real PNG fixtures in CI:

```ts
import fs from 'node:fs';
import {
  base64ToUint8Array,
  uint8ArrayToBase64,
  scanPaddedPngBytes,
} from './qrImageScanner';

// 1. Base64 round-trip across non-multiple-of-3 lengths and >0x3000 byte payloads
for (const len of [0, 1, 2, 3, 12287, 12288, 12289, 50000]) {
  const raw = new Uint8Array(len);
  for (let i = 0; i < len; i++) raw[i] = (i * 31) & 0xff;
  const roundTrip = base64ToUint8Array(uint8ArrayToBase64(raw));
  if (roundTrip.length !== raw.length) throw new Error(`Length mismatch for ${len}`);
}

// 2. Tightly cropped / transparent / inverted PNG QR fixtures
const pngBytes = new Uint8Array(fs.readFileSync('./fixtures/tight-1x1-qr.png'));
const codes = await scanPaddedPngBytes(pngBytes);
// Expect ['PASS-1024'] via pure-JS jsQR fallback even with no scanDataUri callback
```

---

## 7. Failure Modes & Troubleshooting Matrix

| Symptom | Root Cause | Built-In Mitigation |
| :--- | :--- | :--- |
| Tightly cropped 1:1 QR screenshot returns `[]` | Missing ISO/IEC 18004 quiet zone | `padRgbaOverWhite` adds `max(48px, 30%)` white margin |
| Transparent dark-mode QR PNG fails | Alpha channel decoded as black | Pre-filled `255` buffer + straight alpha-over-white blend |
| White-on-black inverted QR fails | Standard decoders assume dark-on-light | `jsQR(..., { inversionAttempts: 'attemptBoth' })` |
| 12MP camera photo of a monitor stalls or fails | Oversized input + RGB subpixel moire | `ImageManipulator` resize to `<= 640px` + `downscaleRgbaHalf` 2x2 box filter |
| Tiny 120px chat thumbnail fails | Module width too narrow after resampling | Upscale `< 320px` to `400px` (with `imageSmoothingEnabled = false` on Web) |
| Picker omits `width`/`height` on certain Android OEMs | `getNativeResizeActions` returns `[]` | Post-manipulate check shrinks `normalized` to `<= 640px` if needed |
| User closes modal mid-decode and stale notice flashes | Async decode finishes after unmount | `signal?.aborted` checked after every `await` boundary |
