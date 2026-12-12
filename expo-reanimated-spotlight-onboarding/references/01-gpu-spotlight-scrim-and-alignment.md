# 01 — GPU-Composited Spotlight Scrim Geometry & Root-Window Alignment

This reference details the core architecture of the spotlight system: shared TypeScript contracts, `measureTargetRef`, root-window mounting in `app/_layout.tsx`, `SpotlightContext` lifecycle orchestration, and the zero-redraw GPU-composited `AnimatedSpotlightOverlay`.

---

## 1. Shared Contracts (`types.ts` & `measureTargetRef.ts`)

Keep all spotlight geometry and tour entry contracts strictly typed and UI-agnostic:

```ts
// src/components/onboarding/types.ts
import type { ReactNode } from 'react';

export type TutorialPartId =
  | 'home'
  | 'create_order'
  | 'orders'
  | 'alerts'
  | 'settings';

export type SpotlightShape = 'circle' | 'ellipse' | 'rect';
export type SpotlightPlacement = 'auto' | 'above' | 'below';

export interface SpotlightTargetRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SpotlightStep {
  id: string;
  title: string;
  description: string;
  ctaLabel?: string;
  helperText?: string;
  /** 'circle' for FABs/buttons, 'rect' for cards/bars, 'ellipse' for pills/wide controls. */
  shape?: SpotlightShape;
  /** 'auto' chooses above/below based on whether targetCy is in the upper 52% of the overlay. */
  placement?: SpotlightPlacement;
  /** Extra clear room around the measured target before feathering begins (px). */
  padding?: number;
  /** Optional custom vertical gap between the spotlighted target and the callout card (px). */
  calloutGap?: number;
  /** Starting spotlight radius as a multiplier of max(screenWidth, screenHeight) before contracting. */
  startRadiusFactor?: number;
  /** Optional rich visual/interactive content rendered inside the callout body below description. */
  renderContent?: () => ReactNode;
  /** Expands callout card closer to full width for visual/screenshot comparison steps. */
  wide?: boolean;
  /** Consecutive steps sharing a group ID keep the bubble mounted and steady in place. */
  sameTargetGroup?: string;
  /** Called if the user taps directly on the spotlighted target itself (runs after dismiss animation). */
  onTargetPress?: () => void;
}

export interface SpotlightTourEntry {
  step: SpotlightStep;
  /** Resolves the target element's current window rect right before displaying this step. */
  measure: () => Promise<SpotlightTargetRect | null>;
}
```

Every target view MUST set `collapsable={false}` so Android does not strip the wrapper from the native view hierarchy before `measureInWindow` runs:

```ts
// src/components/onboarding/measureTargetRef.ts
import type { ComponentRef, RefObject } from 'react';
import type { View } from 'react-native';
import type { SpotlightTargetRect } from './types';

export function measureTargetRef(
  ref: RefObject<ComponentRef<typeof View> | null>
): Promise<SpotlightTargetRect | null> {
  return new Promise((resolve) => {
    const node = ref.current;
    if (!node) {
      resolve(null);
      return;
    }
    node.measureInWindow((x, y, width, height) => {
      if (width > 0 && height > 0) {
        resolve({ x, y, width, height });
      } else {
        resolve(null);
      }
    });
  });
}
```

---

## 2. Root-Window Alignment (Why NOT `<Modal>`)

Mounting a spotlight inside React Native's `<Modal statusBarTranslucent>` creates a separate Android dialog window whose coordinate origin `(0, 0)` often disagrees with the main Activity window returned by `targetRef.measureInWindow` (producing 24–48px vertical status-bar drift or an uncovered white strip above the Android gesture bar).

Instead, mount `SpotlightProvider` in `src/app/_layout.tsx` **wrapping `SafeAreaView`** inside the root full-screen `<View>`:

```tsx
// src/app/_layout.tsx
function RootAppContent() {
  return (
    <View style={{ flex: 1, backgroundColor: '#ffffff' }}>
      <SpotlightProvider>
        <SafeAreaView
          style={{ flex: 1, backgroundColor: '#ffffff' }}
          edges={['top', 'left', 'right', 'bottom']}
        >
          <StatusBar style="dark" />
          <View style={{ flex: 1, backgroundColor: '#ffffff' }}>
            <Slot />
          </View>
        </SafeAreaView>
      </SpotlightProvider>
    </View>
  );
}
```

