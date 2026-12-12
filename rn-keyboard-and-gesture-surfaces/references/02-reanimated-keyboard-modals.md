# 02 — Jitter-Free Reanimated Keyboard-Shifting Modals

This reference codifies `KeyboardAwareModalContainer`: a centered modal shell that eliminates keyboard-toggle layout jitter on iOS and Android 15+ edge-to-edge by combining a **fixed `stableMaxHeight`** with a **GPU-composited Reanimated `translateY` shift**.

---

## 1. Why Standard `<KeyboardAvoidingView>` Fails Inside `<Modal>`

Wrapping a centered `<Modal>` card in `<KeyboardAvoidingView>` causes four recurring production defects:
1. **Frame-by-Frame Layout Thrashing**: Animating `paddingBottom` or `maxHeight` forces Yoga to re-measure the modal card and inner `ScrollView` on every keyboard frame, causing visible vertical jitter.
2. **Android Double-Shifting**: On some Android versions/OEMs, `<Modal>` natively resizes its window above the IME; on Android 15+ edge-to-edge or `statusBarTranslucent`, it often does not. A blind `behavior="padding"` shifts twice on resizing devices and fails to shift on non-resizing ones.
3. **Scroll Gesture Hijacking**: Wrapping the modal card in `<TouchableWithoutFeedback onPress={Keyboard.dismiss}>` intercepts vertical scroll gestures inside the modal body.
4. **Yoga Collapse**: Placing a `flex: 1` `ScrollView` inside a card that only defines `maxHeight` collapses the body to `0px`.

---

## 2. Geometry & Zero-Double-Shift Math

```text
y = 0 (Top of Screen — statusBarTranslucent)
  +-----------------------------------------------+
  | statusBarInset (Android: max(insets.top, SB)) |
  +-----------------------------------------------+  <- topMargin = statusBarInset + 16
  |                                               |
  |     +-----------------------------------+     |  <- centeredCardTop = (backdropBottomY - cardHeight) / 2
  |     | Pinned Header (flexShrink: 0)     |     |
  |     |-----------------------------------|     |  <- cardHeight (capped at stableMaxHeight)
  |     | KeyboardAwareScrollView           |     |
  |     | (fillAvailableSpace={false},      |     |
  |     |  avoidKeyboardPadding={false})    |     |
  |     +-----------------------------------+     |  <- centeredCardBottom = centeredCardTop + cardHeight
  | - - - - - - - - desiredBottom - - - - - - - - |  <- keyboardTopY - 12 (12px gap above keyboard)
  |///////////////// Keyboard ////////////////////|  <- keyboardTopY
  +-----------------------------------------------+  <- backdropBottomY (measured via measureInWindow)
```

Exact shift calculation:
1. **Fixed Card Cap**: `stableMaxHeight = Math.min(Math.round(windowHeight * 0.56), 460)` — never depends on keyboard state, so the card never stretches or shrinks while moving.
2. **Real Backdrop Measurement**: `backdropRef.current.measureInWindow((_x, y, _w, h) => setBackdropBottomY(y + h))` on both `onLayout` and `requestAnimationFrame` whenever `[visible, isKeyboardVisible]` changes.
3. **Overlap Guard**: `overlap = computeOverlap(backdropBottomY, insets.bottom)`
   - When Android natively resizes the `<Modal>` window above the keyboard, `backdropBottomY <= keyboardTopY`, so `overlap === 0` and `targetTranslateY` stays `0` (**zero double-shift**).
   - When iOS or Android edge-to-edge keeps the `<Modal>` full-screen behind the keyboard, `overlap > 0`, activating the GPU shift.
4. **Clamped Upward Shift**:
   - `desiredBottom = (keyboardTopY > 0 ? keyboardTopY : backdropBottomY - overlap) - 12`
   - If `centeredCardBottom > desiredBottom`:
     - `neededShift = centeredCardBottom - desiredBottom`
     - `maxUpwardShift = Math.max(0, centeredCardTop - topMargin)`
     - `targetTranslateY = -Math.min(neededShift, maxUpwardShift)`
5. **Clamped Animation Timing**:
   - `duration = Math.min(Math.max(animationDuration || 220, 160), 280)`
   - `translateY.value = withTiming(targetTranslateY, { duration, easing: Easing.out(Easing.cubic) })`

---

## 3. Production Pattern: `components/common/KeyboardAwareModalContainer.tsx`

