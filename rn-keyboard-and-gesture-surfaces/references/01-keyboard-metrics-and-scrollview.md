# 01 — Cross-Platform Keyboard Metrics & Android adjustResize-Safe ScrollView

This reference provides the exact pure React Native implementation of `useKeyboardMetrics` and `KeyboardAwareScrollView`, the dual-`measureInWindow` coordinate-cancellation geometry, Android `adjustResize` auto-detection (`osShrunkBy`), and `TextInput` focus integration—all 100% compatible with **Expo Go**, **iOS**, and **Android 15+ edge-to-edge** builds.

---

## 1. Prerequisites & `app.json` Configuration

Only two standard Expo-bundled libraries are required (zero custom native keyboard libraries):

```bash
npx expo install react-native-safe-area-context react-native-reanimated
```

In `app.json`, explicitly set Android's keyboard layout mode to `resize`:

```json
{
  "expo": {
    "android": {
      "softwareKeyboardLayoutMode": "resize"
    }
  }
}
```

### Why Pure JS Still Needs `osShrunkBy` Auto-Detection

Even with `"softwareKeyboardLayoutMode": "resize"`, Android behavior varies across runtime contexts:
- **Standard Android screen (`adjustResize` active)**: The OS shrinks the root window height by the keyboard height. Adding JS `paddingBottom: keyboardHeight` on top of that creates a ~300px blank white void below the form.
- **Android 15+ edge-to-edge / translucent `<Modal>` / certain OEMs or Expo Go**: The window may NOT shrink at all (or may only partially shrink by the navigation bar), leaving inputs hidden behind the keyboard unless JS compensates.
- **iOS**: The OS never resizes the root window; JS must compensate for `keyboardHeight - insets.bottom`.

Measuring the container's resting height vs. active height (`osShrunkBy`) handles **all three regimes automatically** with zero platform-version hacks.

---

## 2. Production Pattern: `hooks/useKeyboardMetrics.ts`

```ts
import { useCallback, useEffect, useState } from 'react';
import { Keyboard, Platform, type KeyboardEvent } from 'react-native';

export interface KeyboardMetrics {
  readonly isKeyboardVisible: boolean;
  readonly keyboardHeight: number;
  readonly keyboardTopY: number;
  readonly animationDuration: number;
  readonly computeOverlap: (containerBottomY: number, fallbackBottomInset?: number) => number;
}

/**
 * Pure React Native keyboard metrics hook compatible with Expo Go,
 * standalone Android APK (including Android 15+ edge-to-edge), and iOS.
 */
export function useKeyboardMetrics(): KeyboardMetrics {
  const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [keyboardTopY, setKeyboardTopY] = useState(0);
  const [animationDuration, setAnimationDuration] = useState(220);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

    const handleShow = (event: KeyboardEvent) => {
      const coords = event.endCoordinates;
      setIsKeyboardVisible(true);
      setKeyboardHeight(coords?.height ?? 0);
      setKeyboardTopY(coords?.screenY ?? 0);
      setAnimationDuration(event.duration || 220);
    };

    const handleHide = (event: KeyboardEvent) => {
      setIsKeyboardVisible(false);
      setKeyboardHeight(0);
      setKeyboardTopY(0);
      setAnimationDuration(event.duration || 200);
    };

    const showSub = Keyboard.addListener(showEvent, handleShow);
    const hideSub = Keyboard.addListener(hideEvent, handleHide);

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const computeOverlap = useCallback(
    (containerBottomY: number, fallbackBottomInset = 0): number => {
      if (!isKeyboardVisible || keyboardHeight <= 0) {
        return 0;
      }

      if (keyboardTopY > 0 && containerBottomY > 0) {
        return Math.max(0, Math.round(containerBottomY - keyboardTopY));
      }

      return Math.max(0, Math.round(keyboardHeight - fallbackBottomInset));
    },
    [isKeyboardVisible, keyboardHeight, keyboardTopY],
  );

  return {
    isKeyboardVisible,
    keyboardHeight,
    keyboardTopY,
    animationDuration,
    computeOverlap,
  };
}
```

