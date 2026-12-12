# 03 — Non-Nested PanResponder Pinch-Zoom Viewer & Unified Motion Tokens

This reference covers two pure React Native / Expo Go-compatible interaction layers:
1. **`ZoomableImageViewer`**: A non-nested full-screen overlay viewer supporting 2-finger midpoint pinch, bounded 1-finger pan, focal-point double-tap (`1x <-> 2.5x`), and spring snap-back—without nested `<Modal>` freezes or native gesture-handler setup.
2. **Unified Motion Primitives**: Shared Reanimated duration/easing/spring tokens (`motion.ts`), `ScreenTransition`, `StepTransition`, and `AnimatedPressable`.

---

## 1. Why Nested `<Modal>` Freezes & How the Non-Nested Overlay Solves It

Opening a `<Modal>` for an image viewer **from inside an already open `<Modal>`** (for example, tapping a verification photo inside a Details Modal) triggers severe cross-platform bugs:
- **iOS**: Presenting a second `UIViewController` modal over an active RN `<Modal>` frequently drops presentation silently or freezes all touch responders until the app is force-killed.
- **Android**: Hardware back-button handling and focus restoration between stacked native Dialog windows race and leave ghost backdrops.

**The Fix**: Render `ZoomableImageViewer` as a plain full-screen `<View style={[StyleSheet.absoluteFill, { zIndex: 100 }]}>` **sibling inside the parent `<Modal>`'s root container** (returning `null` when `!visible`). No second native window is ever created.

```tsx
<Modal visible={detailsVisible} transparent animationType="fade" onRequestClose={onClose}>
  <View style={{ flex: 1 }}>
    {/* Existing modal card / sheet */}
    <View style={styles.detailsCard}>{/* ... */}</View>

    {/* Non-nested sibling overlay — never another <Modal> */}
    <ZoomableImageViewer
      visible={isImageViewerOpen}
      imageUri={photoUrl}
      loading={isLoadingPhoto}
      fallbackLabel={itemCode}
      onClose={() => setIsImageViewerOpen(false)}
    />
  </View>
</Modal>
```

---

## 2. `ZoomableImageViewer` Gesture State Machine & Math

```mermaid
stateDiagram-v2
    [*] --> Idle1x: visible = true (resetZoom)
    Idle1x --> Pinching: touches >= 2
    Idle1x --> Zoomed25x: double-tap (<350ms, <60px)
    Pinching --> Panning: lift 1 finger (re-anchor singleTouchStart)
    Pinching --> SnapBack: release all fingers
    Panning --> Pinching: 2nd finger lands
    Panning --> SnapBack: release finger
    Zoomed25x --> Idle1x: double-tap or backdrop tap
    Zoomed25x --> Panning: 1-finger drag (>1.05x)
    SnapBack --> Idle1x: scale <= 1.05 (spring to 1x, 0,0)
    SnapBack --> ZoomedClamped: scale > 1.05 (spring to [1,4] & bounded pan)
    ZoomedClamped --> Panning: 1-finger drag
    ZoomedClamped --> Pinching: touches >= 2
    ZoomedClamped --> Idle1x: double-tap or backdrop tap
```

### Critical Geometry Invariants
1. **Transform Order (`translate` BEFORE `scale`)**:
   `transform: [{ translateX: pan.x }, { translateY: pan.y }, { scale }]`
   Translating before scaling ensures 1px of finger movement equals 1px of screen translation regardless of current zoom level.
2. **Rubber-Band Pinch vs. Clamped Release**:
   - During live pinch: `Math.max(0.75, Math.min(pinchStartScale * (currentDist / pinchStartDist), 4.2))` gives tactile elasticity at bounds.
   - Midpoint pan during pinch: `pan = pinchStartPan + (currentMid - pinchStartMidpoint)`.
   - On release: clamp scale to `[1, 4]` (or snap to `1` if `<= 1.05`) and clamp pan to:
     - `maxPanX = Math.max(0, ((clampedScale - 1) * imageWidth) / 2)`
     - `maxPanY = Math.max(0, ((clampedScale - 1) * imageHeight) / 2)`
