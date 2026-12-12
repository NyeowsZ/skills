# 02 — Two-Pass Ceiling-Guarded WebP Image Compression

Mobile camera photos typically weigh **3 MB – 15 MB**, and tall scrolling phone screenshots can exceed **2 MB**. Sending raw images to JSON/Base64 API endpoints triggers HTTP 400/413 payload rejections and slow uploads on cellular networks.

This reference codifies a deterministic, client-side **two-pass WebP compression pipeline** using `expo-image-manipulator` with exact decoded binary byte measurement and a hard payload ceiling guard.

---

## 1. Exact Base64 Binary Byte Calculation

Never check `base64DataUri.length` directly against a binary byte limit:
- The data URI prefix (`data:image/webp;base64,`) adds 23+ non-image characters.
- Base64 encoding inflates binary size by **~33%** (4 ASCII chars per 3 binary bytes).
- Trailing `=` or `==` padding characters represent 1 or 2 unused bytes.

Use this exact formula to compute decoded binary bytes:

```typescript
/**
 * Calculates the exact decoded binary byte size of a base64 string or data URI.
 */
export function getBase64ByteLength(base64Str: string): number {
  const pureBase64 = base64Str
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
    .replace(/\s+/g, '');
  const padding = pureBase64.endsWith('==') ? 2 : pureBase64.endsWith('=') ? 1 : 0;
  return Math.floor((pureBase64.length * 3) / 4) - padding;
}
```

---

## 2. Two Resize Strategies: Width-Capped vs. Longest-Side-Capped

Different upload surfaces have different legibility requirements. Choose the strategy that matches the content:

| Preset | Resize Strategy | Pass 1 Target | Pass 2 Fallback | Typical Output | Best For |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **OCR / Portrait Screenshot** | **Width-capped** (never upscale if `width <= 780`) | `width: 780px`, WebP @ `0.5` | `width: 600px`, WebP @ `0.35` | 30 KB – 65 KB | Tall phone receipts, order screenshots, text-heavy captures where capping *height* would crush text width |
| **Camera / Proof Photo** | **Longest-side-capped** (never upscale if `w <= 800 && h <= 800`) | `max(w, h): 800px`, WebP @ `0.8` | Same `800px` resize, WebP @ `0.6` | 50 KB – 95 KB | Parcel/delivery proof photos, physical labels, condition inspection needing higher visual fidelity |

### Why Width-Capping Matters for Portrait Screenshots
A 9:20 or scrolling phone screenshot (e.g., `1080×3600`) resized by *longest side = 800px* would shrink its width to `240px`, making receipt text unreadable for OCR. Capping **width** at `780px` preserves horizontal text legibility while letting Pass 2 (`600px @ 0.35`) catch unusually tall scrolling captures.

---

## 3. Pipeline Flowchart

```mermaid
flowchart TD
    Pick["User Picks / Takes Photo\n(sourceUri, sourceWidth?, sourceHeight?)"] --> Resize["Build Resize Action\n(Never upscale if already <= target)"]
    Resize --> Pass1["Pass 1: manipulateAsync()\nWebP + Primary Quality + base64: true"]
    Pass1 --> Measure1["Compute Exact Binary Bytes\ngetBase64ByteLength(dataUri)"]
    Measure1 --> Check1{"sizeBytes <= Ceiling\n(e.g. 110 KB)?"}

    Check1 -- "Yes" --> Done["Return CompressedImageResult\n{ uri, base64, width, height, sizeBytes }"]
    Check1 -- "No" --> Pass2["Pass 2 Fallback: manipulateAsync()\nFrom original sourceUri with\nFallback Resize + Lower Quality"]
    Pass2 --> Measure2["Re-compute Exact Binary Bytes"]
    Measure2 --> Check2{"sizeBytes <= Ceiling?"}

    Check2 -- "Yes" --> Done
    Check2 -- "No" --> Reject["Throw Ceiling Error\n(Fail fast on-device before API call)"]
```

> **Important**: Always run Pass 2 against the **original `sourceUri`**, not the already-compressed Pass 1 output, to avoid compounding generation loss and WebP re-encoding artifacts.

---

## 4. Production TypeScript Implementation

