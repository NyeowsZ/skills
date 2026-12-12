---
name: rn-keyboard-and-gesture-surfaces
description: >-
  Pure React Native and Expo Go-compatible keyboard avoidance, modal shifting,
  pinch-zoom gesture overlays, and unified Reanimated motion primitives for iOS
  and Android 15+ edge-to-edge apps without native keyboard libraries or nested
  Modal freezes. Covers measureInWindow offset-canceling KeyboardAwareScrollView
  with Android adjustResize auto-detection, fixed-height Reanimated translateY
  KeyboardAwareModalContainer, non-nested PanResponder pinch/pan/double-tap
  ZoomableImageViewer, and unified Reanimated ScreenTransition, StepTransition,
  and motion tokens.
compatibility: React Native 0.76+ / Expo SDK 52+ (Expo Go & EAS Dev Client) / react-native-reanimated / react-native-safe-area-context / TypeScript
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# React Native Keyboard & Gesture Surfaces (`rn-keyboard-and-gesture-surfaces`)

A production-tested architecture for pure React Native / Expo Go-compatible keyboard handling, jitter-free modal shifting, multi-touch image inspection, and unified screen/step transitions across **iOS** and **Android 15+ edge-to-edge**—without requiring custom native keyboard modules (e.g., `react-native-keyboard-controller`) or fragile nested `<Modal>` stacks.

---

## When to Use This Skill

- Building forms, auth flows, or scroll views in **Expo Go** or standalone **iOS / Android 15+ edge-to-edge** builds where `<KeyboardAvoidingView>` over-pads, under-scrolls, or jitters.
- Fixing Android `softwareKeyboardLayoutMode: "resize"` (`adjustResize`) double-padding bugs where both the OS and JS shrink/pad the viewport simultaneously.
- Implementing centered form modals with pinned headers and scrollable bodies that must glide smoothly above the keyboard without resizing or collapsing to height `0` in Yoga.
- Presenting a full-screen pinch-to-zoom, pan, and focal-point double-tap image viewer **from inside an already open `<Modal>`** without triggering iOS nested-`<Modal>` touch freezes or Android back-stack glitches.
- Standardizing Reanimated screen, sheet, and multi-step wizard transitions with shared duration/easing/spring tokens and zero initial-mount flicker.

---

## Core Invariants & Non-Negotiable Gotchas

1. **Platform-Specific Keyboard Events (`Will` on iOS, `Did` on Android)**: Listen to `keyboardWillShow` / `keyboardWillHide` on iOS for frame-synced transitions, and `keyboardDidShow` / `keyboardDidHide` on Android where `Will` events are not reliably dispatched.
2. **Dual `measureInWindow` Coordinate Cancellation**: Never compare a focused input's `measureInWindow` `y` against a raw `useWindowDimensions().height` or hardcoded status-bar offset. Measure **both** `containerRef` and `targetNode` via `measureInWindow` and subtract (`targetY - containerY`) so Android status-bar and edge-to-edge top insets cancel out completely.
3. **Android `adjustResize` Auto-Detection (`osShrunkBy`)**: Record the container's resting height (`closedContainerHeightRef`) while the keyboard is closed, then compute `osShrunkBy = Math.max(0, closedContainerHeight - layoutHeight)` and subtract both `insets.bottom` and `osShrunkBy` from `keyboardHeight`. Never add blind `keyboardHeight` padding on Android or forms will grow a massive blank void.
4. **Clear Focus Tracking Only on `open -> closed` Transitions**: Reset `lastFocusedRef` strictly when `prevKeyboardVisibleRef.current && !isKeyboardVisible`. Never clear it inside `onLayout`, or Android's incremental resize frames will wipe the target before the post-resize scroll runs.
5. **Yoga Modal Height Collapse Guard (`fillAvailableSpace={false}` + `avoidKeyboardPadding={false}`)**: Inside an auto-sized / `maxHeight` modal card, a child `<View style={{ flex: 1 }}>` collapses to `0px` in Yoga. Always pass `fillAvailableSpace={false}` (`flexShrink: 1`) and `avoidKeyboardPadding={false}` to a `KeyboardAwareScrollView` nested inside a shifted modal.
6. **Fixed `maxHeight` + GPU `translateY` for Zero-Jitter Modals**: Never animate a modal's `height`, `maxHeight`, or `marginBottom` when the keyboard toggles. Keep `stableMaxHeight` constant, measure the modal backdrop's actual `backdropBottomY`, compute `overlap` (which naturally evaluates to `0` when Android natively resizes the `<Modal>` window), and animate only Reanimated `transform: [{ translateY }]` clamped against `topMargin`.
7. **Backdrop Keyboard Dismiss Must Be a Sibling, Never a Wrapper**: Place `<Pressable style={StyleSheet.absoluteFill} onPress={Keyboard.dismiss} accessible={false} />` **behind** the modal card inside the backdrop container. Wrapping the card in a `Pressable` or `TouchableWithoutFeedback` hijacks inner `ScrollView` pan gestures.
8. **Never Nest `<Modal>` Inside `<Modal>`**: Opening a second `<Modal>` on top of an active `<Modal>` freezes touch responders on iOS and breaks dismissal ordering on Android. Render `ZoomableImageViewer` as a non-nested `<View style={[StyleSheet.absoluteFill, { zIndex: 100 }]}>` sibling inside the parent modal or root container.
9. **Pure `PanResponder` 2-to-1 Finger Handoff & Transform Order**: In `ZoomableImageViewer`, always order transforms as `[{ translateX: pan.x }, { translateY: pan.y }, { scale }]` so finger deltas match screen space, re-anchor `singleTouchStart` / `singleTouchPanStart` when lifting one finger out of a pinch, and set a `justDoubleTapped` guard so release/move handlers do not override the spring animation.
10. **Pre-Built Reanimated Modifiers & First-Mount Guard**: Define `ScreenTransition` entering/exiting modifiers at module scope (never inline on every render), pair `zIndex` with Android `elevation`, and track `prevKeyRef` + `hasTransitionedRef` in `StepTransition` so the initial step mounts without a spurious slide-in animation.