3. **2-Finger to 1-Finger Handoff**:
   When `touches.length === 1` and `isPinching.current === true`, immediately clear pinch state, re-anchor `singleTouchStart` to `touches[0]`, copy `singleTouchPanStart = { ...currentPan.current }`, and `return`. Without this early return, lifting one finger causes the image to teleport by the distance between the midpoint and the remaining finger.
4. **Focal-Point Double-Tap (`1x <-> 2.5x`)**:
   - Triggered when `now - lastTap < 350` ms AND `Math.hypot(dx, dy) < 60` px.
   - Set `justDoubleTapped.current = true` to suppress subsequent `onPanResponderMove` and `onPanResponderRelease` events from interrupting the spring.
   - Target focal translation:
     - `targetX = -(focalPoint.pageX - windowWidth / 2) * clampedScale`
     - `targetY = -(focalPoint.pageY - windowHeight / 2) * clampedScale`
     - Clamped to `[-maxPanX, maxPanX]` / `[-maxPanY, maxPanY]`.
5. **Spring Physics**:
   `Animated.spring(..., { friction: 7, tension: 40, useNativeDriver: true })` runs both `scale` and `pan` on the native UI thread via `Animated.parallel`.

---

## 3. Production Pattern: `components/modals/ZoomableImageViewer.tsx`