```typescript
// src/utils/imageCompression.ts
import * as ImageManipulator from 'expo-image-manipulator';

export interface CompressedImageResult {
  readonly uri: string;
  readonly base64: string;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
}

const DEFAULT_MAX_BYTES = 110 * 1024; // 110 KB hard ceiling

/**
 * Calculates exact decoded binary byte length of a base64 string or data URI.
 */
export function getBase64ByteLength(base64Str: string): number {
  const pureBase64 = base64Str
    .replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
    .replace(/\s+/g, '');
  const padding = pureBase64.endsWith('==') ? 2 : pureBase64.endsWith('=') ? 1 : 0;
  return Math.floor((pureBase64.length * 3) / 4) - padding;
}

/**
 * Preset A: Width-Capped Screenshot / Receipt Compression
 * - Pass 1: width <= 780px (no upscale), WebP @ 0.50
 * - Pass 2: width <= 600px (no upscale), WebP @ 0.35 (for extra-tall scrolling screenshots)
 * - Ceiling: strictly enforces <= maxBytes (default 110 KB)
 */
export async function compressScreenshot(
  sourceUri: string,
  sourceWidth?: number,
  sourceHeight?: number,
  maxBytes: number = DEFAULT_MAX_BYTES
): Promise<CompressedImageResult> {
  const TARGET_WIDTH_PX = 780;
  const FALLBACK_WIDTH_PX = 600;

  const actions: ImageManipulator.Action[] = [];
  if (!sourceWidth || sourceWidth > TARGET_WIDTH_PX) {
    actions.push({ resize: { width: TARGET_WIDTH_PX } });
  }

  let result = await ImageManipulator.manipulateAsync(sourceUri, actions, {
    compress: 0.5,
    format: ImageManipulator.SaveFormat.WEBP,
    base64: true,
  });

  let base64DataUri = `data:image/webp;base64,${result.base64}`;
  let sizeBytes = getBase64ByteLength(base64DataUri);

  // Automatic second-pass fallback for extra-tall scrolling screenshots
  if (sizeBytes > maxBytes) {
    const fallbackActions: ImageManipulator.Action[] =
      !sourceWidth || sourceWidth > FALLBACK_WIDTH_PX
        ? [{ resize: { width: FALLBACK_WIDTH_PX } }]
        : [];

    result = await ImageManipulator.manipulateAsync(sourceUri, fallbackActions, {
      compress: 0.35,
      format: ImageManipulator.SaveFormat.WEBP,
      base64: true,
    });

    base64DataUri = `data:image/webp;base64,${result.base64}`;
    sizeBytes = getBase64ByteLength(base64DataUri);
  }

  if (sizeBytes > maxBytes) {
    throw new Error(
      `Compressed image size (${Math.round(sizeBytes / 1024)} KB) exceeds ${Math.round(maxBytes / 1024)} KB limit.`
    );
  }

  return {
    uri: result.uri,
    base64: base64DataUri,
    width: result.width,
    height: result.height,
    sizeBytes,
  };
}

/**
 * Preset B: Longest-Side-Capped Camera / Proof Photo Compression
 * - Pass 1: longest side <= 800px (no upscale), WebP @ 0.80
 * - Pass 2: same 800px resize, WebP @ 0.60 (for high-entropy / noisy scenes)
 * - Ceiling: strictly enforces <= maxBytes (default 110 KB)
 */
export async function compressCameraPhoto(
  sourceUri: string,
  sourceWidth?: number,
  sourceHeight?: number,
  maxBytes: number = DEFAULT_MAX_BYTES
): Promise<CompressedImageResult> {
  const MAX_SIDE_PX = 800;
  const actions: ImageManipulator.Action[] = [];

  if (sourceWidth && sourceHeight) {
    if (sourceWidth > MAX_SIDE_PX || sourceHeight > MAX_SIDE_PX) {
      if (sourceWidth >= sourceHeight) {
        actions.push({ resize: { width: MAX_SIDE_PX } });
      } else {
        actions.push({ resize: { height: MAX_SIDE_PX } });
      }
    }
  } else {
    // Unknown dimensions: constrain width (preserves aspect ratio)
    actions.push({ resize: { width: MAX_SIDE_PX } });
  }

  let result = await ImageManipulator.manipulateAsync(sourceUri, actions, {
    compress: 0.8,
    format: ImageManipulator.SaveFormat.WEBP,
    base64: true,
  });

  let base64DataUri = `data:image/webp;base64,${result.base64}`;
  let sizeBytes = getBase64ByteLength(base64DataUri);

  // Automatic second-pass fallback for complex high-frequency scenes
  if (sizeBytes > maxBytes) {
    result = await ImageManipulator.manipulateAsync(sourceUri, actions, {
      compress: 0.6,
      format: ImageManipulator.SaveFormat.WEBP,
      base64: true,
    });

    base64DataUri = `data:image/webp;base64,${result.base64}`;
    sizeBytes = getBase64ByteLength(base64DataUri);
  }

  if (sizeBytes > maxBytes) {
    throw new Error(
      `Compressed photo size (${Math.round(sizeBytes / 1024)} KB) exceeds ${Math.round(maxBytes / 1024)} KB limit.`
    );
  }

  return {
    uri: result.uri,
    base64: base64DataUri,
    width: result.width,
    height: result.height,
    sizeBytes,
  };
}
```

---

## 5. Edge Cases & Verification Checklist

### Edge Cases
- **Unknown dimensions (`sourceWidth` / `sourceHeight` omitted)**: Both presets safely default to `{ resize: { width: TARGET } }`, which `expo-image-manipulator` scales proportionally without distortion.
- **Already-small images**: When `sourceWidth <= 780` (or both sides `<= 800`), `actions` remains `[]`, avoiding blurry upscaling while still converting PNG/JPEG/HEIC to WebP.
- **Backend parity**: Ensure the backend's image size validator uses the same binary byte calculation (decoded `Buffer.from(pureBase64, 'base64').byteLength` or equivalent) against the same ceiling (`110 * 1024`).

### Verification Checklist
- [ ] `getBase64ByteLength('data:image/webp;base64,AAAA') === 3` and `getBase64ByteLength('data:image/webp;base64,AA==') === 1`.
- [ ] A 12 MP camera photo (`4000×3000`) compresses to `800×600` WebP `< 110 KB`.
- [ ] A small `400×400` image is **not** upscaled (`result.width === 400`).
- [ ] An extra-tall scrolling screenshot triggers Pass 2 (`600px @ 0.35`) automatically and stays under `110 KB`.
- [ ] If Pass 2 still exceeds `maxBytes`, a clear error is thrown before any network request is dispatched.
