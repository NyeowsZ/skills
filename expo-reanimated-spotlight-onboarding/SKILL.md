---
name: expo-reanimated-spotlight-onboarding
description: >-
  60fps GPU-composited spotlight onboarding and interactive screenshot walkthrough
  architecture for Expo and React Native using react-native-reanimated and
  react-native-svg. Covers zero-redraw static 200x200 radial and 4-side Porter-Duff
  rounded-rect feathered SVG tiles with 4 solid curtains in a single offscreen
  hardware layer, root-window measureInWindow alignment without Modal status-bar
  drift, unclipped shadowShell/cardClip callout bubbles with sameTargetGroup
  in-place locking, single-boundary mock data swapping for empty states, and an
  animated pan/zoom InteractiveGuidePlayer with UI-thread pointer projection.
compatibility: Expo SDK 52+ / React Native / react-native-reanimated v3+ / react-native-svg / TypeScript
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Expo Reanimated Spotlight Onboarding (`expo-reanimated-spotlight-onboarding`)

A production-tested architecture for building buttery-smooth, **60fps GPU-composited** product tours, contextual spotlight overlays, and animated pan/zoom screenshot walkthroughs in **Expo / React Native** apps—without per-frame SVG redraws, Android Modal offset bugs, clipped card shadows, or multi-megabyte tutorial videos.

---

## When to Use This Skill

- Building first-time, per-screen guided onboarding tours (`SpotlightProvider` + `AnimatedSpotlightOverlay` + `SpotlightCalloutCard`) in an Expo / React Native app.
- Fixing janky spotlight masks that animate SVG `<Mask>` / `<Circle>` / `<Rect>` props on the JS thread or drop frames on mid-range Android devices.
- Eliminating Android status-bar vertical offsets, translucent `<Modal>` gaps, or clipped callout shadows/rounded corners.
- Highlighting UI elements on empty-state screens (e.g., new accounts with zero items) using deterministic mock data without mutating real contexts or storage.
- Transitioning smoothly between multiple consecutive steps anchored to the same target element (e.g., Good vs. Bad example comparisons) without flickering or unmounting the callout bubble.
- Building lightweight, interactive pan/zoom/tap screenshot walkthrough players (`InteractiveGuidePlayer` + `GuidePointerOverlay`) inside Help modals or error recovery dialogs using compressed WebP stills instead of video files.

---

## Core Invariants & Non-Negotiable Gotchas

1. **Zero Per-Frame SVG Redraws (Static 200x200 Tiles + Transforms Only)**: Never animate SVG `<Mask>`, `cx`, `cy`, `r`, or `d` attributes per frame. Rasterize a single static `200x200` SVG tile once (`StaticFeatheredTile` with `<RadialGradient>` for circles/ellipses; `StaticFeatheredRectTile` with 4 continuous `<LinearGradient>` edges whose Porter-Duff alpha composition `1 - (1 - a)(1 - b)` creates smooth rounded corners). Drive all entrance contraction, gliding, breathing, and exit motion purely via Reanimated `translateX`, `translateY`, `scaleX`, `scaleY`, and `opacity`.
2. **Single Offscreen Hardware Layer for Scrim + 4 Curtains**: Wrap the 4 solid `#0f172a` curtains and the center feathered tile inside **one** `<Animated.View needsOffscreenAlphaCompositing renderToHardwareTextureAndroid>` container and apply `SCRIM_TARGET_OPACITY` (`0.82`) to the wrapper—never to individual children. Overlapping opaque curtains against the tile's `88%..100%` solid outer margin (`CURTAIN_ANCHOR_HALF = 93`) eliminates both bright sub-pixel hairline gaps and double-darkened overlap seams.
3. **Root-Window Alignment (Never Use `<Modal>` for Spotlights)**: Mount `SpotlightProvider` in `app/_layout.tsx` as a sibling of `SafeAreaView` inside the root window. Both measured target refs and `AnimatedSpotlightOverlay` call `measureInWindow` in the same native Activity/Window coordinate space (`localCx = target.x - overlay.x + target.width / 2`), completely eliminating Android status-bar drift and bottom navigation-bar gaps.
4. **`collapsable={false}` + Double-Frame (`waitTwoFrames`) Measurement Barrier**: Wrap every measured target in `<View ref={ref} collapsable={false}>` so Android does not flatten the native view away. When starting a tour that swaps in mock data, wait two `requestAnimationFrame` ticks before calling `measureInWindow` so layout settles first.
5. **Unclipped Callout Cards (`shadowShell` + `cardClip` + Bleed Wrapper)**: On Android, combining `elevation` and `overflow: 'hidden'` on the same `View` clips shadows or corners. Separate an outer `shadowShell` (elevation/shadow, `borderRadius: 20`) from an inner `cardClip` (`overflow: 'hidden'`, `borderRadius: 20`, 1px border), wrapped inside an offscreen-composited container padded by `BLEED_X/TOP/BOTTOM` so shadows and the protruding SVG caret are never clipped.
6. **In-Place Group Locking (`sameTargetGroup`) + Stable Preview Keys**: Consecutive steps targeting the same element share a `sameTargetGroup` ID so `AnimatedSpotlightOverlay` keeps `cardProgress` locked at `1` (no bubble fade-out/re-entry) while easing any subtle card resize over `240ms`. Give stateful `renderContent` previews a constant React `key` across sibling group steps so z-stacked layers crossfade cleanly.
7. **Single-Boundary Mock Data Swapping**: Never scatter `if (isTutorialMode)` checks across child components or mutate real app contexts/storage. Swap mock fixtures at **one top-level boundary** per screen (`const displayItems = isTutorialMode ? MOCK_ITEMS : items`). When the tour ends, is skipped, or dismissed via hardware Back, UI snaps back to real state with zero cleanup.
8. **NativeWind v4 Isolation Inside Overlays**: Use `StyleSheet.create` and `TouchableOpacity` (avoiding dynamic NativeWind class toggles) inside spotlight overlays and callout cards to avoid NativeWind v4 / `react-native-css-interop` `LinkingContext` render-time exceptions.
9. **Unscaled Pointer Projection in `InteractiveGuidePlayer`**: Render the hand pointer and tap ripple in a sibling overlay **outside** the scaled camera stage and project normalized `[0..1]` image coordinates through the live Reanimated camera SharedValues (`cameraTx`, `cameraTy`, `cameraScale`) on the UI thread. The SVG hand remains crisp and constant physical size at every zoom level.