---

## Progressive Disclosure Reference Architecture

Deep drop-in implementations, coordinate geometry, state machines, and device verification matrices live in modular references:

- [01-keyboard-metrics-and-scrollview.md](./references/01-keyboard-metrics-and-scrollview.md): Expo Android `softwareKeyboardLayoutMode: "resize"` config, `useKeyboardMetrics` hook, `KeyboardAwareScrollView` with dual-`measureInWindow` offset cancellation, `osShrunkBy` auto-detection, `useKeyboardAwareScroll` context, and `FormInput` focus wiring.
- [02-reanimated-keyboard-modals.md](./references/02-reanimated-keyboard-modals.md): `KeyboardAwareModalContainer` with fixed `stableMaxHeight`, Reanimated `translateY` overlap math, Android `statusBarTranslucent` inset handling, non-blocking backdrop `Pressable`, and multi-step modal composition.
- [03-zoomable-viewer-and-motion-tokens.md](./references/03-zoomable-viewer-and-motion-tokens.md): Non-nested `PanResponder` `ZoomableImageViewer` (2-finger midpoint pinch, bounded 1-finger pan, focal-point double-tap `1x <-> 2.5x`, spring snap-back) plus `motion.ts`, `ScreenTransition`, `StepTransition`, and `AnimatedPressable`.

---

## Procedural Workflow (5 Phases)

```mermaid
flowchart TD
    P1["Phase 1: Expo Config & useKeyboardMetrics Hook"] --> P2["Phase 2: KeyboardAwareScrollView & Input Focus Wiring"]
    P2 --> P3["Phase 3: KeyboardAwareModalContainer (Fixed Height + translateY)"]
    P3 --> P4["Phase 4: Non-Nested ZoomableImageViewer Overlay"]
    P4 --> P5["Phase 5: Unified Motion Tokens & Device Matrix Verification"]
```

### Phase 1: Expo Config & Keyboard Metrics Hook
1. Ensure `react-native-reanimated` and `react-native-safe-area-context` are installed and wrapped at the app root with `<SafeAreaProvider>`.
2. Set `"softwareKeyboardLayoutMode": "resize"` under `expo.android` in `app.json` (works in both Expo Go and EAS builds).
3. Add `hooks/useKeyboardMetrics.ts` exposing `{ isKeyboardVisible, keyboardHeight, keyboardTopY, animationDuration, computeOverlap }` using platform-correct show/hide listeners.
4. See [01-keyboard-metrics-and-scrollview.md](./references/01-keyboard-metrics-and-scrollview.md).

### Phase 2: Offset-Canceling `KeyboardAwareScrollView` & Input Wiring
1. Add `components/common/KeyboardAwareScrollView.tsx` implementing `KeyboardAwareScrollContext`, `osShrunkBy` resize detection, `remainingKeyboardCover`, and dual-`measureInWindow` target scrolling.
2. Wrap form screens in `<KeyboardAwareScrollView lockScrollWhenKeyboardClosed>` so short screens stay locked at rest and unlock automatically when the keyboard opens or content overflows.
3. In shared input components, wrap the full field (label + `TextInput` + error message) in `<View ref={containerRef}>` and call `keyboardAwareScroll?.scrollToTarget(containerRef.current)` inside `TextInput.onFocus`.

### Phase 3: Jitter-Free `KeyboardAwareModalContainer`
1. Add `components/common/KeyboardAwareModalContainer.tsx` using `<Modal transparent animationType="fade" statusBarTranslucent>`.
2. Measure `backdropBottomY` on `onLayout` and `requestAnimationFrame` on `[visible, isKeyboardVisible]`, compute upward shift clamped to `topMargin`, and animate only Reanimated `translateY`.
3. Render the header in a `flexShrink: 0` wrapper and the scrollable body inside `<KeyboardAwareScrollView fillAvailableSpace={false} avoidKeyboardPadding={false} lockScrollWhenKeyboardClosed>`.
4. See [02-reanimated-keyboard-modals.md](./references/02-reanimated-keyboard-modals.md).

### Phase 4: Non-Nested `ZoomableImageViewer`
1. Add `components/modals/ZoomableImageViewer.tsx` using pure React Native `Animated` + `PanResponder` rendered inside `<View style={[StyleSheet.absoluteFill, { zIndex: 100 }]}>`.
2. Mount `<ZoomableImageViewer />` as a **sibling** inside the parent `<Modal>`'s root container (never wrapped in another `<Modal>`).
3. Verify 2-finger pinch around midpoint, 2-to-1 finger handoff without jumping, bounded 1-finger pan, focal-point double-tap (`1x <-> 2.5x`), spring snap-back, and backdrop reset-before-close behavior.
4. See [03-zoomable-viewer-and-motion-tokens.md](./references/03-zoomable-viewer-and-motion-tokens.md).

### Phase 5: Unified Motion Tokens & Cross-Device Verification
1. Add `components/common/motion.ts`, `ScreenTransition.tsx`, `StepTransition.tsx`, and `AnimatedPressable.tsx`.
2. Replace ad-hoc durations/easings with `MOTION_DURATION`, `MOTION_EASING`, and `MOTION_SPRING`.
3. Run the physical-device verification checklists in each reference across iOS (notch/Dynamic Island) and Android 15+ edge-to-edge (gesture nav + 3-button nav, Expo Go + standalone APK).