```tsx
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Image,
  PanResponder,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

export interface ZoomableImageViewerProps {
  visible: boolean;
  imageUri?: string | null;
  loading?: boolean;
  fallbackLabel?: string;
  onClose: () => void;
}

const calcDistance = (
  t1: { pageX: number; pageY: number },
  t2: { pageX: number; pageY: number },
) => {
  const dx = t1.pageX - t2.pageX;
  const dy = t1.pageY - t2.pageY;
  return Math.sqrt(dx * dx + dy * dy);
};

const calcMidpoint = (
  t1: { pageX: number; pageY: number },
  t2: { pageX: number; pageY: number },
) => ({
  x: (t1.pageX + t2.pageX) / 2,
  y: (t1.pageY + t2.pageY) / 2,
});

/**
 * Full-screen non-nested overlay image viewer.
 * Avoids nested <Modal> touch freezes by rendering as a StyleSheet.absoluteFill sibling.
 */
export const ZoomableImageViewer: React.FC<ZoomableImageViewerProps> = ({
  visible,
  imageUri,
  loading = false,
  fallbackLabel = '',
  onClose,
}) => {
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const imageWidth = Math.min(windowWidth - 24, 460);
  const imageHeight = Math.min(windowHeight * 0.75, 600);

  const [displayScale, setDisplayScale] = useState<number>(1);
  const scale = useRef(new Animated.Value(1)).current;
  const pan = useRef(new Animated.ValueXY({ x: 0, y: 0 })).current;
  const currentScale = useRef<number>(1);
  const currentPan = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const isPinching = useRef<boolean>(false);
  const pinchStartDist = useRef<number | null>(null);
  const pinchStartScale = useRef<number>(1);
  const pinchStartMidpoint = useRef<{ x: number; y: number } | null>(null);
  const pinchStartPan = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const singleTouchStart = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const singleTouchPanStart = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const lastTap = useRef<number>(0);
  const lastTapPos = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const justDoubleTapped = useRef<boolean>(false);

  useEffect(() => {
    const scaleListener = scale.addListener(({ value }) => {
      currentScale.current = value;
    });
    const panListener = pan.addListener((value) => {
      currentPan.current = value;
    });
    return () => {
      scale.removeListener(scaleListener);
      pan.removeListener(panListener);
    };
  }, [scale, pan]);

  const resetZoom = () => {
    scale.setValue(1);
    pan.setValue({ x: 0, y: 0 });
    currentScale.current = 1;
    currentPan.current = { x: 0, y: 0 };
    isPinching.current = false;
    pinchStartDist.current = null;
    pinchStartMidpoint.current = null;
    justDoubleTapped.current = false;
    setDisplayScale(1);
  };

  useEffect(() => {
    if (visible) {
      resetZoom();
    }
  }, [visible]);

  const animateTo = (
    targetScale: number,
    focalPoint?: { pageX: number; pageY: number },
  ) => {
    const clampedScale = Math.max(1, Math.min(targetScale, 4));
    setDisplayScale(Number(clampedScale.toFixed(1)));

    if (clampedScale <= 1) {
      Animated.parallel([
        Animated.spring(scale, { toValue: 1, friction: 7, tension: 40, useNativeDriver: true }),
        Animated.spring(pan, { toValue: { x: 0, y: 0 }, friction: 7, tension: 40, useNativeDriver: true }),
      ]).start(() => {
        currentScale.current = 1;
        currentPan.current = { x: 0, y: 0 };
      });
      return;
    }

    let targetX = currentPan.current.x;
    let targetY = currentPan.current.y;
    if (focalPoint) {
      targetX = -(focalPoint.pageX - windowWidth / 2) * clampedScale;
      targetY = -(focalPoint.pageY - windowHeight / 2) * clampedScale;
    }

    const maxPanX = Math.max(0, ((clampedScale - 1) * imageWidth) / 2);
    const maxPanY = Math.max(0, ((clampedScale - 1) * imageHeight) / 2);
    const clampedX = Math.max(-maxPanX, Math.min(maxPanX, targetX));
    const clampedY = Math.max(-maxPanY, Math.min(maxPanY, targetY));

    Animated.parallel([
      Animated.spring(scale, { toValue: clampedScale, friction: 7, tension: 40, useNativeDriver: true }),
      Animated.spring(pan, { toValue: { x: clampedX, y: clampedY }, friction: 7, tension: 40, useNativeDriver: true }),
    ]).start(() => {
      currentScale.current = clampedScale;
      currentPan.current = { x: clampedX, y: clampedY };
    });
  };

  const handleClose = () => {
    resetZoom();
    onClose();
  };

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (evt, gestureState) =>
          evt.nativeEvent.touches.length >= 2 ||
          currentScale.current > 1.05 ||
          Math.abs(gestureState.dx) > 2 ||
          Math.abs(gestureState.dy) > 2,
        onMoveShouldSetPanResponderCapture: (evt) =>
          evt.nativeEvent.touches.length >= 2 || currentScale.current > 1.05,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (evt) => {
          const touches = evt.nativeEvent?.touches || [];
          if (touches.length >= 2) {
            isPinching.current = true;
            pinchStartDist.current = calcDistance(touches[0], touches[1]);
            pinchStartScale.current = currentScale.current;
            pinchStartMidpoint.current = calcMidpoint(touches[0], touches[1]);
            pinchStartPan.current = { ...currentPan.current };
          } else if (touches.length === 1) {
            isPinching.current = false;
            pinchStartDist.current = null;
            singleTouchStart.current = { x: touches[0].pageX, y: touches[0].pageY };
            singleTouchPanStart.current = { ...currentPan.current };

            const touch = touches[0];
            const now = Date.now();
            const timeDiff = now - lastTap.current;
            const distDiff = Math.hypot(
              touch.pageX - lastTapPos.current.x,
              touch.pageY - lastTapPos.current.y,
            );

            if (timeDiff < 350 && distDiff < 60) {
              justDoubleTapped.current = true;
              lastTap.current = 0;
              if (currentScale.current > 1.1) {
                animateTo(1);
              } else {
                animateTo(2.5, { pageX: touch.pageX, pageY: touch.pageY });
              }
              return;
            }

            lastTap.current = now;
            lastTapPos.current = { x: touch.pageX, y: touch.pageY };
          }
        },
        onPanResponderMove: (evt) => {
          if (justDoubleTapped.current) return;
          const touches = evt.nativeEvent?.touches || [];

          if (touches.length >= 2) {
            const currentDist = calcDistance(touches[0], touches[1]);
            const currentMid = calcMidpoint(touches[0], touches[1]);

            if (!isPinching.current || pinchStartDist.current === null || pinchStartDist.current === 0) {
              isPinching.current = true;
              pinchStartDist.current = currentDist;
              pinchStartScale.current = currentScale.current;
              pinchStartMidpoint.current = currentMid;
              pinchStartPan.current = { ...currentPan.current };
              return;
            }

            const scaleRatio = currentDist / pinchStartDist.current;
            scale.setValue(Math.max(0.75, Math.min(pinchStartScale.current * scaleRatio, 4.2)));

            if (pinchStartMidpoint.current) {
              pan.setValue({
                x: pinchStartPan.current.x + (currentMid.x - pinchStartMidpoint.current.x),
                y: pinchStartPan.current.y + (currentMid.y - pinchStartMidpoint.current.y),
              });
            }
          } else if (touches.length === 1) {
            if (isPinching.current) {
              // Seamless 2-finger -> 1-finger handoff without jumping
              isPinching.current = false;
              pinchStartDist.current = null;
              pinchStartMidpoint.current = null;
              singleTouchStart.current = { x: touches[0].pageX, y: touches[0].pageY };
              singleTouchPanStart.current = { ...currentPan.current };
              return;
            }
            if (currentScale.current > 1.05) {
              pan.setValue({
                x: singleTouchPanStart.current.x + (touches[0].pageX - singleTouchStart.current.x),
                y: singleTouchPanStart.current.y + (touches[0].pageY - singleTouchStart.current.y),
              });
            }
          }
        },
        onPanResponderRelease: () => {
          if (justDoubleTapped.current) {
            justDoubleTapped.current = false;
            return;
          }
          isPinching.current = false;
          pinchStartDist.current = null;
          pinchStartMidpoint.current = null;

          if (currentScale.current <= 1.05) {
            animateTo(1);
          } else {
            const clampedScale = Math.min(Math.max(1, currentScale.current), 4);
            setDisplayScale(Number(clampedScale.toFixed(1)));
            const maxPanX = Math.max(0, ((clampedScale - 1) * imageWidth) / 2);
            const maxPanY = Math.max(0, ((clampedScale - 1) * imageHeight) / 2);
            const clampedX = Math.max(-maxPanX, Math.min(maxPanX, currentPan.current.x));
            const clampedY = Math.max(-maxPanY, Math.min(maxPanY, currentPan.current.y));

            Animated.parallel([
              Animated.spring(scale, { toValue: clampedScale, friction: 7, tension: 40, useNativeDriver: true }),
              Animated.spring(pan, { toValue: { x: clampedX, y: clampedY }, friction: 7, tension: 40, useNativeDriver: true }),
            ]).start();
          }
        },
        onPanResponderTerminate: () => {
          justDoubleTapped.current = false;
          isPinching.current = false;
          pinchStartDist.current = null;
          pinchStartMidpoint.current = null;
          if (currentScale.current <= 1.05) {
            animateTo(1);
          }
        },
      }),
    [imageWidth, imageHeight, windowWidth, windowHeight],
  );

  if (!visible) return null;

  const hasValidUri = Boolean(
    imageUri &&
      (imageUri.startsWith('http://') ||
        imageUri.startsWith('https://') ||
        imageUri.startsWith('data:') ||
        imageUri.startsWith('file://')),
  );

  return (
    <View style={[StyleSheet.absoluteFill, styles.overlay]}>
      {/* Backdrop: resets zoom if zoomed in, otherwise closes viewer */}
      <TouchableOpacity
        activeOpacity={1}
        onPress={() => {
          if (currentScale.current <= 1.05) {
            handleClose();
          } else {
            animateTo(1);
          }
        }}
        style={StyleSheet.absoluteFill}
      />

      <SafeAreaView edges={['top']} pointerEvents="box-none" style={styles.closeSafeArea}>
        <TouchableOpacity
          activeOpacity={0.7}
          onPress={handleClose}
          style={styles.closeButton}
          accessibilityLabel="Close image viewer"
        >
          <Text style={styles.iconGlyph}>✕</Text>
        </TouchableOpacity>
      </SafeAreaView>

      {loading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator size="large" color="#ffffff" />
          <Text style={styles.loadingText}>Loading image...</Text>
        </View>
      ) : (
        <>
          <Animated.View
            {...panResponder.panHandlers}
            style={[
              styles.stage,
              {
                width: imageWidth,
                height: imageHeight,
                transform: [{ translateX: pan.x }, { translateY: pan.y }, { scale }],
              },
            ]}
          >
            {hasValidUri && imageUri ? (
              <Image
                source={{ uri: imageUri }}
                style={{ width: imageWidth, height: imageHeight, borderRadius: 16 }}
                resizeMode="contain"
              />
            ) : (
              <View style={styles.fallbackCard}>
                <Text style={styles.fallbackTitle}>Image Unavailable</Text>
                {fallbackLabel ? <Text style={styles.fallbackLabel}>{fallbackLabel}</Text> : null}
              </View>
            )}
          </Animated.View>

          {displayScale <= 1.05 ? (
            <View pointerEvents="none" style={styles.hintPill}>
              <Text style={styles.hintText}>Pinch or double-tap to zoom</Text>
            </View>
          ) : (
            <View style={styles.zoomBar}>
              <TouchableOpacity
                activeOpacity={0.7}
                onPress={() => animateTo(currentScale.current - 0.5)}
                disabled={displayScale <= 1}
                style={[styles.zoomBtn, displayScale <= 1 && styles.zoomBtnDisabled]}
                accessibilityLabel="Zoom Out"
              >
                <Text style={styles.iconGlyph}>−</Text>
              </TouchableOpacity>

              <TouchableOpacity
                activeOpacity={0.7}
                onPress={() => animateTo(1)}
                style={styles.resetBtn}
                accessibilityLabel="Reset Zoom"
              >
                <Text style={styles.zoomReadout}>
                  {displayScale}x <Text style={styles.resetHint}>(Reset)</Text>
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                activeOpacity={0.7}
                onPress={() => animateTo(currentScale.current + 0.5)}
                disabled={displayScale >= 4}
                style={[styles.zoomBtn, displayScale >= 4 && styles.zoomBtnDisabled]}
                accessibilityLabel="Zoom In"
              >
                <Text style={styles.iconGlyph}>+</Text>
              </TouchableOpacity>
            </View>
          )}
        </>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  overlay: {
    zIndex: 100,
    backgroundColor: 'rgba(0, 0, 0, 0.9)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  closeSafeArea: {
    position: 'absolute',
    top: 12,
    right: 16,
    zIndex: 30,
  },
  closeButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.3)',
  },
  iconGlyph: {
    color: '#ffffff',
    fontSize: 18,
    fontWeight: '700',
    lineHeight: 20,
  },
  centerBox: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingText: {
    fontSize: 12,
    color: '#d1d5db',
    marginTop: 12,
    fontWeight: '500',
  },
  stage: {
    zIndex: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fallbackCard: {
    paddingVertical: 40,
    paddingHorizontal: 32,
    borderRadius: 24,
    backgroundColor: '#111827',
    borderWidth: 1,
    borderColor: '#1f2937',
    alignItems: 'center',
  },
  fallbackTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: '#f9fafb',
  },
  fallbackLabel: {
    fontSize: 12,
    color: '#9ca3af',
    marginTop: 6,
  },
  hintPill: {
    position: 'absolute',
    bottom: 36,
    zIndex: 30,
    backgroundColor: 'rgba(15, 23, 42, 0.75)',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 9999,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.2)',
  },
  hintText: {
    color: 'rgba(255, 255, 255, 0.9)',
    fontSize: 12,
    fontWeight: '500',
  },
  zoomBar: {
    position: 'absolute',
    bottom: 36,
    zIndex: 30,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(15, 23, 42, 0.85)',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 9999,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.25)',
    gap: 12,
  },
  zoomBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255, 255, 255, 0.15)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  zoomBtnDisabled: {
    opacity: 0.35,
  },
  resetBtn: {
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  zoomReadout: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '700',
  },
  resetHint: {
    fontWeight: '400',
    color: 'rgba(255, 255, 255, 0.7)',
  },
});
```