```tsx
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Keyboard,
  Modal,
  Platform,
  Pressable,
  StatusBar,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  useWindowDimensions,
} from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useKeyboardMetrics } from '../../hooks/useKeyboardMetrics';
import {
  KeyboardAwareScrollView,
  type KeyboardTargetView,
} from './KeyboardAwareScrollView';

export interface KeyboardAwareModalContainerProps {
  visible: boolean;
  onRequestClose: () => void;
  header: React.ReactNode;
  children: React.ReactNode;
  maxWidth?: number;
}

const MODAL_EASING = Easing.out(Easing.cubic);

/**
 * Centered modal wrapper with a stable fixed maxHeight (never resizes on keyboard toggle)
 * and a GPU-composited translateY shift so opening/closing the keyboard is smooth with zero jitter.
 */
export const KeyboardAwareModalContainer: React.FC<KeyboardAwareModalContainerProps> = ({
  visible,
  onRequestClose,
  header,
  children,
  maxWidth = 360,
}) => {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const { isKeyboardVisible, keyboardTopY, animationDuration, computeOverlap } =
    useKeyboardMetrics();

  const backdropRef = useRef<KeyboardTargetView | null>(null);
  const [backdropBottomY, setBackdropBottomY] = useState(windowHeight);
  const [cardHeight, setCardHeight] = useState(0);

  const measureBackdrop = useCallback(() => {
    backdropRef.current?.measureInWindow((_x, y, _w, h) => {
      if (h > 0) {
        setBackdropBottomY(y + h);
      }
    });
  }, []);

  useEffect(() => {
    if (visible) {
      const rafId = requestAnimationFrame(measureBackdrop);
      return () => cancelAnimationFrame(rafId);
    }
  }, [visible, isKeyboardVisible, measureBackdrop]);

  const statusBarInset =
    Platform.OS === 'android'
      ? Math.max(insets.top, StatusBar.currentHeight ?? 0)
      : insets.top;

  const topMargin = statusBarInset + 16;
  const bottomMargin = Math.max(insets.bottom + 16, 16);

  // Stable fixed maxHeight so the modal never stretches/resizes while moving
  const stableMaxHeight = Math.min(Math.round(windowHeight * 0.56), 460);

  // Shift card upward smoothly whenever the keyboard overlaps it (handles iOS + Android edge-to-edge;
  // when Android resizes <Modal> natively, overlap evaluates to 0 so translateY stays 0).
  const overlap = computeOverlap(backdropBottomY, insets.bottom);
  let targetTranslateY = 0;

  if (isKeyboardVisible && overlap > 0 && cardHeight > 0) {
    const centeredCardTop = (backdropBottomY - cardHeight) / 2;
    const centeredCardBottom = centeredCardTop + cardHeight;
    const desiredBottom = (keyboardTopY > 0 ? keyboardTopY : backdropBottomY - overlap) - 12;

    if (centeredCardBottom > desiredBottom) {
      const neededShift = centeredCardBottom - desiredBottom;
      const maxUpwardShift = Math.max(0, centeredCardTop - topMargin);
      targetTranslateY = -Math.min(neededShift, maxUpwardShift);
    }
  }

  const translateY = useSharedValue(0);

  useEffect(() => {
    const duration = Math.min(Math.max(animationDuration || 220, 160), 280);
    translateY.value = withTiming(targetTranslateY, {
      duration,
      easing: MODAL_EASING,
    });
  }, [targetTranslateY, animationDuration, translateY]);

  const animatedCardStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  const handleCardLayout = useCallback((e: LayoutChangeEvent) => {
    const h = e.nativeEvent.layout.height;
    if (h > 0) {
      setCardHeight(h);
    }
  }, []);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onRequestClose}
    >
      <View
        ref={backdropRef}
        onLayout={measureBackdrop}
        style={[
          styles.backdrop,
          {
            paddingTop: topMargin,
            paddingBottom: bottomMargin,
          },
        ]}
      >
        {/* Backdrop tap dismisses keyboard without blocking internal ScrollView gestures */}
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={Keyboard.dismiss}
          accessible={false}
        />

        <Animated.View
          onLayout={handleCardLayout}
          style={[
            styles.card,
            {
              maxWidth,
              maxHeight: stableMaxHeight,
            },
            animatedCardStyle,
          ]}
        >
          {/* Pinned Modal Header */}
          <View style={styles.headerWrap}>{header}</View>

          {/* Scrollable Form Body */}
          <KeyboardAwareScrollView
            fillAvailableSpace={false}
            avoidKeyboardPadding={false}
            lockScrollWhenKeyboardClosed
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.bodyContent}
          >
            {children}
          </KeyboardAwareScrollView>
        </Animated.View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 16,
    backgroundColor: 'rgba(15, 23, 42, 0.45)',
  },
  card: {
    width: '100%',
    backgroundColor: '#ffffff',
    borderRadius: 20,
    borderWidth: 1,
    borderColor: '#f1f5f9',
    paddingHorizontal: 18,
    paddingTop: 18,
    paddingBottom: 14,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.15,
    shadowRadius: 28,
    elevation: 10,
    overflow: 'hidden',
  },
  headerWrap: {
    flexShrink: 0,
  },
  bodyContent: {
    paddingTop: 14,
    paddingBottom: 4,
  },
});

export default KeyboardAwareModalContainer;
```

