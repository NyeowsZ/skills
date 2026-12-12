# 03 — Interactive Screenshot Camera Guide Player & Pointer Choreography

This reference codifies `InteractiveGuidePlayer` and `GuidePointerOverlay`: a lightweight, 60fps Reanimated alternative to tutorial videos that animates smooth pan/zoom camera moves, a crisp unscaled vector hand pointer, tap ripples, highlight boxes, and screenshot shutter feedback over compressed WebP stills.

---

## 1. Why Animated Stills Beat Embedded Video

- **Tiny bundle footprint**: 3–5 cropped WebP screenshots (~450–480px wide) cost ~40–80 KB total vs. megabytes for MP4/H.264 screen recordings.
- **Zero codec / decoder jank**: No native `expo-av` / `expo-video` startup black frame, audio-focus hijacking, or Android MediaCodec surface clipping inside modals.
- **Deterministic interactive playback**: Users can jump directly to any step via pagination dots, and switching between provider flows (e.g., Marketplace A / B / C) resets cleanly in a single React render.

---

## 2. Step Schema & Normalized `[0..1]` Coordinates

All spatial coordinates (`camera.focusX/Y`, `pointer.x/y`, `highlight.{x,y,width,height}`) are **normalized to `[0..1]` in image space** (`0,0` = top-left of the screenshot, `1,1` = bottom-right). This keeps step definitions 100% independent of device screen density, modal width, or `frameHeight`.

```ts
export interface GuideHighlightBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly borderRadius?: number;
}

export interface InteractiveGuideStep {
  readonly id: string;
  readonly image: ImageSourcePropType;
  /** Exact naturalWidth / naturalHeight of the screenshot asset (e.g. 480 / 1019). */
  readonly imageAspect: number;
  readonly caption: string;
  readonly durationMs: number;
  readonly camera: {
    readonly focusX: number; // 0..1 in image space
    readonly focusY: number; // 0..1 in image space
    readonly scale: number;  // 1.0 = full contain fit, 1.6..2.2 = zoomed detail
  };
  readonly pointer?: {
    readonly x: number;
    readonly y: number;
    readonly glideMs?: number; // default 420ms
    readonly tapAtMs?: number; // triggers press-scale + ripple if set
  };
  readonly highlight?: GuideHighlightBox;
  /** Triggers camera micro-recoil + white shutter flash + floating "Screenshotted" pill. */
  readonly isScreenshot?: boolean;
}
```

---

## 3. Exact Containment & Edge-Clamped Camera Math

### Step A: `fitContainRect` (Letterbox-Exact Image Rect)

Because the outer frame has `FRAME_PADDING = 8` (`FRAME_INSET = 16`), measure the inner viewport (`innerW = Math.max(1, width - FRAME_INSET)`, `innerH = Math.max(1, height - FRAME_INSET)`) in `onLayout` and compute the exact `resizeMode="contain"` bounding box:

```ts
interface FittedRect {
  readonly imgW: number;
  readonly imgH: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

function fitContainRect(
  frameW: number,
  frameH: number,
  aspect: number
): FittedRect {
  if (frameW <= 0 || frameH <= 0 || aspect <= 0) {
    return { imgW: 0, imgH: 0, offsetX: 0, offsetY: 0 };
  }
  const frameAspect = frameW / frameH;
  const imgW = frameAspect > aspect ? frameH * aspect : frameW;
  const imgH = frameAspect > aspect ? frameH : frameW / aspect;
  return {
    imgW,
    imgH,
    offsetX: (frameW - imgW) / 2,
    offsetY: (frameH - imgH) / 2,
  };
}
```

### Step B: `computeCameraTransform` (Centering + Edge Clamping)

React Native scales a view around its center `(frameW / 2, frameH / 2)`. To center normalized point `(focusX, focusY)` inside the viewport at zoom `scale`, translate by `(-scale * dx, -scale * dy)`, then clamp `tx`/`ty` so zoomed edges never pull away from the frame boundary into dead background space:

```ts
function computeCameraTransform(
  frameW: number,
  frameH: number,
  rect: FittedRect,
  focusX: number,
  focusY: number,
  scale: number
): { tx: number; ty: number; scale: number } {
  const px = rect.offsetX + focusX * rect.imgW;
  const py = rect.offsetY + focusY * rect.imgH;
  const dx = px - frameW / 2;
  const dy = py - frameH / 2;

  const maxTx = Math.max(0, (rect.imgW * scale - frameW) / 2);
  const maxTy = Math.max(0, (rect.imgH * scale - frameH) / 2);

  const tx = Math.max(-maxTx, Math.min(maxTx, -scale * dx));
  const ty = Math.max(-maxTy, Math.min(maxTy, -scale * dy));
  return { tx, ty, scale };
}
```

