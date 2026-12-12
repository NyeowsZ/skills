---
name: nativewind-linkingcontext-audit
description: >-
  Detect, audit, and fix NativeWind v4 and react-native-css-interop runtime upgrade
  collisions that trigger fatal "Render Error: Couldn't find a LinkingContext context"
  red screens in Expo Router mobile apps. Use whenever mobile buttons crash Expo on
  click, accordion cards fail on expansion, or dynamic Tailwind classes cause
  render-time exceptions on native iOS/Android.
compatibility: Node.js 18+ / NativeWind v4+ / react-native-css-interop / Expo Router / React Navigation
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# NativeWind LinkingContext Collision Audit & Remediation (`nativewind-linkingcontext-audit`)

An authoritative diagnosis guide, automated CLI scanner, and deterministic remediation cookbook for preventing and resolving the notorious **`Render Error: Couldn't find a LinkingContext context`** crash in Expo Router applications built with NativeWind v4 (`react-native-css-interop`).

---

## When to Use This Skill

- A native mobile build (Expo Go, Dev Client, or EAS APK/IPA) crashes with `Render Error: Couldn't find a LinkingContext context` when tapping a button, toggling a tab, or expanding an accordion card.
- The exact same screen works without error on Expo Web, but throws a red screen on iOS or Android.
- Auditing a React Native + NativeWind v4 codebase before a mobile release to eliminate `react-native-css-interop` runtime upgrade triggers (`active:*`, dynamic `shadow-*`, `space-y-*` / `space-x-*`).
- Refactoring interactive NativeWind components to use native-safe `style` props, `Pressable` state callbacks, and Flexbox `gap-*`.

---

## Core Invariants & Non-Negotiable Gotchas

1. **Never use `active:*` pseudo-classes on native touchables**: `active:bg-*`, `active:text-*`, and `active:border-*` flag `state.pressable = SHOULD_UPGRADE` inside `react-native-css-interop` on press, triggering `printUpgradeWarning()`.
2. **Never conditionally interpolate `shadow-*` in `className`**: Adding or removing `shadow-sm` / `shadow-md` after initial mount forces an interop upgrade. Move dynamic shadows to React Native's `style` prop (`shadowColor`, `shadowOffset`, `shadowOpacity`, `shadowRadius`, `elevation`).
3. **Never use `space-y-*` or `space-x-*` in NativeWind v4**: Sibling combinators (`> * ~ *`) require runtime CSS interop wrapper layers. Always use standard Flexbox `gap-*`.
4. **Expo Web hides the bug**: Web delegates `:active` and `box-shadow` directly to the browser CSS engine, completely bypassing `react-native-css-interop`'s JS upgrade warning path. Always verify fixes on a native iOS/Android runtime.
5. **Clear Metro cache after remediation**: Run `npx expo start -c` after removing triggers so stale compiled interop stylesheets are evicted.

---

## 1. Anatomy of the Problem

### The Red Herring Error
When tapping a button or expanding an accordion on mobile Expo, developers see:

```text
Render Error
Couldn't find a LinkingContext context.

Call Stack:
  replace
  stringify (react-native-css-interop/dist/runtime/native/render-component.js:135)
  printUpgradeWarning (render-component.js:122)
  renderComponent (render-component.js:62)
```

### Why It Happens
1. **Dynamic Upgrades**: In NativeWind v4, styling triggers like `active:*` pseudo-classes, dynamic/conditional `shadow-*` additions, or CSS combinators (`space-y-*`) cause `react-native-css-interop` to flag a component as `SHOULD_UPGRADE` after its initial render.
2. **Diagnostic Serialization**: To output a dev warning, `printUpgradeWarning()` calls `JSON.stringify(props, replacer)` which executes `Object.entries(value)` recursively on the component props and captured React fiber context references.
3. **Throwing Context Getter**: In `@react-navigation/native` / Expo Router, `LinkingContext` initializes with an unconfigured default object whose `get options()` explicitly throws:
   ```typescript
   get options() {
     throw new Error("Couldn't find a LinkingContext context.");
   }
   ```
   `Object.entries()` forces evaluation of all object property getters, tripping this error and crashing native mobile immediately.
