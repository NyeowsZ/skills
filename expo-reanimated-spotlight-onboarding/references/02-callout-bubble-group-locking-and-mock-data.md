# 02 — Unclipped Callout Bubble, Same-Target Locking & Single-Boundary Mock Data

This reference covers the speech-bubble callout card (`SpotlightCalloutCard`), Android shadow/corner clipping prevention, `sameTargetGroup` in-place locking with crossfade previews, and the single-boundary mock data architecture for empty states and non-mutating live form demos.

---

## 1. Unclipped `SpotlightCalloutCard` Architecture

### Why Standard Rounded Cards Clip on Android
On Android, placing `elevation` (shadow) and `overflow: 'hidden'` + `borderRadius` on the same `View`—or animating `opacity` on a parent with `needsOffscreenAlphaCompositing` without extra bleed padding—causes Android's hardware layer bounds to shear off drop shadows, bottom borders, and protruding speech-bubble carets.

### Three-Layer Bleed & Shadow Separation Pattern

```
Animated.View (wrapper: needsOffscreenAlphaCompositing, padded by BLEED_X/TOP/BOTTOM)
  └── View (cardAnchor: position relative)
        ├── [optional] View (caretWrapTop: top = -(CARET_HEIGHT - 1), zIndex 5) -> Svg upward caret (#ffffff fill)
        ├── Animated.View (shadowShell: elevation 7, iOS shadow, borderRadius 20, NO overflow hidden)
        │     └── Animated.View (cardClip: borderRadius 20, 1px border, overflow 'hidden')
        │           ├── View (bodySection: #ffffff, title + stepCounter + description + renderContent())
        │           └── View (footerTray: #f8fafc, Skip/helperText + Back + Next/Got It)
        └── [optional] View (caretWrapBottom: bottom = -(CARET_HEIGHT - 1), zIndex 5) -> Svg downward caret (#f8fafc fill)
```

Exact bleed and layout constants:

```ts
const HORIZONTAL_MARGIN = 20;
const WIDE_HORIZONTAL_MARGIN = 12;
const MAX_CARD_WIDTH = 308;
const MAX_WIDE_CARD_WIDTH = 420;
const CARET_WIDTH = 18;
const CARET_HEIGHT = 10;
const GAP_CIRCLE = 30;
const GAP_ELLIPSE = 18;

// Offscreen-compositing bleed padding so corners, shadow, and caret are NEVER clipped.
const BLEED_X = 14;
const BLEED_TOP = 18;
const BLEED_BOTTOM = 18;

const CARD_LAYOUT_TRANSITION = LinearTransition.duration(220).easing(
  Easing.bezier(0.22, 1, 0.36, 1)
);
```

### Auto Placement, Clamping & Caret Geometry

```ts
const horizontalMargin = step.wide ? WIDE_HORIZONTAL_MARGIN : HORIZONTAL_MARGIN;
const maxCardWidth = step.wide ? MAX_WIDE_CARD_WIDTH : MAX_CARD_WIDTH;
const cardWidth = Math.min(maxCardWidth, containerWidth - horizontalMargin * 2);

// Auto above/below placement based on vertical half of the screen
const resolvedPlacement: 'above' | 'below' =
  step.placement === 'above' || step.placement === 'below'
    ? step.placement
    : targetCy < containerHeight * 0.52
      ? 'below'
      : 'above';

// Center horizontally on target while clamping cleanly inside screen margins
const idealLeft = targetCx - cardWidth / 2;
const clampedLeft = Math.max(
  horizontalMargin,
  Math.min(idealLeft, containerWidth - horizontalMargin - cardWidth)
);

// Aim the SVG caret directly at targetCx, kept safely clear of the 20px rounded corners
const caretLeft = Math.max(
  26,
  Math.min(targetCx - clampedLeft - CARET_WIDTH / 2, cardWidth - 26 - CARET_WIDTH)
);

const gap =
  step.calloutGap ??
  (step.shape === 'rect' || step.shape === 'ellipse' ? GAP_ELLIPSE : GAP_CIRCLE);

// Compensate wrapper coordinates by BLEED_X / BLEED_TOP / BLEED_BOTTOM so visual alignment is exact
const verticalPositionStyle =
  resolvedPlacement === 'below'
    ? {
        top:
          Math.min(
            containerHeight - 180,
            Math.max(24, targetCy + targetRadiusY + gap)
          ) - BLEED_TOP,
      }
    : {
        bottom:
          Math.max(24, containerHeight - (targetCy - targetRadiusY - gap)) -
          BLEED_BOTTOM,
      };
```