---

## 4. Unified Reanimated Motion Tokens & Transition Primitives

### 4.1 Motion Tokens: `components/common/motion.ts`

Centralize every duration, easing curve, and spring preset so screens, modals, sheets, badges, and micro-interactions feel cohesive:

```ts
import { Easing } from 'react-native-reanimated';

export const MOTION_DURATION = {
  tap: 75,
  screenFade: 200,
  stepSlide: 240,
  sheetOpen: 260,
  sheetClose: 240,
  modalFade: 180,
  modalSheet: 220,
  toast: 220,
} as const;

export const MOTION_EASING = {
  standard: Easing.bezier(0.22, 1, 0.36, 1),
  snappy: Easing.bezier(0.2, 0.8, 0.2, 1),
  easeOut: Easing.out(Easing.cubic),
  easeInOut: Easing.inOut(Easing.cubic),
  linear: Easing.linear,
} as const;

export const MOTION_SPRING = {
  press: {
    damping: 15,
    stiffness: 360,
    mass: 0.55,
  },
  pop: {
    damping: 14,
    stiffness: 280,
    mass: 0.6,
  },
} as const;

export type SlideDirection = 'forward' | 'backward';
```

| Token Group | Use Case |
| :--- | :--- |
| `MOTION_EASING.snappy` (`bezier(0.2, 0.8, 0.2, 1)`) | Screen slides, bottom sheet open/close, multi-step wizard transitions |
| `MOTION_EASING.standard` (`bezier(0.22, 1, 0.36, 1)`) | General UI reveals, spotlight/onboarding choreography |
| `MOTION_EASING.easeOut` (`Easing.out(Easing.cubic)`) | Keyboard-driven modal `translateY` shifts, fade-ins |
| `MOTION_SPRING.pop` (`damping: 14, stiffness: 280, mass: 0.6`) | PIN dot fills, confirmation checkmarks, celebratory badges |
| `MOTION_SPRING.press` (`damping: 15, stiffness: 360, mass: 0.55`) | Tactile scale-down animations where spring physics are desired |

