# 03 — Sharp Adaptive Icon Pipeline & `app.config.js` Raster Guard

This reference documents how to generate all required Expo / iOS / Android Adaptive Icon / Splash / Favicon raster assets from a single SVG brand mark using **`sharp`**, and how to protect `expo prebuild` and EAS Build from `.svg` icon references with a dynamic **`app.config.js`** raster guard.

---

## 1. Android Adaptive Icon Safe-Zone Geometry

Android launchers dynamically mask adaptive icons into circles, squircles, rounded squares, or teardrops. If your emblem fills the full `1024×1024` canvas, launchers will clip the outer edges.

| Layer | Canvas Size | Emblem Size | Inset Offset (`top`, `left`) | Background |
| :--- | :--- | :--- | :--- | :--- |
| **`icon.png`** (iOS / Legacy) | `1024 × 1024` | `640 × 640` (`62.5%`) | `192, 192` | Solid brand color (`alpha: 1`) |
| **`android-icon-foreground.png`** | `1024 × 1024` | `640 × 640` (`62.5%`) | `192, 192` | Transparent (`{ r: 0, g: 0, b: 0, alpha: 0 }`) |
| **`android-icon-background.png`** | `1024 × 1024` | — | — | Solid brand color (`alpha: 1`) |
| **`android-icon-monochrome.png`** | `1024 × 1024` | `640 × 640` (`62.5%`) | `192, 192` | Transparent + all-white `#FFFFFF` emblem (Android 13+ themed icons) |
| **`splash-icon.png`** | `228 × 228` | `228 × 228` | `0, 0` | Transparent |
| **`favicon.png`** | `48 × 48` | `48 × 48` | `0, 0` | Direct resize of `1024×1024` badge |

**Centering Formula**:
```text
offset = (canvasSize - emblemSize) / 2
       = (1024 - 640) / 2
       = 192 px
```
`640 / 1024 = 62.5%`, which sits safely inside Android's `66/108` (`61.1%`) – `72/108` (`66.7%`) adaptive icon safe zone.

---

## 2. Automated `sharp` SVG-to-Asset Generator (`scripts/generate-icons.js`)

Install `sharp` as a dev dependency (`npm install -D sharp`) and run `node scripts/generate-icons.js` whenever brand geometry or colors change.