Inside `AnimatedSpotlightOverlay`, the root overlay `View` also calls `measureInWindow` in `onLayout`:

```ts
const localCx = displayRect
  ? displayRect.x - overlayBox.x + displayRect.width / 2
  : canvasWidth - 48;
const localCy = displayRect
  ? displayRect.y - overlayBox.y + displayRect.height / 2
  : canvasHeight - 116;
```

Because **both** `displayRect` and `overlayBox` are measured via `measureInWindow` in the exact same root window, any top inset or window offset cancels out identically to `0px` error.

---

## 3. 60fps GPU-Composited Scrim Geometry

Animating an SVG `<Mask>` or redrawing `<Circle>`/`<Rect>` props on every animation frame triggers continuous vector re-tessellation on the CPU/native bridge. Instead, rasterize a single static `200x200` SVG **once** on mount (`React.memo`) and scale/translate it on the GPU alongside 4 solid opaque curtains.

### Geometry Constants & Seam Math

```ts
const SCRIM_HEX = '#0f172a';
const SCRIM_TARGET_OPACITY = 0.82;
const FOCUS_EASING = Easing.bezier(0.16, 1, 0.3, 1);

const BASE_TILE_SIZE = 200;
const BASE_HALF = BASE_TILE_SIZE / 2;         // 100
const CIRCLE_CLEAR_RADIUS = BASE_HALF * 0.31; // 31.0 (0..31% transparent core)
const ELLIPSE_CLEAR_RADIUS = BASE_HALF * 0.54;// 54.0 (tighter feather ratio for wide pills)
const RECT_CLEAR_RADIUS = BASE_HALF * 0.64;   // 64.0 (clear inner box 36..164; 24px feather + 12px solid margin)
const CURTAIN_ANCHOR_HALF = BASE_HALF * 0.93; // 93.0 (safely overlaps the 88..100% solid ring)
```

Why `CURTAIN_ANCHOR_HALF = 93` works without seams:
- In `StaticFeatheredTile`, the radial gradient reaches `stopOpacity="1"` at `88%` (`r = 88px`) and stays `100%` opaque out to `100%` (`100px`).
- In `StaticFeatheredRectTile`, each 36px side strip is `100%` opaque from `0..12px` (`0%..33%` of `36px`, i.e., `88..100px` from center).
- Anchoring all 4 solid `#0f172a` curtains at `±93 * tileScale` puts every curtain edge squarely inside the `88..100` solid ring—providing a `5 * tileScale` safety buffer against sub-pixel gaps during GPU scaling.
- Because the 4 curtains and the tile are all `100%` opaque `#0f172a` inside a **single** `<Animated.View needsOffscreenAlphaCompositing renderToHardwareTextureAndroid>` whose wrapper opacity is `backdropOpacity * 0.82`, the GPU flattens the entire scrim at alpha `1.0` first and applies `0.82` once—guaranteeing **zero** overlap darkening.

### Tile 1: Circular / Elliptical Radial Feather (`StaticFeatheredTile`)

```tsx
const StaticFeatheredTile = React.memo(() => (
  <Svg width={BASE_TILE_SIZE} height={BASE_TILE_SIZE} viewBox="0 0 200 200">
    <Defs>
      <RadialGradient
        id="spotlightRadialFeather"
        cx="50%"
        cy="50%"
        r="50%"
        fx="50%"
        fy="50%"
      >
        <Stop offset="0%" stopColor={SCRIM_HEX} stopOpacity="0" />
        <Stop offset="31%" stopColor={SCRIM_HEX} stopOpacity="0" />
        <Stop offset="42%" stopColor={SCRIM_HEX} stopOpacity="0.06" />
        <Stop offset="53%" stopColor={SCRIM_HEX} stopOpacity="0.22" />
        <Stop offset="65%" stopColor={SCRIM_HEX} stopOpacity="0.48" />
        <Stop offset="76%" stopColor={SCRIM_HEX} stopOpacity="0.76" />
        <Stop offset="84%" stopColor={SCRIM_HEX} stopOpacity="0.94" />
        <Stop offset="88%" stopColor={SCRIM_HEX} stopOpacity="1" />
        <Stop offset="100%" stopColor={SCRIM_HEX} stopOpacity="1" />
      </RadialGradient>
    </Defs>
    <Rect
      x="0"
      y="0"
      width={BASE_TILE_SIZE}
      height={BASE_TILE_SIZE}
      fill="url(#spotlightRadialFeather)"
    />
  </Svg>
));
```