Key visual details:
- **Wrapper style**: `left: clampedLeft - BLEED_X`, `width: cardWidth + BLEED_X * 2`, `paddingHorizontal: BLEED_X`, `paddingTop: BLEED_TOP`, `paddingBottom: BLEED_BOTTOM`, `pointerEvents="box-none"`.
- **Two-tone caret matching**: When `resolvedPlacement === 'below'`, the upward SVG caret overlaps the top border by `1px` (`top: -(CARET_HEIGHT - 1)`) and fills with `#ffffff` to match `bodySection`. When `resolvedPlacement === 'above'`, the downward SVG caret overlaps the bottom border by `1px` (`bottom: -(CARET_HEIGHT - 1)`) and fills with `#f8fafc` to match `footerTray`.
- **Subtle entrance glide**: Animate `opacity: p` and `translateY: (1 - p) * slideDirection` (`-10` when below, `+10` when above). Avoid scaling the card itself so text and 1px borders never shimmer.
- **NativeWind v4 immunity**: Build `SpotlightCalloutCard` strictly with `StyleSheet.create` and `TouchableOpacity` (never dynamic Tailwind `className` expressions) so pressing Next/Back/Skip can never trigger NativeWind v4 / `react-native-css-interop` `LinkingContext` crashes.
- **Deferred initial mount**: Render `<SpotlightCalloutCard>` only when `hasMeasuredOverlay` is `true` inside `AnimatedSpotlightOverlay` so the bubble never renders at an unadjusted position and snaps one frame later.

---

## 2. `sameTargetGroup` In-Place Locking & Crossfade Previews

When two or more consecutive steps explain the **same** UI element (for example: Step 2 shows a "Good Example" screenshot inside `renderContent` and Step 3 shows an "Avoid This Example" screenshot for the exact same upload card), fading the bubble out and back in feels jarring.

### Overlay Lock Detection (`AnimatedSpotlightOverlay`)

```ts
const prevTarget = lastTargetRef.current;
const isSameGroup =
  !isInitialOpen &&
  Boolean(step.sameTargetGroup) &&
  lastGroupRef.current === step.sameTargetGroup;

const isSameTarget =
  isSameGroup ||
  (!isInitialOpen &&
    prevTarget !== null &&
    Math.abs(nextCx - prevTarget.cx) < 6 &&
    Math.abs(nextCy - prevTarget.cy) < 6 &&
    Math.abs(nextScaleX - prevTarget.scaleX) < 0.1 &&
    Math.abs(nextScaleY - prevTarget.scaleY) < 0.1);

if (isSameTarget) {
  // Keep cardProgress locked at 1; only smoothly ease spotlight bounds if target resized
  focusCx.value = withTiming(nextCx, { duration: 240, easing: FOCUS_EASING });
  focusCy.value = withTiming(nextCy, { duration: 240, easing: FOCUS_EASING });
  tileScaleX.value = withTiming(nextScaleX, { duration: 240, easing: FOCUS_EASING });
  tileScaleY.value = withTiming(nextScaleY, { duration: 240, easing: FOCUS_EASING });
  return;
}
```

### Preserving Preview State & Smooth Z-Stacked Crossfades

Give `renderContent` the **same React `key`** across sibling `sameTargetGroup` steps so React updates props instead of unmounting/remounting the preview component:

```tsx
{
  step: {
    id: 'upload-example-good',
    title: 'Use This Screenshot',
    description: 'Ensure the reference number is clearly visible.',
    shape: 'rect',
    placement: 'below',
    padding: 4,
    calloutGap: 28,
    wide: true,
    sameTargetGroup: 'upload-card-guide',
    renderContent: () => (
      <ComparisonGuidePreview key="upload-guide" variant="good" />
    ),
  },
  measure: () => measureTargetRef(uploadCardRef),
},
{
  step: {
    id: 'upload-example-bad',
    title: 'Avoid This Screenshot',
    description: 'Cropped or summary-only views cannot be parsed.',
    shape: 'rect',
    placement: 'below',
    padding: 4,
    calloutGap: 28,
    wide: true,
    sameTargetGroup: 'upload-card-guide',
    renderContent: () => (
      <ComparisonGuidePreview key="upload-guide" variant="bad" />
    ),
  },
  measure: () => measureTargetRef(uploadCardRef),
}
```

Inside `ComparisonGuidePreview`:
1. Keep **both** `badImage` and `goodImage` mounted inside an `imageFrame` (`position: 'relative', overflow: 'hidden'`) as absolute z-stacked `<Animated.View>` layers.
2. Drive a single `goodProgress = useSharedValue(isGood ? 1 : 0)` with `withTiming(isGood ? 1 : 0, { duration: 220 })`, mapping `opacity: goodProgress.value` on the good layer and `opacity: 1 - goodProgress.value` on the bad layer.
3. If the preview includes a segmented provider toggle (e.g., `Provider A | Provider B | Provider C`), store the selected provider in a module-scoped variable (`sharedGuideProvider`) so switching providers on Step 2 persists seamlessly into Step 3, and export `resetGuideProvider()` to invoke inside `onBeforeStart` when a fresh tour begins.
4. Keep cropped comparison screenshots around `580px` wide in WebP (quality ~`65`, `5–10 KB` each) on a matching white background with `resizeMode="contain"`.