---

## Progressive Disclosure Reference Architecture

Deep implementation templates, exact geometry formulas, lifecycle state machines, and troubleshooting matrices are organized into three modular references:

- [01-gpu-spotlight-scrim-and-alignment.md](./references/01-gpu-spotlight-scrim-and-alignment.md): Shared types, `measureTargetRef`, root-window `_layout.tsx` mounting, `SpotlightContext` (target registry, `waitTwoFrames`, session race guards, first-time gating + cross-screen replay), and complete `AnimatedSpotlightOverlay` (200x200 radial & 4-side Porter-Duff rect tiles, 4 curtains, UI-thread transforms, Android `BackHandler`).
- [02-callout-bubble-group-locking-and-mock-data.md](./references/02-callout-bubble-group-locking-and-mock-data.md): `SpotlightCalloutCard` (`shadowShell`/`cardClip` bleed wrapper, auto above/below placement, flush SVG carets, `LinearTransition`), `sameTargetGroup` in-place locking, z-stacked crossfade previews, single-boundary mock data swapping, and non-mutating live form demo hooks.
- [03-interactive-guide-player-and-pointer-choreography.md](./references/03-interactive-guide-player-and-pointer-choreography.md): `InteractiveGuidePlayer` and `GuidePointerOverlay` (`fitContainRect`, edge-clamped `computeCameraTransform`, deduplicated mounted image stack, UI-thread unscaled pointer projection, tap ripple, highlight pulse, screenshot shutter flash/recoil, and step authoring).

---

## Procedural Workflow (5 Phases)

```mermaid
flowchart TD
    P1["Phase 1: Core Contracts & Root Provider Mount"] --> P2["Phase 2: GPU Spotlight Overlay & Scrim Tiles"]
    P2 --> P3["Phase 3: Unclipped Callout Bubble & Group Locking"]
    P3 --> P4["Phase 4: Screen Wiring, Mock Boundary & Replay"]
    P4 --> P5["Phase 5: Interactive Screenshot Guide Player"]
```

### Phase 1: Core Contracts & Root Provider Mount
1. Install `react-native-reanimated` and `react-native-svg` (plus `lucide-react-native` if rendering toast icons in the guide player).
2. Create `types.ts` (`TutorialPartId`, `SpotlightShape`, `SpotlightPlacement`, `SpotlightTargetRect`, `SpotlightStep`, `SpotlightTourEntry`) and `measureTargetRef.ts`.
3. Implement `SpotlightContext.tsx` with `startTour`, `startFirstTimeTour`, `registerTarget` / `measureRegisteredTarget`, `waitTwoFrames`, session ID race guards, and auto-expiring cross-screen `requestTourReplay`.
4. Mount `<SpotlightProvider>` in `app/_layout.tsx` wrapping `<SafeAreaView>` (never inside a `<Modal>`). See [01-gpu-spotlight-scrim-and-alignment.md](./references/01-gpu-spotlight-scrim-and-alignment.md).