### Tile 2: 4-Side Porter-Duff Rounded Rectangle (`StaticFeatheredRectTile`)

Four continuous `<LinearGradient>` edge strips (`36px` thick each) overlap at the four corners inside one static SVG. At every corner pixel where horizontal edge alpha $a$ meets vertical edge alpha $b$, Porter-Duff source-over compositing yields:

$$\alpha_{\text{corner}} = 1 - (1 - a)(1 - b)$$

This mathematically generates smooth, feathered rounded corners with zero gradient banding, zero custom shaders, and zero cross-view seams:

```tsx
const StaticFeatheredRectTile = React.memo(() => (
  <Svg width={BASE_TILE_SIZE} height={BASE_TILE_SIZE} viewBox="0 0 200 200">
    <Defs>
      <LinearGradient id="rectGradTop" x1="0%" y1="0%" x2="0%" y2="100%">
        <Stop offset="0%" stopColor={SCRIM_HEX} stopOpacity="1" />
        <Stop offset="33%" stopColor={SCRIM_HEX} stopOpacity="1" />
        <Stop offset="48%" stopColor={SCRIM_HEX} stopOpacity="0.82" />
        <Stop offset="66%" stopColor={SCRIM_HEX} stopOpacity="0.45" />
        <Stop offset="84%" stopColor={SCRIM_HEX} stopOpacity="0.12" />
        <Stop offset="100%" stopColor={SCRIM_HEX} stopOpacity="0" />
      </LinearGradient>
      <LinearGradient id="rectGradBottom" x1="0%" y1="100%" x2="0%" y2="0%">
        <Stop offset="0%" stopColor={SCRIM_HEX} stopOpacity="1" />
        <Stop offset="33%" stopColor={SCRIM_HEX} stopOpacity="1" />
        <Stop offset="48%" stopColor={SCRIM_HEX} stopOpacity="0.82" />
        <Stop offset="66%" stopColor={SCRIM_HEX} stopOpacity="0.45" />
        <Stop offset="84%" stopColor={SCRIM_HEX} stopOpacity="0.12" />
        <Stop offset="100%" stopColor={SCRIM_HEX} stopOpacity="0" />
      </LinearGradient>
      <LinearGradient id="rectGradLeft" x1="0%" y1="0%" x2="100%" y2="0%">
        <Stop offset="0%" stopColor={SCRIM_HEX} stopOpacity="1" />
        <Stop offset="33%" stopColor={SCRIM_HEX} stopOpacity="1" />
        <Stop offset="48%" stopColor={SCRIM_HEX} stopOpacity="0.82" />
        <Stop offset="66%" stopColor={SCRIM_HEX} stopOpacity="0.45" />
        <Stop offset="84%" stopColor={SCRIM_HEX} stopOpacity="0.12" />
        <Stop offset="100%" stopColor={SCRIM_HEX} stopOpacity="0" />
      </LinearGradient>
      <LinearGradient id="rectGradRight" x1="100%" y1="0%" x2="0%" y2="0%">
        <Stop offset="0%" stopColor={SCRIM_HEX} stopOpacity="1" />
        <Stop offset="33%" stopColor={SCRIM_HEX} stopOpacity="1" />
        <Stop offset="48%" stopColor={SCRIM_HEX} stopOpacity="0.82" />
        <Stop offset="66%" stopColor={SCRIM_HEX} stopOpacity="0.45" />
        <Stop offset="84%" stopColor={SCRIM_HEX} stopOpacity="0.12" />
        <Stop offset="100%" stopColor={SCRIM_HEX} stopOpacity="0" />
      </LinearGradient>
    </Defs>
    <Rect x="0" y="0" width={BASE_TILE_SIZE} height={36} fill="url(#rectGradTop)" />
    <Rect x="0" y={BASE_TILE_SIZE - 36} width={BASE_TILE_SIZE} height={36} fill="url(#rectGradBottom)" />
    <Rect x="0" y="0" width={36} height={BASE_TILE_SIZE} fill="url(#rectGradLeft)" />
    <Rect x={BASE_TILE_SIZE - 36} y="0" width={36} height={BASE_TILE_SIZE} fill="url(#rectGradRight)" />
  </Svg>
));
```