Apply the camera transform in exact order (`translateX`, `translateY`, then `scale`):

```ts
const cameraAnimatedStyle = useAnimatedStyle(() => ({
  transform: [
    { translateX: cameraTx.value },
    { translateY: cameraTy.value },
    { scale: cameraScale.value },
  ],
}));
```

---

## 4. Deduplicated Mounted Image Stack (Zero Decode Flicker)

Walkthroughs frequently reuse the same screenshot across consecutive steps (e.g., Step 3 zooms to `1.85x` on a tracking ID, then Step 4 zooms back out to `1.0x` on the same image for the full-page screenshot animation). Swapping `<Image source={...} />` on step changes causes a 1-frame white decode flash on Android.

Deduplicate all step images once via `useMemo`, keep every unique `<Image>` mounted inside `cameraStage`, and toggle `opacity: isActive ? 1 : 0`:

```tsx
const uniqueImages = useMemo(() => {
  const seen: { source: ImageSourcePropType; aspect: number }[] = [];
  for (const s of steps) {
    if (!seen.some((item) => item.source === s.image)) {
      seen.push({ source: s.image, aspect: s.imageAspect });
    }
  }
  return seen;
}, [steps]);

const activeImageIndex = uniqueImages.findIndex(
  (item) => item.source === currentStep.image
);
```

Inside `<Animated.View style={[styles.cameraStage, cameraAnimatedStyle]}>`, also render `GuideHighlightOverlay` inside an `overlayBox` matching `activeRect` (`left: offsetX, top: offsetY, width: imgW, height: imgH`) so highlight boxes scale and pan **with** the screenshot pixels.

---

## 5. Unscaled UI-Thread Pointer Projection (`GuidePointerOverlay`)

If the pointing hand SVG lived inside `cameraStage`, zooming the camera to `2.0x` would blow up the hand to a blurry giant cursor. Instead, mount `GuidePointerOverlay` in a **sibling** `pointerStage` (inset by `FRAME_PADDING` on all 4 sides, outside `cameraStage`) and project `(ptrX, ptrY)` through the live Reanimated camera SharedValues on the UI thread:

```ts
const pointerContainerStyle = useAnimatedStyle(() => {
  const px = offsetX + ptrX.value * imgWidth;
  const py = offsetY + ptrY.value * imgHeight;
  const screenX =
    frameWidth / 2 + cameraTx.value + cameraScale.value * (px - frameWidth / 2);
  const screenY =
    frameHeight / 2 + cameraTy.value + cameraScale.value * (py - frameHeight / 2);

  return {
    opacity: ptrOpacity.value,
    transform: [
      { translateX: screenX },
      { translateY: screenY },
      { scale: ptrPressScale.value },
    ],
  };
});
```

### Fingertip Anchor Alignment
Center an `84x84` (`BOX_SIZE = 84`, `CENTER = 42`) container at `left: -CENTER, top: -CENTER` so `translateX/Y` places the container's center `(42, 42)` directly on `(screenX, screenY)`:
- **Tap ripple**: `32x32` circle at `left: CENTER - 16, top: CENTER - 16`, animating `opacity: active ? (1 - p) * 0.75 : 0` and `scale: 0.35 + p * 1.45`.
- **Hand SVG**: `36x36` rendered from a `24x24` `viewBox` (`1.5x` scale). If the index fingertip in the `24x24` path sits at `(8, 2)`, its rendered offset is `(TIP_X = 12, TIP_Y = 3)`. Position `handSvgWrap` at `left: CENTER - TIP_X, top: CENTER - TIP_Y` so the exact fingertip lands pixel-perfect on the ripple center and target coordinate.

---

## 6. Step Choreography Timeline & Cancellation Discipline

Every time `safeIndex` or `steps` changes, **cancel** and reset all transient animations before scheduling the new step's timeline so rapid dot taps never leave stray flashes or ripples behind:

```ts
cancelAnimation(ptrPressScale);
cancelAnimation(rippleProgress);
cancelAnimation(shutterFlash);
cancelAnimation(screenshotToast);
ptrPressScale.value = 1;
rippleProgress.value = 0;
shutterFlash.value = 0;
screenshotToast.value = 0;
```