### Key Design Details
- **`keyboardWillShow` (iOS) vs `keyboardDidShow` (Android)**: iOS emits `Will` events with exact `event.duration` (~250ms) so animations track the native keyboard curve. Android rarely fires `Will` events reliably across manufacturers; listening to `Did` guarantees consistent state updates with sensible `220ms` / `200ms` duration fallbacks.
- **`computeOverlap(containerBottomY, fallbackBottomInset)`**:
  - When both `keyboardTopY` (`endCoordinates.screenY`) and `containerBottomY` are positive, `Math.max(0, Math.round(containerBottomY - keyboardTopY))` yields the **exact pixel overlap**. If Android already shrank the window/modal above the keyboard, `containerBottomY <= keyboardTopY`, so `computeOverlap` automatically returns `0`.
  - When a device reports `screenY === 0` (some older Android keyboards or emulators), it gracefully falls back to `Math.max(0, Math.round(keyboardHeight - fallbackBottomInset))`.

---

## 3. Coordinate-Cancellation & `adjustResize` Geometry

### Why Dual `measureInWindow` Cancels Status Bar & Edge-to-Edge Offsets

On Android 15+ edge-to-edge and translucent status bar layouts, `measureInWindow` may include or exclude the status bar height (`S`) depending on whether the view is inside a screen or a translucent `<Modal>`. Because **both** `containerRef` and `targetNode` live in the same window coordinate space, subtracting them eliminates `S` identically:

```text
Window Y = 0
  +--------------------------------------+
  | Status Bar / Edge-to-Edge Offset (S) |
  +--------------------------------------+  <- containerY = S + headerH
  | ScrollView Container (height = H)    |
  |                                      |
  |   +------------------------------+   |  <- targetY = S + headerH + offsetInContainer
  |   | Focused Input (height = tH)  |   |
  |   +------------------------------+   |  <- targetBottomInContainer = (targetY - containerY) + tH
  |                                      |
  | - - - - - visibleHeight - - - - - -  |  <- Math.max(80, containerH - remainingKeyboardCover)
  |///////// Keyboard Cover /////////////|  <- remainingKeyboardCover
  +--------------------------------------+  <- containerY + containerH
```

Exact equations:
1. `osShrunkBy = Math.max(0, closedContainerHeightRef.current - layoutHeight)`
2. `remainingKeyboardCover = avoidKeyboardPadding && isKeyboardVisible && keyboardHeight > 0 ? Math.max(0, Math.round(keyboardHeight - insets.bottom - osShrunkBy)) : 0`
3. `dynamicPaddingBottom = avoidKeyboardPadding && isKeyboardVisible ? remainingKeyboardCover + extraScrollPadding : 0`
4. `visibleHeight = Math.max(80, containerH - remainingKeyboardCover)`
5. `targetTopInContainer = targetY - containerY`
6. `targetBottomInContainer = targetTopInContainer + targetH`
7. **Scroll down** when `targetBottomInContainer + clearance > visibleHeight`:
   `nextY = Math.max(0, scrollOffsetYRef.current + (targetBottomInContainer + clearance - visibleHeight))`
8. **Scroll up** when `targetTopInContainer < 12` (input scrolled off the top edge):
   `nextY = Math.max(0, scrollOffsetYRef.current - (12 - targetTopInContainer))`

---

## 4. Production Pattern: `components/common/KeyboardAwareScrollView.tsx`