---

## 4. Composition Example: Multi-Step Form Modal

Combine `KeyboardAwareModalContainer`, `StepTransition` (from Reference 03), and `FormInput` (from Reference 01):

```tsx
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { KeyboardAwareModalContainer } from '../common/KeyboardAwareModalContainer';
import { StepTransition } from '../common/StepTransition';
import type { SlideDirection } from '../common/motion';
import { FormInput } from '../common/FormInput';

interface ChangePasswordModalProps {
  visible: boolean;
  onClose: () => void;
}

export function ChangePasswordModal({ visible, onClose }: ChangePasswordModalProps) {
  const [step, setStep] = useState<'verify' | 'update'>('verify');
  const [direction, setDirection] = useState<SlideDirection>('forward');
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');

  const header = (
    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
      <Text style={{ fontSize: 17, fontWeight: '700' }}>Update Password</Text>
      <Pressable onPress={onClose} hitSlop={8}>
        <Text style={{ fontSize: 14, color: '#64748b' }}>Close</Text>
      </Pressable>
    </View>
  );

  return (
    <KeyboardAwareModalContainer visible={visible} onRequestClose={onClose} header={header}>
      <StepTransition stepKey={step} direction={direction}>
        {step === 'verify' ? (
          <View>
            <FormInput
              label="Current password"
              secureTextEntry
              value={currentPassword}
              onChangeText={setCurrentPassword}
            />
            <Pressable
              onPress={() => {
                setDirection('forward');
                setStep('update');
              }}
            >
              <Text>Continue</Text>
            </Pressable>
          </View>
        ) : (
          <View>
            <FormInput
              label="New password"
              secureTextEntry
              value={nextPassword}
              onChangeText={setNextPassword}
            />
            <Pressable
              onPress={() => {
                setDirection('backward');
                setStep('verify');
              }}
            >
              <Text>Back</Text>
            </Pressable>
          </View>
        )}
      </StepTransition>
    </KeyboardAwareModalContainer>
  );
}
```

---

## 5. Failure Modes & Verification Checklist

| Symptom | Root Cause | Fix |
| :--- | :--- | :--- |
| Modal shifts under the Android status bar on small screens | `insets.top` reported `0` inside a `statusBarTranslucent` Android `<Modal>` | Always compute `Math.max(insets.top, StatusBar.currentHeight ?? 0)` on Android and clamp `targetTranslateY` by `maxUpwardShift = Math.max(0, centeredCardTop - topMargin)` |
| Modal flickers or jumps when keyboard closes | Changing `maxHeight` dynamically on `isKeyboardVisible` | Keep `stableMaxHeight` constant (`Math.min(Math.round(windowHeight * 0.56), 460)`) |
| Inner modal form cannot be scrolled | Backdrop `<Pressable>` wrapped `<Animated.View>` instead of sitting as a sibling behind it | Keep `<Pressable style={StyleSheet.absoluteFill} />` as an earlier sibling inside `styles.backdrop` |
| Modal shifts twice as far upward on older Android devices | Adding `translateY` without checking whether `<Modal>` natively resized | Keep `overlap = computeOverlap(backdropBottomY, insets.bottom)` — evaluates to `0` when Android already shrank the backdrop |
| Blank white space appears inside the modal card when typing | Inner `KeyboardAwareScrollView` had `avoidKeyboardPadding={true}` | Always set `avoidKeyboardPadding={false}` and `fillAvailableSpace={false}` inside `KeyboardAwareModalContainer` |

### Device Verification Checklist
- [ ] Open modal on iOS -> tap lowest input -> card glides smoothly upward in a single GPU-composited motion with a 12px gap above the keyboard; header stays pinned.
- [ ] Tap dimmed backdrop outside card -> keyboard dismisses immediately without closing the modal or hijacking inner scroll.
- [ ] Test on Android 15+ edge-to-edge -> translucent status bar is dimmed cleanly (`statusBarTranslucent`) and card never overlaps status-bar icons.
- [ ] Test on compact screens (`height < 700`) -> card stays capped at `56%` height, inner `KeyboardAwareScrollView` scrolls smoothly to focused inputs, and `maxUpwardShift` prevents clipping at top.