| Channel | Timing & Easing | Behavior |
| :--- | :--- | :--- |
| **Camera Pan/Zoom** | `520ms`, `Easing.bezier(0.22, 1, 0.36, 1)` | Smoothly pans & zooms `cameraTx`, `cameraTy`, `cameraScale`. |
| **Pointer Glide** | `glideMs ?? 420ms`, standard bezier | Glides `ptrX` / `ptrY` to target; fades `ptrOpacity` in (`180ms`) or out (`200ms`). |
| **Tap Press-Scale** | Delay `tapAtMs`: `110ms` to `0.84` -> `150ms` to `1.0` | Tactile press recoil centered on the fingertip. |
| **Tap Ripple** | Delay `tapAtMs + 40ms`: `420ms` (`0 -> 1`, cubic out) | Expanding translucent accent ring originating from the fingertip. |
| **Highlight Pulse** | Delay `180ms`: `220ms` (`1`) -> `360ms` (`0.45`) -> `300ms` (`1`) | Draws attention to a bounded box (e.g., tracking ID row) without permanent blinking. |
| **Screenshot Capture (`isScreenshot`)** | Camera zoom -> delay `160ms` -> `110ms` recoil (`scale * 0.95`) -> `240ms` back to `scale`; `shutterFlash` at `680ms` (`110ms` to `0.88` -> `420ms` to `0`); `screenshotToast` at `820ms` (`260ms` fade + `6px` slide-up) | Emulates a native OS screenshot capture inside the player frame. |

Auto-advance loops cleanly via `setTimeout(..., currentStep.durationMs)` gated on `frameSize && steps.length > 1`, and resets `stepIndex` to `0` whenever the `steps` array reference changes (e.g., user switches provider tabs).

---

## 7. Authoring Step Sequences & Troubleshooting

### Example Step Sequence

```ts
const SAMPLE_ASPECT = 480 / 1019;

export const MARKETPLACE_GUIDE_STEPS: readonly InteractiveGuideStep[] = [
  {
    id: 'step-open-orders',
    image: require('../../../assets/guides/screen-1-profile.webp'),
    imageAspect: SAMPLE_ASPECT,
    caption: '1. Tap To Receive',
    durationMs: 1450,
    camera: { focusX: 0.62, focusY: 0.37, scale: 1.85 },
    pointer: { x: 0.625, y: 0.369, glideMs: 360, tapAtMs: 560 },
  },
  {
    id: 'step-inspect-code',
    image: require('../../../assets/guides/screen-2-details.webp'),
    imageAspect: SAMPLE_ASPECT,
    caption: '2. Confirm Tracking # is visible',
    durationMs: 1650,
    camera: { focusX: 0.5, focusY: 0.26, scale: 1.85 },
    highlight: { x: 0.03, y: 0.232, width: 0.94, height: 0.055, borderRadius: 8 },
  },
  {
    id: 'step-capture-full',
    image: require('../../../assets/guides/screen-2-details.webp'),
    imageAspect: SAMPLE_ASPECT,
    caption: '3. Screenshot full page',
    durationMs: 2400,
    camera: { focusX: 0.5, focusY: 0.5, scale: 1 },
    highlight: { x: 0.03, y: 0.232, width: 0.94, height: 0.055, borderRadius: 8 },
    isScreenshot: true,
  },
];
```

### Troubleshooting Matrix

| Symptom | Root Cause | Fix |
| :--- | :--- | :--- |
| Pointer lands slightly off target when zoomed | `imageAspect` does not match the actual WebP `width / height` | Re-measure asset dimensions and set exact `naturalWidth / naturalHeight`. |
| Pointer stretches or blurs on zoom | Pointer rendered inside `cameraStage` instead of sibling `pointerStage` | Keep `GuidePointerOverlay` in `pointerStage` and project through `cameraTx/Ty/Scale`. |
| White flash when transitioning between steps sharing an image | Re-rendering a single `<Image source={currentStep.image} />` | Mount deduplicated `uniqueImages` once and toggle `opacity: isActive ? 1 : 0`. |
| Spotlight cutout shifted 24–48px down on Android | Spotlight rendered inside `<Modal>` instead of root sibling of `SafeAreaView` | Mount `SpotlightProvider` in `app/_layout.tsx` and subtract `overlayBox.x/y`. |
| Dark cross-shaped seam around spotlight tile | Opacity set on individual curtains/tile instead of one offscreen wrapper | Keep curtains/tile opaque `#0f172a` and set `opacity: backdrop * 0.82` on one `needsOffscreenAlphaCompositing` + `renderToHardwareTextureAndroid` view. |
| Callout card corners or shadow clipped on Android | `elevation` and `overflow: 'hidden'` on same `View`, or missing bleed padding | Separate `shadowShell` and `cardClip` inside a `BLEED_X/TOP/BOTTOM` padded wrapper. |
| Target `measureInWindow` returns `0x0` on Android | View flattened by Android view hierarchy or measured before mock data rendered | Add `collapsable={false}` to the target `<View>` and wait `waitTwoFrames()` before measuring. |