---

## 3. Single-Boundary Mock Data Pattern

Brand-new users typically land on empty screens (`items.length === 0`), leaving nothing meaningful to spotlight.

**Anti-patterns to avoid:**
- Scattering `if (isTutorialMode)` branches deep inside child cards, badges, or list items.
- Writing mock items into real global stores (`OrderContext`, React Query cache, AsyncStorage).
- Building duplicate "tutorial-only" screen copies that drift from production UI.

**Correct pattern — swap at ONE top-level boundary per screen:**

```ts
// List/Dashboard screen (e.g. HomeScreen.tsx)
const { isTutorialMode } = useSpotlight();
const displayItems = isTutorialMode ? TUTORIAL_MOCK_ITEMS : items;
```

All downstream selectors, counts, cards, and layout refs operate naturally on `displayItems`. The moment the tour completes, is skipped, or is dismissed via hardware Back, `isTutorialMode` flips to `false` and the screen snaps cleanly back to real user state with zero teardown code.

### Non-Mutating Multi-Phase Live Form Demo Hook

For multi-step form screens where a spotlight demonstrates an interactive workflow (e.g., Step 1 attaches a sample image -> shows a scanning spinner -> marks ready; Step 4 populates form fields), isolate the simulated progression in a dedicated hook keyed on `(activePartId, activeStepId)` with `useMockData: false` on the tour (so other screens aren't affected):

```ts
// src/components/onboarding/useFormTutorialDemo.ts
export const useFormTutorialDemo = (
  activePartId: TutorialPartId | null,
  activeStepId: string | null
): FormTutorialDemoState => {
  const [state, setState] = useState<FormTutorialDemoState>(IDLE_STATE);
  const hasPlayedAttachDemoRef = useRef(false);

  useEffect(() => {
    if (activePartId !== 'create_order') {
      hasPlayedAttachDemoRef.current = false;
      setState(IDLE_STATE);
      return;
    }

    if (activeStepId === 'form-upload-intro') {
      // One-shot per session: tapping Back to Step 1 keeps the sample attached without replaying
      if (hasPlayedAttachDemoRef.current) {
        setState(ATTACHED_READY_STATE);
        return;
      }
      setState({ ...IDLE_STATE, isActive: true });

      const attachTimer = setTimeout(() => {
        setState((prev) => ({
          ...prev,
          previewSource: SAMPLE_THUMB_WEBP,
          isScanning: true,
          isReady: false,
        }));
      }, 650);

      const readyTimer = setTimeout(() => {
        hasPlayedAttachDemoRef.current = true;
        setState(ATTACHED_READY_STATE);
      }, 2000);

      return () => {
        clearTimeout(attachTimer);
        clearTimeout(readyTimer);
      };
    }

    if (activeStepId === 'form-review-details') {
      hasPlayedAttachDemoRef.current = true;
      setState({
        ...ATTACHED_READY_STATE,
        itemName: 'Wireless Power Bank 10K',
        recipient: 'Alex Rivera',
        amount: '49.90',
        referenceId: 'TRK000012345678',
        isReferenceLocked: true,
      });
      return;
    }

    setState(ATTACHED_READY_STATE);
  }, [activePartId, activeStepId]);

  return state;
};
```

At the screen's single display boundary:

```ts
const tutorialDemo = useFormTutorialDemo(activePartId, activeStepId);
const displayPreview = tutorialDemo.isActive ? tutorialDemo.previewSource : draft.preview;
const displayItemName = tutorialDemo.isActive ? tutorialDemo.itemName : draft.itemName;
```

Real form draft state (`draft`) is never modified, never written to storage, and never needs rollback.

---

## 4. Screen Integration Checklist

1. **Wrap local targets with `collapsable={false}`**: `<View ref={cardRef} collapsable={false}>`.
2. **Keep `entriesRef` fresh without re-triggering effects**: Store memoized `tourEntries` in a `useRef` (`entriesRef.current = tourEntries`) so first-time and replay effects don't restart when callbacks update.
3. **Reset scroll position in `onBeforeStart`**: Call `scrollViewRef.current?.scrollTo({ y: 0, animated: false })` right before starting so `measureInWindow` measures elements inside the visible viewport.
4. **Delay initial auto-launch slightly (`260–280ms`)**: Give screen entry transitions a moment to finish before opening the scrim, and cancel the timeout in the `useEffect` cleanup if the user navigates away first.
5. **Pair `startFirstTimeTour` with `useSpotlightReplay`**: Auto-trigger once for brand-new empty accounts (`items.length === 0 && !isLoading`), while allowing any user (even with existing items) to manually replay the tour anytime from a Help menu via `requestTourReplay(partId)`.