---

### 4.2 Screen & Sheet Transitions: `components/common/ScreenTransition.tsx`

Key invariants:
- **Module-level pre-built modifiers** (`slideUpIn`, `slideDownOut`, `slideRightIn`, `slideLeftIn`) avoid recreating Reanimated builder objects on every render.
- **Fast-path plain `<View>`** when `mode === 'none' && !exitSlideDown` avoids unnecessary `Animated.View` layout-animation registration on instant tab switches.
- **Android `elevation` paired with `zIndex`** ensures sliding sheets stay strictly above underlying tab screens on Android.

```tsx
import React from 'react';
import {
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  SlideInDown,
  SlideInLeft,
  SlideInRight,
  SlideOutDown,
} from 'react-native-reanimated';
import { MOTION_DURATION, MOTION_EASING, type SlideDirection } from './motion';

export type ScreenTransitionMode = 'none' | 'slide' | 'slideUp';

export interface ScreenTransitionProps {
  transitionKey: string;
  mode?: ScreenTransitionMode;
  direction?: SlideDirection;
  exitSlideDown?: boolean;
  zIndex?: number;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

const slideUpIn = SlideInDown.duration(MOTION_DURATION.sheetOpen).easing(
  MOTION_EASING.snappy,
);

const slideDownOut = SlideOutDown.duration(MOTION_DURATION.sheetClose).easing(
  MOTION_EASING.snappy,
);

const slideRightIn = SlideInRight.duration(MOTION_DURATION.stepSlide).easing(
  MOTION_EASING.snappy,
);

const slideLeftIn = SlideInLeft.duration(MOTION_DURATION.stepSlide).easing(
  MOTION_EASING.snappy,
);

export function ScreenTransition({
  transitionKey,
  mode = 'none',
  direction = 'forward',
  exitSlideDown = false,
  zIndex,
  style,
  children,
}: ScreenTransitionProps) {
  if (mode === 'none' && !exitSlideDown) {
    return (
      <View
        style={[{ flex: 1, overflow: 'hidden', backgroundColor: 'transparent' }, style]}
      >
        <View key={transitionKey} style={StyleSheet.absoluteFill}>
          {children}
        </View>
      </View>
    );
  }

  const entering =
    mode === 'slideUp'
      ? slideUpIn
      : mode === 'slide'
        ? direction === 'forward'
          ? slideRightIn
          : slideLeftIn
        : undefined;

  const exiting = exitSlideDown ? slideDownOut : undefined;
  const resolvedZIndex = zIndex ?? (exitSlideDown ? 10 : 1);

  return (
    <View
      style={[{ flex: 1, overflow: 'hidden', backgroundColor: 'transparent' }, style]}
    >
      <Animated.View
        key={transitionKey}
        entering={entering}
        exiting={exiting}
        style={[
          StyleSheet.absoluteFill,
          { zIndex: resolvedZIndex, elevation: resolvedZIndex },
        ]}
      >
        {children}
      </Animated.View>
    </View>
  );
}
```