### Target Scale & Curtain Transform Formulas

Compute target scales from the measured rectangle and clear reference radius:

```ts
const isRect = displayStep?.shape === 'rect';
const isEllipse = displayStep?.shape === 'ellipse';
const padding = displayStep?.padding ?? (isRect ? 4 : isEllipse ? 10 : 4);

const targetRadiusX = displayRect
  ? isRect || isEllipse
    ? displayRect.width / 2 + padding
    : Math.max(displayRect.width, displayRect.height) / 2 + padding
  : 32;
const targetRadiusY = displayRect
  ? isRect || isEllipse
    ? displayRect.height / 2 + padding
    : Math.max(displayRect.width, displayRect.height) / 2 + padding
  : 32;

const clearRefRadius = isRect
  ? RECT_CLEAR_RADIUS
  : isEllipse
    ? ELLIPSE_CLEAR_RADIUS
    : CIRCLE_CLEAR_RADIUS;

const targetScaleX = targetRadiusX / clearRefRadius;
const targetScaleY = targetRadiusY / clearRefRadius;

const startRadius = Math.min(
  Math.max(canvasWidth, canvasHeight) * (displayStep?.startRadiusFactor ?? 0.36),
  310
);
const startScaleX = isRect
  ? targetScaleX * 1.35
  : Math.max(targetScaleX * 2.2, startRadius / BASE_HALF);
const startScaleY = isRect
  ? targetScaleY * 1.35
  : Math.max(targetScaleY * 2.2, startRadius / BASE_HALF);
```

Drive the tile and all 4 curtains (`width: canvasWidth, height: canvasHeight`, positioned at `left: 0, top: 0`) entirely on the UI thread:

```ts
const animatedScrimGroupStyle = useAnimatedStyle(() => ({
  opacity: backdropOpacity.value * SCRIM_TARGET_OPACITY,
}));

// Tile base style has `left: -BASE_HALF, top: -BASE_HALF` so translateX/Y maps directly to center.
const animatedTileStyle = useAnimatedStyle(() => ({
  transform: [
    { translateX: focusCx.value },
    { translateY: focusCy.value },
    { scaleX: tileScaleX.value },
    { scaleY: tileScaleY.value },
  ],
}));

const topCurtainStyle = useAnimatedStyle(() => ({
  transform: [{ translateY: focusCy.value - CURTAIN_ANCHOR_HALF * tileScaleY.value - canvasHeight }],
}));
const bottomCurtainStyle = useAnimatedStyle(() => ({
  transform: [{ translateY: focusCy.value + CURTAIN_ANCHOR_HALF * tileScaleY.value }],
}));
const leftCurtainStyle = useAnimatedStyle(() => ({
  transform: [{ translateX: focusCx.value - CURTAIN_ANCHOR_HALF * tileScaleX.value - canvasWidth }],
}));
const rightCurtainStyle = useAnimatedStyle(() => ({
  transform: [{ translateX: focusCx.value + CURTAIN_ANCHOR_HALF * tileScaleX.value }],
}));
```

### Motion Choreography & Edge-Case Guards

1. **`metricsRef` Snapshot Protection**: Store `{ localCx, localCy, startScaleX, startScaleY, targetScaleX, targetScaleY }` in a mutable ref so async `onLayout` updates never trigger effect re-runs that cancel active contraction or glide animations. Sync `overlayBox` correction into `focusCx`/`focusCy` once via a dedicated `useEffect([hasMeasuredOverlay])`.
2. **Steady Rectangular Cards vs. Breathing Circles**: Apply subtle idle breathing (`1.0x -> 1.045x -> 1.0x`, `1400ms` each way, infinite `withRepeat`) **only** when `step.shape !== 'rect'`. Rectangular card cutouts remain rock-steady once settled (`520ms` initial / `420ms` step glide).
3. **Interactive Hit Zones**:
   - Full-screen backdrop `<Pressable style={StyleSheet.absoluteFill} onPress={handlePrimaryAction} />` advances to the next step (or dismisses on the final step).
   - Over the cutout, mount `<Pressable style={styles.targetHitZone} onPress={handleTargetPress} />` (`min 68x68px`, `zIndex: 20`). If `displayStep.onTargetPress` is defined (e.g., tapping the highlighted `+` FAB), run `runDismissAnimation(displayStep.onTargetPress)` so the scrim smoothly opens (`1.45x`, `190ms`) and invokes the callback in `runOnJS(finishClose)`.