```tsx
import React, {
  type ComponentRef,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Platform,
  ScrollView,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewProps,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useKeyboardMetrics } from '../../hooks/useKeyboardMetrics';

export type KeyboardTargetView = ComponentRef<typeof View>;
export type KeyboardScrollViewInstance = ComponentRef<typeof ScrollView>;

interface KeyboardAwareScrollContextValue {
  readonly scrollToTarget: (targetNode: KeyboardTargetView | null, extraClearance?: number) => void;
}

const KeyboardAwareScrollContext = createContext<KeyboardAwareScrollContextValue | null>(null);

export function useKeyboardAwareScroll(): KeyboardAwareScrollContextValue | null {
  return useContext(KeyboardAwareScrollContext);
}

export interface KeyboardAwareScrollViewProps extends ScrollViewProps {
  /** Extra clearance added below the scrollable content while the keyboard is visible. */
  extraScrollPadding?: number;
  /** Keep scroll locked at rest when content fits inside the viewport. */
  lockScrollWhenKeyboardClosed?: boolean;
  /** Optional ref to access the underlying ScrollView. */
  scrollRef?: React.RefObject<KeyboardScrollViewInstance | null>;
  /** Set to false inside auto-sized/maxHeight containers (e.g. centered modals) so Yoga does not collapse height to 0. */
  fillAvailableSpace?: boolean;
  /**
   * Set to false when rendered inside a container already positioned above the keyboard
   * (e.g. KeyboardAwareModalContainer) so no extra keyboardHeight padding is added inside the card.
   */
  avoidKeyboardPadding?: boolean;
}

export const KeyboardAwareScrollView: React.FC<KeyboardAwareScrollViewProps> = ({
  children,
  contentContainerStyle,
  extraScrollPadding = 32,
  lockScrollWhenKeyboardClosed = false,
  scrollRef,
  fillAvailableSpace = true,
  avoidKeyboardPadding = true,
  onScroll,
  onLayout,
  onContentSizeChange,
  keyboardShouldPersistTaps = 'handled',
  keyboardDismissMode = Platform.OS === 'ios' ? 'interactive' : 'on-drag',
  bounces = false,
  overScrollMode = 'never',
  ...rest
}) => {
  const insets = useSafeAreaInsets();
  const { isKeyboardVisible, keyboardHeight } = useKeyboardMetrics();

  const containerRef = useRef<KeyboardTargetView | null>(null);
  const internalScrollRef = useRef<KeyboardScrollViewInstance | null>(null);
  const scrollOffsetYRef = useRef(0);
  const closedContainerHeightRef = useRef(0);
  const lastFocusedRef = useRef<{ node: KeyboardTargetView | null; clearance: number }>({
    node: null,
    clearance: 40,
  });

  const [layoutHeight, setLayoutHeight] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);

  const setCombinedScrollRef = useCallback(
    (instance: KeyboardScrollViewInstance | null) => {
      internalScrollRef.current = instance;
      if (scrollRef) {
        (scrollRef as React.MutableRefObject<KeyboardScrollViewInstance | null>).current = instance;
      }
    },
    [scrollRef],
  );

  const prevKeyboardVisibleRef = useRef(false);

  // Track exact container height when keyboard is closed, and only clear lastFocusedRef
  // when the keyboard actually transitions from open -> closed (never on layoutHeight changes).
  useEffect(() => {
    if (!isKeyboardVisible && layoutHeight > 0) {
      closedContainerHeightRef.current = Math.max(closedContainerHeightRef.current, layoutHeight);
    }
  }, [isKeyboardVisible, layoutHeight]);

  useEffect(() => {
    if (prevKeyboardVisibleRef.current && !isKeyboardVisible) {
      lastFocusedRef.current = { node: null, clearance: 40 };
    }
    prevKeyboardVisibleRef.current = isKeyboardVisible;
  }, [isKeyboardVisible]);

  // How much the OS already shrank this ScrollView container (e.g. Android adjustResize)
  const osShrunkBy =
    isKeyboardVisible && closedContainerHeightRef.current > 0 && layoutHeight > 0
      ? Math.max(0, closedContainerHeightRef.current - layoutHeight)
      : 0;

  // Remaining portion of this container still covered by the keyboard (0 inside modals or fully resized Android windows)
  const remainingKeyboardCover =
    avoidKeyboardPadding && isKeyboardVisible && keyboardHeight > 0
      ? Math.max(0, Math.round(keyboardHeight - insets.bottom - osShrunkBy))
      : 0;

  // Dynamic bottom padding:
  // - Inside modals (avoidKeyboardPadding=false): 0px (never creates blank white void)
  // - Full screens: remainingKeyboardCover + extraScrollPadding while keyboard is open, 0px at rest
  const dynamicPaddingBottom =
    avoidKeyboardPadding && isKeyboardVisible
      ? remainingKeyboardCover + extraScrollPadding
      : 0;

  /**
   * Coordinate-mismatch-free scroll calculation:
   * Measures BOTH containerRef and targetNode via measureInWindow so any Android status bar
   * or edge-to-edge top offset cancels out completely.
   */
  const scrollToNodeNow = useCallback(
    (targetNode: KeyboardTargetView | null, extraClearance = 40) => {
      if (!targetNode || !containerRef.current || !isKeyboardVisible) return;

      containerRef.current.measureInWindow((_cx, containerY, _cw, containerH) => {
        if (containerH <= 0) return;

        const visibleHeight = Math.max(80, containerH - remainingKeyboardCover);

        targetNode.measureInWindow((_tx, targetY, _tw, targetH) => {
          if (targetH <= 0) return;

          const targetTopInContainer = targetY - containerY;
          const targetBottomInContainer = targetTopInContainer + targetH;
          const clearance = avoidKeyboardPadding ? extraClearance : 16;

          if (targetBottomInContainer + clearance > visibleHeight) {
            const delta = targetBottomInContainer + clearance - visibleHeight;
            internalScrollRef.current?.scrollTo({
              y: Math.max(0, scrollOffsetYRef.current + delta),
              animated: true,
            });
          } else if (targetTopInContainer < 12) {
            const delta = 12 - targetTopInContainer;
            internalScrollRef.current?.scrollTo({
              y: Math.max(0, scrollOffsetYRef.current - delta),
              animated: true,
            });
          }
        });
      });
    },
    [isKeyboardVisible, remainingKeyboardCover, avoidKeyboardPadding],
  );

  // Re-run once keyboard opens or container height settles after OS resize
  useEffect(() => {
    if (!isKeyboardVisible || !lastFocusedRef.current.node) return;
    const { node, clearance } = lastFocusedRef.current;
    const timer = setTimeout(() => {
      scrollToNodeNow(node, clearance);
    }, 80);
    return () => clearTimeout(timer);
  }, [isKeyboardVisible, layoutHeight, remainingKeyboardCover, scrollToNodeNow]);

  const scrollToTarget = useCallback(
    (targetNode: KeyboardTargetView | null, extraClearance = 40) => {
      lastFocusedRef.current = { node: targetNode, clearance: extraClearance };
      if (isKeyboardVisible) {
        requestAnimationFrame(() => {
          scrollToNodeNow(targetNode, extraClearance);
        });
      }
    },
    [isKeyboardVisible, scrollToNodeNow],
  );

  const flattenedContentStyle = StyleSheet.flatten(contentContainerStyle) || {};
  const basePaddingBottom =
    typeof flattenedContentStyle.paddingBottom === 'number'
      ? flattenedContentStyle.paddingBottom
      : 0;

  const isOverflowing = layoutHeight > 0 && contentHeight > layoutHeight + 4;
  const scrollEnabled =
    rest.scrollEnabled !== undefined
      ? rest.scrollEnabled
      : !lockScrollWhenKeyboardClosed || isKeyboardVisible || isOverflowing;

  const handleLayout = useCallback(
    (e: LayoutChangeEvent) => {
      const h = e.nativeEvent.layout.height;
      if (h > 0) {
        setLayoutHeight((prev) => (Math.abs(prev - h) > 1 ? h : prev));
        if (!isKeyboardVisible) {
          closedContainerHeightRef.current = h;
        }
      }
      onLayout?.(e);
    },
    [isKeyboardVisible, onLayout],
  );

  const handleContentSizeChange = useCallback(
    (w: number, h: number) => {
      setContentHeight((prev) => (Math.abs(prev - h) > 1 ? h : prev));
      if (isKeyboardVisible && lastFocusedRef.current.node) {
        const { node, clearance } = lastFocusedRef.current;
        requestAnimationFrame(() => {
          scrollToNodeNow(node, clearance);
        });
      }
      onContentSizeChange?.(w, h);
    },
    [isKeyboardVisible, scrollToNodeNow, onContentSizeChange],
  );

  const handleScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      scrollOffsetYRef.current = e.nativeEvent.contentOffset.y;
      onScroll?.(e);
    },
    [onScroll],
  );

  const contextValue = useMemo<KeyboardAwareScrollContextValue>(
    () => ({ scrollToTarget }),
    [scrollToTarget],
  );

  return (
    <KeyboardAwareScrollContext.Provider value={contextValue}>
      <View
        ref={containerRef}
        style={fillAvailableSpace ? styles.container : styles.shrinkContainer}
        onLayout={handleLayout}
      >
        <ScrollView
          ref={setCombinedScrollRef}
          keyboardShouldPersistTaps={keyboardShouldPersistTaps}
          keyboardDismissMode={keyboardDismissMode}
          bounces={bounces}
          overScrollMode={overScrollMode}
          scrollEventThrottle={16}
          onScroll={handleScroll}
          onContentSizeChange={handleContentSizeChange}
          {...rest}
          scrollEnabled={scrollEnabled}
          contentContainerStyle={[
            contentContainerStyle,
            { paddingBottom: basePaddingBottom + dynamicPaddingBottom },
          ]}
        >
          {children}
        </ScrollView>
      </View>
    </KeyboardAwareScrollContext.Provider>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  shrinkContainer: {
    flexShrink: 1,
  },
});

export default KeyboardAwareScrollView;
```