---

### 4.3 Multi-Step Wizard Transitions: `components/common/StepTransition.tsx`

Uses `prevKeyRef` + `hasTransitionedRef` so **the very first step mounts immediately (`entering={undefined}`)** without a jarring slide-in when a screen or modal opens, while every subsequent `stepKey` change slides from the right (`forward`) or left (`backward`):

```tsx
import React, { useRef } from 'react';
import { View, type StyleProp, type ViewStyle } from 'react-native';
import Animated, { SlideInLeft, SlideInRight } from 'react-native-reanimated';
import { MOTION_DURATION, MOTION_EASING, type SlideDirection } from './motion';

export interface StepTransitionProps {
  stepKey: string | number;
  direction: SlideDirection;
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

export function StepTransition({
  stepKey,
  direction,
  style,
  contentStyle,
  children,
}: StepTransitionProps) {
  const prevKeyRef = useRef(stepKey);
  const hasTransitionedRef = useRef(false);

  if (prevKeyRef.current !== stepKey) {
    hasTransitionedRef.current = true;
    prevKeyRef.current = stepKey;
  }

  const entering = !hasTransitionedRef.current
    ? undefined
    : direction === 'forward'
      ? SlideInRight.duration(MOTION_DURATION.stepSlide).easing(MOTION_EASING.snappy)
      : SlideInLeft.duration(MOTION_DURATION.stepSlide).easing(MOTION_EASING.snappy);

  return (
    <View style={style}>
      <Animated.View key={String(stepKey)} entering={entering} style={contentStyle}>
        {children}
      </Animated.View>
    </View>
  );
}
```