4. **Android Hardware Back Dismissal**: While `isRendered` is true, subscribe to `BackHandler.addEventListener('hardwareBackPress', ...)` calling `runDismissAnimation()` and returning `true` so Android Back closes the tutorial instead of exiting the screen.
5. **Snapshot Refs for Exit Animation**: Cache `activeStepRef` and `activeRectRef` whenever `step`/`targetRect` are non-null so the `190ms` fade-out and beam-expansion still have valid geometry after context state clears.

---

## 4. `SpotlightContext` Orchestration & Lifecycle

```mermaid
sequenceDiagram
    participant Screen
    participant Context as SpotlightProvider
    participant Storage
    participant Overlay as AnimatedSpotlightOverlay

    Screen->>Context: startFirstTimeTour(userId, partId, entries)
    Context->>Context: Check checkedFirstTimePartsRef (in-memory)
    Context->>Storage: getSeenTutorials(userId)
    Storage-->>Context: seenParts[]
    Context->>Storage: markTutorialSeen(userId, partId) (immediate)
    Context->>Screen: onBeforeStart() (scroll to y=0)
    Context->>Context: Set tourSession -> isTutorialMode = true
    Context->>Context: await waitTwoFrames() (mock data renders)
    Context->>Screen: entry.measure() (measureInWindow)
    Screen-->>Context: SpotlightTargetRect
    Context->>Overlay: Render active step + targetRect
```

### Critical `SpotlightContext` Patterns

1. **Double-Frame Layout Barrier (`waitTwoFrames`)**:
   When `startTour` enables `isTutorialMode = true`, React needs one frame to commit mock fixtures to the tree and a second frame for Yoga/native layout to settle before `measureInWindow` returns accurate coordinates:
   ```ts
   const waitTwoFrames = (): Promise<void> =>
     new Promise((resolve) => {
       requestAnimationFrame(() => {
         requestAnimationFrame(() => resolve());
       });
     });
   ```

2. **Monotonic Session ID (`sessionIdRef`) Race Guard**:
   Increment `sessionIdRef.current` whenever a tour starts, ends, or switches to a standalone `showSpotlight`. Check `if (sessionIdRef.current !== session.id) return;` both before and after `await entry.measure()` so stale async measurements never resurrect a dismissed tour.

3. **Auto-Skipping Unmeasurable Steps**:
   In `showTourStepAt(session, startIndex, direction: 1 | -1 = 1)`, loop in `direction` until `entry.measure()` returns a rect with `width > 0 && height > 0`. If moving forward (`direction === 1`) and no measurable steps remain, call `endTour()` cleanly.

4. **Cross-Layout Target Registry**:
   Shared navigation shells (e.g., `BottomNav` center `+` FAB) live outside screen components. Register them on mount and measure by ID:
   ```ts
   // Inside BottomNav.tsx
   const fabRef = useRef<ComponentRef<typeof View>>(null);
   const { registerTarget } = useSpotlight();
   useEffect(() => registerTarget('bottom-nav-add-item', fabRef), [registerTarget]);

   // Inside HomeScreen tour entries
   measure: () => measureRegisteredTarget('bottom-nav-add-item')
   ```
   The cleanup function checks `registeredTargetsRef.current.get(id) === ref` before deleting so fast remounts never accidentally unregister the newer instance.

5. **First-Time Persistence Before Launch**:
   `startFirstTimeTour` guards duplicate triggers in-memory (`checkedFirstTimePartsRef` keyed by `${userId}:${partId}`) and persists `markTutorialSeen(userId, partId)` **immediately** before calling `startTour`. A user who force-quits or hits hardware Back mid-tour is never trapped in a looping tutorial on next launch.

6. **Auto-Expiring Cross-Screen Manual Replay (`requestTourReplay` + `useSpotlightReplay`)**:
   To replay a tutorial for another tab from a global Help menu, call `requestTourReplay(partId, { onComplete })` and navigate to that tab. Store an auto-expiry timer (`2500ms`) so if the user navigates elsewhere before the target screen becomes ready, the pending replay expires cleanly instead of ambushing them minutes later. Pair with a small `useSpotlightReplay` hook on each screen that consumes `clearPendingReplay(partId)` once `isActiveScreen && isReady`, and also clears the pending request if `isActiveScreen` flips from `true` to `false`.