```javascript
// scripts/generate-icons.js
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');

const projectRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(projectRoot, '..', '..');

const svgPath = path.join(projectRoot, 'assets', 'brand', 'logo.svg');
const primaryImagesDir = path.join(projectRoot, 'assets', 'images');
// Optional sibling app in a monorepo (e.g., light-themed companion/staff app)
const companionImagesDir = path.join(repoRoot, 'apps', 'companion-mobile', 'assets', 'images');

async function createCanvas(width, height, background, compositeInput) {
  let pipeline = sharp({
    create: { width, height, channels: 4, background },
  });
  if (compositeInput) {
    pipeline = pipeline.composite([{ input: compositeInput, top: 192, left: 192 }]);
  }
  return pipeline.png().toBuffer();
}

async function run() {
  const svgContent = fs.readFileSync(svgPath, 'utf8');

  // 640x640 transparent emblem variants (512x512 viewBox scaled cleanly)
  const darkThemeEmblemSvg = `<svg width="640" height="640" viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg">
    <!-- Replace with your brand's transparent emblem paths -->
    <rect x="112" y="112" width="288" height="288" rx="64" stroke="#FFFFFF" stroke-width="48"/>
    <rect x="192" y="192" width="128" height="128" rx="28" fill="#3B82F6"/>
  </svg>`;

  const monochromeEmblemSvg = `<svg width="640" height="640" viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg">
    <rect x="112" y="112" width="288" height="288" rx="64" stroke="#FFFFFF" stroke-width="48"/>
    <rect x="192" y="192" width="128" height="128" rx="28" fill="#FFFFFF"/>
  </svg>`;

  const lightThemeEmblemSvg = `<svg width="640" height="640" viewBox="0 0 512 512" fill="none" xmlns="http://www.w3.org/2000/svg">
    <rect x="112" y="112" width="288" height="288" rx="64" stroke="#18181B" stroke-width="48"/>
    <rect x="192" y="192" width="128" height="128" rx="28" fill="#3B82F6"/>
  </svg>`;

  const [emblemPng, monochromePng, lightEmblemPng] = await Promise.all([
    sharp(Buffer.from(darkThemeEmblemSvg)).png().toBuffer(),
    sharp(Buffer.from(monochromeEmblemSvg)).png().toBuffer(),
    sharp(Buffer.from(lightThemeEmblemSvg)).png().toBuffer(),
  ]);

  const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 };
  const DARK_BG = { r: 30, g: 30, b: 30, alpha: 1 };      // #1E1E1E
  const LIGHT_BG = { r: 244, g: 244, b: 245, alpha: 1 };  // #F4F4F5

  const logoPng1024 = await sharp(Buffer.from(svgContent)).resize(1024, 1024).png().toBuffer();
  const fullAppIcon = await createCanvas(1024, 1024, DARK_BG, emblemPng);
  const adaptiveForeground = await createCanvas(1024, 1024, TRANSPARENT, emblemPng);
  const adaptiveBackground = await createCanvas(1024, 1024, DARK_BG);
  const adaptiveMonochrome = await createCanvas(1024, 1024, TRANSPARENT, monochromePng);

  const lightAdaptiveForeground = await createCanvas(1024, 1024, TRANSPARENT, lightEmblemPng);
  const lightAdaptiveBackground = await createCanvas(1024, 1024, LIGHT_BG);

  const splashEmblem = await sharp(Buffer.from(darkThemeEmblemSvg)).resize(228, 228).png().toBuffer();
  const favicon = await sharp(logoPng1024).resize(48, 48).png().toBuffer();

  fs.mkdirSync(primaryImagesDir, { recursive: true });
  fs.writeFileSync(path.join(primaryImagesDir, 'icon.png'), fullAppIcon);
  fs.writeFileSync(path.join(primaryImagesDir, 'android-icon-foreground.png'), adaptiveForeground);
  fs.writeFileSync(path.join(primaryImagesDir, 'android-icon-background.png'), adaptiveBackground);
  fs.writeFileSync(path.join(primaryImagesDir, 'android-icon-monochrome.png'), adaptiveMonochrome);
  fs.writeFileSync(path.join(primaryImagesDir, 'splash-icon.png'), splashEmblem);
  fs.writeFileSync(path.join(primaryImagesDir, 'favicon.png'), favicon);

  // Optional monorepo fan-out (guarded so single-app repos never fail)
  if (fs.existsSync(companionImagesDir)) {
    fs.writeFileSync(path.join(companionImagesDir, 'icon.png'), fullAppIcon);
    fs.writeFileSync(path.join(companionImagesDir, 'android-icon-foreground.png'), lightAdaptiveForeground);
    fs.writeFileSync(path.join(companionImagesDir, 'android-icon-background.png'), lightAdaptiveBackground);
    fs.writeFileSync(path.join(companionImagesDir, 'android-icon-monochrome.png'), adaptiveMonochrome);
    fs.writeFileSync(path.join(companionImagesDir, 'splash-icon.png'), splashEmblem);
    fs.writeFileSync(path.join(companionImagesDir, 'favicon.png'), favicon);
  }

  console.log('Generated all icon, adaptive layer, splash, and favicon PNG assets.');
}

run().catch((err) => {
  console.error('Error generating icons:', err);
  process.exit(1);
});
```

---

## 3. Dynamic `app.config.js` Raster Icon Guard

### Why This Guard Exists
During `expo prebuild` and **EAS Build**, Expo's `@expo/image-utils` / `sharp` pipeline reads `expo.icon` to generate native Android `mipmap-*` and iOS `AppIcon.appiconset` PNGs. If `app.json` accidentally references an `.svg` file (common when sharing assets with web or design tools), prebuild fails with an unsupported image format error.

Wrapping `app.json` with a thin `app.config.js` intercepts any `.svg` icon path and maps it to the generated `1024×1024` PNG:

```javascript
// app.config.js
module.exports = ({ config }) => {
  return {
    ...config,
    // Native build toolchains (Expo prebuild, sharp, EAS Build) require raster PNG format for the app icon.
    // Map any SVG icon reference to the generated 1024x1024 PNG asset so builds succeed seamlessly.
    icon:
      config.icon && config.icon.endsWith('.svg')
        ? './assets/images/icon.png'
        : config.icon || './assets/images/icon.png',
  };
};
```

### Pairing with `app.json`

```json
{
  "expo": {
    "icon": "./assets/images/icon.png",
    "android": {
      "adaptiveIcon": {
        "foregroundImage": "./assets/images/android-icon-foreground.png",
        "backgroundImage": "./assets/images/android-icon-background.png",
        "monochromeImage": "./assets/images/android-icon-monochrome.png"
      }
    },
    "web": {
      "favicon": "./assets/images/favicon.png"
    }
  }
}
```

---

## 4. Verification Checklist

- [ ] `node scripts/generate-icons.js` exits `0` and produces all 6 PNGs in `assets/images/`.
- [ ] `icon.png`, `android-icon-foreground.png`, `android-icon-background.png`, and `android-icon-monochrome.png` are all `1024×1024` PNGs.
- [ ] `android-icon-foreground.png` and `android-icon-monochrome.png` have transparent backgrounds (`alpha: 0`) with the emblem centered at `(192, 192)`.
- [ ] `npx expo config --type public` resolves `"icon": "./assets/images/icon.png"` (never `.svg`).
- [ ] `npx expo prebuild --clean` completes without image-processing errors.