---

### 4.4 Lightweight Tactile Button Wrapper: `components/common/AnimatedPressable.tsx`

High-density interactive surfaces (bottom navigation bars, numeric PIN keypads, filter pill bars, action buttons) should avoid spinning up per-button Reanimated worklets when subtle opacity feedback suffices. Preserving the `{ scaleTo?, opacityTo? }` prop interface on top of `TouchableOpacity` keeps call sites uniform while maintaining zero worklet overhead and immunity to CSS-interop/context-upgrade crashes:

```tsx
import React from 'react';
import {
  TouchableOpacity,
  type StyleProp,
  type TouchableOpacityProps,
  type ViewStyle,
} from 'react-native';

export interface AnimatedPressableProps extends Omit<TouchableOpacityProps, 'style'> {
  style?: StyleProp<ViewStyle>;
  scaleTo?: number;
  opacityTo?: number;
}

export function AnimatedPressable({
  style,
  scaleTo: _scaleTo,
  opacityTo = 0.7,
  ...rest
}: AnimatedPressableProps) {
  return (
    <TouchableOpacity
      activeOpacity={opacityTo}
      {...rest}
      style={style}
    />
  );
}
```

---

## 5. Verification Checklist

- [ ] **Non-Nested Viewer**: Open a parent `<Modal>`, trigger `ZoomableImageViewer`, close it, then interact with controls inside the parent `<Modal>` -> zero iOS touch freezes and clean Android dismissal.
- [ ] **Pinch & 2->1 Finger Handoff**: Pinch to `2.5x`, lift one finger while dragging the second -> image continues panning smoothly from current position with zero teleport jump.
- [ ] **Focal-Point Double-Tap**: Double-tap an image corner -> zooms smoothly to `2.5x` centered toward that corner (clamped within bounds); double-tap again -> springs back to `1x` centered.
- [ ] **Backdrop Behavior**: Tap backdrop while zoomed (`> 1.05x`) -> resets to `1x`; tap backdrop at `1x` -> closes viewer.
- [ ] **StepTransition Initial Render**: Open a multi-step modal or screen -> step 1 renders statically with no horizontal slide-in; advancing to step 2 slides right-to-left (`SlideInRight`); going back slides left-to-right (`SlideInLeft`).
- [ ] **ScreenTransition Layering**: Opening a sheet (`mode="slideUp" exitSlideDown zIndex={10}`) over a tab stack slides up smoothly and remains above Android elevation layers.