4. **Why Web Works but Mobile Fails**: Expo Web delegates directly to the browser CSS engine (where `:active` and box-shadow classes are native CSS), so NativeWind's JS upgrade warning engine is completely bypassed. Mobile native requires the JS thread interop engine.

---

## 2. Trigger Patterns & Antipatterns

| Antipattern | Why it breaks mobile | Safe Replacement |
|---|---|---|
| `<TouchableOpacity className="active:bg-blue-600">` | Flags `state.pressable = SHOULD_UPGRADE` on press | `<TouchableOpacity activeOpacity={0.8} className="bg-blue-600">` |
| `className={isOpen ? 'bg-white shadow-sm' : ''}` | Injects shadow & elevation after mount, triggering upgrade warning | Use inline `style={{ backgroundColor: '#fff', shadowColor: '#000', elevation: 1 }}` |
| `<View className="space-y-3.5">` | Compiles to sibling CSS combinators (`> * ~ *`), forcing interop wrapper layers | `<View className="gap-3.5">` |
| Conditional `active:text-*` / `active:border-*` | Forces component remount/upgrade on press | Use `Pressable` `({ pressed }) => ...` callback, `onPressIn`/`onPressOut`, or `activeOpacity` |

---

## Progressive Disclosure Reference Architecture

- [remediation-cookbook.md](./references/remediation-cookbook.md): Complete before/after code recipes for buttons, `Pressable` state callbacks, accordions/dynamic tabs, layout lists, reusable `StyleSheet` shadow tokens, and native verification steps.
- [scripts/audit.js](./scripts/audit.js): Zero-dependency Node.js CLI scanner that detects `ACTIVE_PSEUDO_CLASS`, `DYNAMIC_SHADOW_INTERPOLATION`, and `SPACE_SIBLING_SELECTOR` across `.tsx`, `.jsx`, `.ts`, and `.js` files.

---

## 3. Step-by-Step Workflow

```mermaid
flowchart TD
    S1["1. Run CLI Audit Scanner"] --> S2{"Violations Found?"}
    S2 -- Yes --> S3["2. Apply Remediation Cookbook Recipes"]
    S3 --> S1
    S2 -- No --> S4["3. Clear Metro Cache (npx expo start -c)"]
    S4 --> S5["4. Verify on Native iOS / Android Client"]
```

### Step 1: Run the Automated Audit Script
Run the bundled scanner against your mobile source directory (defaults to `./src` if `<srcPath>` is omitted):

```bash
node ./scripts/audit.js <srcPath>
# Example:
node ./scripts/audit.js ./src
```

The scanner exits with code `1` if any violations are detected and reports exact file paths, line numbers, rule IDs, and fixes for:
- `ACTIVE_PSEUDO_CLASS`: `active:bg-*`, `active:text-*`, `active:border-*`
- `DYNAMIC_SHADOW_INTERPOLATION`: `${...shadow-...}` inside template literals
- `SPACE_SIBLING_SELECTOR`: `space-y-*` and `space-x-*`

### Step 2: Apply Deterministic Remediation Recipes
Replace each flagged pattern using the recipes in [remediation-cookbook.md](./references/remediation-cookbook.md):
- **Touchables**: Remove `active:*` classes; use `activeOpacity` or `Pressable` `({ pressed })` styles.
- **Dynamic Shadows**: Keep static layout classes in `className` and move conditional shadow/elevation styles into `style`.
- **Sibling Spacing**: Replace `space-y-*` / `space-x-*` with `gap-*`.

### Step 3: Re-Scan & Verify on Native Mobile
1. Re-run `node ./scripts/audit.js <srcPath>` and confirm exit code `0` (`All audit checks passed`).
2. Restart Metro with a clean cache:
   ```bash
   npx expo start -c
   ```
3. Test on a native mobile client (Expo Go or Dev Client APK/IPA) by tapping action buttons, switching tabs, and opening/closing accordion cards.