---

## 5. Prop Modes & Wiring Inputs via `useKeyboardAwareScroll`

### Configuration Matrix

| Prop | Full-Screen Form | Centered Modal Body | Why |
| :--- | :--- | :--- | :--- |
| `fillAvailableSpace` | `true` (default) | `false` | `flex: 1` fills full-screen parents; `flexShrink: 1` stops Yoga from collapsing `maxHeight`-only modal cards to height `0`. |
| `avoidKeyboardPadding` | `true` (default) | `false` | Full screens need `remainingKeyboardCover + extraScrollPadding`; translated modals already sit above the keyboard and need `0px` extra padding + tighter `16px` focus clearance. |
| `lockScrollWhenKeyboardClosed` | `true` on short auth/form screens; `false` on long feeds | `true` | Locks accidental wobble when content fits (`contentHeight <= layoutHeight + 4`), automatically unlocking on keyboard open or overflow. |
| `extraScrollPadding` | `32` (default) | Ignored (`0`) | Breathing room beneath the submit button while scrolling with keyboard open. |

### Wiring a Shared Input Component

Attach `containerRef` to the **outer field wrapper** (so the label, border, and validation error text all clear the keyboard, not just the inner `TextInput`):

```tsx
import React, { useRef } from 'react';
import { Text, TextInput, View, type TextInputProps } from 'react-native';
import {
  useKeyboardAwareScroll,
  type KeyboardTargetView,
} from './KeyboardAwareScrollView';

interface FormInputProps extends TextInputProps {
  label: string;
  error?: string;
  scrollClearance?: number;
}

export function FormInput({
  label,
  error,
  scrollClearance = 40,
  onFocus,
  ...rest
}: FormInputProps) {
  const containerRef = useRef<KeyboardTargetView | null>(null);
  const keyboardAwareScroll = useKeyboardAwareScroll();

  return (
    <View ref={containerRef} style={{ marginBottom: 12 }}>
      <Text style={{ fontSize: 12, marginBottom: 4 }}>{label}</Text>
      <TextInput
        {...rest}
        onFocus={(e) => {
          keyboardAwareScroll?.scrollToTarget(containerRef.current, scrollClearance);
          onFocus?.(e);
        }}
      />
      {error ? <Text style={{ fontSize: 12, color: '#ef4444' }}>{error}</Text> : null}
    </View>
  );
}
```