### Phase 2: GPU Spotlight Overlay & Scrim Tiles
1. Implement `StaticFeatheredTile` (200x200 `<RadialGradient>`) and `StaticFeatheredRectTile` (200x200 4-side `<LinearGradient>` Porter-Duff rounded rect) wrapped in `React.memo`.
2. Combine 4 solid curtains + 1 tile inside a single `<Animated.View needsOffscreenAlphaCompositing renderToHardwareTextureAndroid>` layer anchored at `CURTAIN_ANCHOR_HALF = 93`.
3. Implement `handleOverlayLayout` (`measureInWindow`), `metricsRef` snapshot protection, initial contraction vs. step glide vs. `isSameTarget` lock, Android `BackHandler`, and pass-through `targetHitZone`. See [01-gpu-spotlight-scrim-and-alignment.md](./references/01-gpu-spotlight-scrim-and-alignment.md).

### Phase 3: Unclipped Callout Bubble & Group Locking
1. Implement `SpotlightCalloutCard` with separated `shadowShell` / `cardClip`, `BLEED_X/TOP/BOTTOM` padding, auto above/below placement (`targetCy < containerHeight * 0.52`), horizontal clamping, and matching top/bottom SVG carets.
2. Defer mounting `SpotlightCalloutCard` until `hasMeasuredOverlay` is true so the card never jumps after initial layout.
3. For multi-step comparisons on the same target, assign a shared `sameTargetGroup` string and mount a stable-keyed z-stacked crossfade preview via `renderContent`. See [02-callout-bubble-group-locking-and-mock-data.md](./references/02-callout-bubble-group-locking-and-mock-data.md).

### Phase 4: Screen Wiring, Single-Boundary Mock Data & Replay
1. Wrap each local screen target in `<View ref={targetRef} collapsable={false}>`, and register shared layout controls (e.g. bottom tab FABs) via `registerTarget` in a `useEffect`.
2. Swap deterministic mock fixtures at **one top-level boundary** per screen (or via a non-mutating demo hook for multi-phase form walkthroughs).
3. Gate `startFirstTimeTour` on empty-state + `!isLoading` + active screen, reset `ScrollView` to `y: 0` in `onBeforeStart`, and wire `useSpotlightReplay` for Help-menu manual replays. See [02-callout-bubble-group-locking-and-mock-data.md](./references/02-callout-bubble-group-locking-and-mock-data.md).

### Phase 5: Interactive Screenshot Guide Player (Optional Modal/Sheet Guides)
1. Export target app screenshots as lightweight WebP stills (~480–580px wide, quality ~65) and declare normalized `[0..1]` `InteractiveGuideStep[]` sequences with explicit `imageAspect`.
2. Mount `InteractiveGuidePlayer` (deduplicated image stack + `fitContainRect` + edge-clamped `computeCameraTransform`) paired with unscaled `GuidePointerOverlay` projection, tap ripples, highlight boxes, and shutter flash feedback. See [03-interactive-guide-player-and-pointer-choreography.md](./references/03-interactive-guide-player-and-pointer-choreography.md).

---

## Pre-Ship Verification Checklist

- [ ] **Android alignment**: Spotlight cutout centers directly over both top-of-screen cards and bottom navigation FABs with zero status-bar shift or bottom white gap.
- [ ] **60fps motion**: Spotlight contraction, step-to-step gliding, and dismissal remain smooth with zero visible gradient banding or dark overlap seams around the 200x200 tile.
- [ ] **Unclipped card chrome**: Callout card rounded corners, drop shadow/elevation, and top/bottom SVG carets render cleanly without edge clipping on Android and iOS.
- [ ] **In-place group lock**: Stepping between `sameTargetGroup` steps keeps the callout card steady in place while crossfading preview layers smoothly.
- [ ] **Non-mutating mock boundary**: Dismissing via Skip, Got It, scrim tap, target tap, or Android hardware Back immediately restores real user state with zero lingering mock items or dirty drafts.
- [ ] **First-time & replay discipline**: Killing the app mid-tour does not trap the user in a repeat loop on next launch; manual replay from a Help menu works even when navigating across tabs and expires cleanly if the user navigates elsewhere.
- [ ] **Guide player framing**: Zoomed `InteractiveGuidePlayer` steps never expose empty edges past the image bounds, reused screenshots never flicker on step transitions, and the hand pointer stays crisp and unstretched.
