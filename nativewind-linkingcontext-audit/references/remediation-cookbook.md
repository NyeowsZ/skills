# NativeWind v4 Native-Safe Remediation Cookbook

Deterministic code recipes for replacing `react-native-css-interop` upgrade triggers that cause `Render Error: Couldn't find a LinkingContext context` on iOS and Android.

---

## Recipe A: Buttons & Touchables (`ACTIVE_PSEUDO_CLASS`)

### Broken
```tsx
<TouchableOpacity
  activeOpacity={0.8}
  onPress={handlePress}
  className="w-full h-11 bg-[#215cd4] active:bg-[#194cb5] shadow-sm rounded-lg items-center justify-center"
>
  <Text className="text-white font-semibold">Submit</Text>
</TouchableOpacity>
```

### Fixed (`TouchableOpacity` + static native shadow)
```tsx
<TouchableOpacity
  activeOpacity={0.8}
  onPress={handlePress}
  className="w-full h-11 bg-[#215cd4] rounded-lg items-center justify-center"
  style={{
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 2,
    elevation: 1,
  }}
>
  <Text className="text-white font-semibold">Submit</Text>
</TouchableOpacity>
```

### Fixed (`Pressable` when you need a distinct pressed background or border color)
When `activeOpacity` is not enough and you need an exact pressed background/border color without triggering `active:*` interop upgrades, use `Pressable`'s `style` function:

```tsx
<Pressable
  onPress={handlePress}
  className="w-full h-11 rounded-lg items-center justify-center border"
  style={({ pressed }) => ({
    backgroundColor: pressed ? '#194cb5' : '#215cd4',
    borderColor: pressed ? '#153e96' : '#215cd4',
  })}
>
  {({ pressed }) => (
    <Text
      className="font-semibold"
      style={{ color: pressed ? '#e2e8f0' : '#ffffff' }}
    >
      Submit
    </Text>
  )}
</Pressable>
```

---

## Recipe B: Accordions & Dynamic Tabs (`DYNAMIC_SHADOW_INTERPOLATION`)

### Broken
```tsx
<TouchableOpacity
  onPress={onToggle}
  className={`p-3.5 rounded-2xl border ${
    isOpen ? 'border-[#dbe5f9] bg-white shadow-sm' : 'bg-[#f8f8f8] border-gray-200'
  }`}
>
  {/* Content */}
</TouchableOpacity>
```

### Fixed
Keep static layout utilities in `className` and move conditional background, border, and shadow properties into `style`:

```tsx
<TouchableOpacity
  onPress={onToggle}
  className="p-3.5 rounded-2xl border"
  style={
    isOpen
      ? {
          borderColor: '#dbe5f9',
          backgroundColor: '#ffffff',
          shadowColor: '#000',
          shadowOffset: { width: 0, height: 1 },
          shadowOpacity: 0.05,
          shadowRadius: 2,
          elevation: 1,
        }
      : {
          backgroundColor: '#f8f8f8',
          borderColor: '#e5e7eb',
        }
  }
>
  {/* Content */}
</TouchableOpacity>
```

---

## Recipe C: Layout Lists & Form Groups (`SPACE_SIBLING_SELECTOR`)

### Broken
```tsx
<View className="space-y-4">
  <TextInput className="h-12 border rounded-xl" />
  <TextInput className="h-12 border rounded-xl" />
</View>
```

### Fixed
Use standard Flexbox `gap-*` (supported natively in React Native 0.71+ / Expo SDK 48+):

```tsx
<View className="gap-4">
  <TextInput className="h-12 border rounded-xl" />
  <TextInput className="h-12 border rounded-xl" />
</View>
```

For horizontal rows, replace `flex-row space-x-3` with `flex-row gap-3`.

---

## Recipe D: Reusable Native-Safe Shadow Tokens

Centralize iOS (`shadow*`) and Android (`elevation`) shadow presets in a shared `StyleSheet` so components never dynamically toggle Tailwind `shadow-*` classes:

```ts
import { StyleSheet } from 'react-native';

export const nativeShadows = StyleSheet.create({
  sm: {
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 2,
    elevation: 1,
  },
  md: {
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 6,
    elevation: 3,
  },
  none: {
    shadowColor: 'transparent',
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0,
    shadowRadius: 0,
    elevation: 0,
  },
});
```

Usage with conditional state:

```tsx
<View
  className="rounded-2xl bg-white p-4"
  style={isSelected ? nativeShadows.md : nativeShadows.none}
/>
```

---

## Verification Checklist

Before committing or cutting an EAS build:
1. Run `node ./scripts/audit.js <srcPath>` and confirm `0` violations.
2. Confirm no interactive components dynamically toggle `shadow-*` or declare `active:bg-*`, `active:text-*`, or `active:border-*`.
3. Restart Metro with a clean cache:
   ```bash
   npx expo start -c
   ```
4. Exercise every refactored button, tab switcher, and accordion on a native mobile client (Expo Go or Dev Client APK/IPA).