---

## 6. Failure Modes & Verification Checklist

| Symptom | Root Cause | Fix |
| :--- | :--- | :--- |
| Modal body disappears (`height === 0`) inside a centered card | `KeyboardAwareScrollView` used default `fillAvailableSpace={true}` (`flex: 1`) inside a parent with `maxHeight` instead of explicit `height` | Set `fillAvailableSpace={false}` |
| ~300px blank white gap at bottom of Android form when keyboard is open | Manual `paddingBottom: keyboardHeight` added while Android `adjustResize` also shrank the window | Use `KeyboardAwareScrollView` (`osShrunkBy` subtracts the OS shrink automatically) |
| Tapping an input near the bottom scrolls to the wrong offset on Android 15+ | Measuring only the input and comparing to `Dimensions.get('window').height` (status-bar / edge-to-edge mismatch) | Keep dual `measureInWindow` (`targetY - containerY`) |
| Focusing a field while keyboard is closed fails to scroll after keyboard animates open | `lastFocusedRef` cleared during `onLayout` or missing 80ms settle timer | Clear `lastFocusedRef` only on `prevKeyboardVisibleRef.current && !isKeyboardVisible` and keep the `80ms` effect timer |
| Tapping "Submit" button dismisses keyboard instead of firing `onPress` | Default `ScrollView` `keyboardShouldPersistTaps="never"` | Keep `keyboardShouldPersistTaps="handled"` |

### Device Verification Checklist
- [ ] iOS (Face ID safe area): Focus lowest field on a short form -> scrolls cleanly with ~40px clearance; dismiss keyboard -> returns to locked resting state with `0px` extra bottom void.
- [ ] Android 15+ edge-to-edge (gesture nav & 3-button nav): Focus lowest field -> no double-padding gap; switching focus from bottom field to top field scrolls upward when `targetTopInContainer < 12`.
- [ ] Dynamic validation error appears beneath focused field while keyboard is open -> `onContentSizeChange` re-scrolls via `requestAnimationFrame` so the error text remains visible.
