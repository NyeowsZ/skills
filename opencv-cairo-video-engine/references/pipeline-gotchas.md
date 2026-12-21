# Pipeline Gotchas & Technical References

## 1. Byte Order & Color Space Conversions

| Library / Stage | Memory Layout | Conversion Required |
|---|---|---|
| `pycairo` (`FORMAT_ARGB32`, LE x86-64) | `BGRA` (`uint8`) | Slice `[:, :, [2, 1, 0, 3]].copy()` to get `RGBA` |
| `Pillow` (`Image.fromarray`) | `RGB` / `RGBA` (`uint8`) | Native match after Cairo swap |
| `cv2` (`cv2.imwrite` / `cv2.imread`) | `BGR` (`uint8`) | Convert via `cv2.cvtColor(arr, cv2.COLOR_RGB2BGR)` when writing PNG/JPEG |
| `cv2` (`cv2.GaussianBlur`, `cv2.resize`) | Channel-agnostic | Safe directly on `RGB` `float32` arrays |
| `ffmpeg` (`-f rawvideo -pix_fmt rgb24`) | `RGB` (`uint8`) | Cast `np.clip(canvas, 0, 255).astype(np.uint8).tobytes()` |

## 2. Audio Buffer Safety Checklist

- Always guard fractional exponents on trig envelopes: `np.maximum(0.0, np.sin(np.pi * tt)) ** p`.
- Assert `np.isfinite(stereo).all()` and `peak > 0.01` before int16 conversion.
- Normalize to `0.85 - 0.88` peak before scaling by `32767.0` to prevent AAC encoder clipping.
- Always pass `-c:v copy` when muxing audio onto an already-encoded H.264 stream.

## 3. Performance Notes (CPU-Only Linux x86-64)

- Compute smooth low-frequency background fields on a downscaled grid (e.g., `160x90`) and upscale with `cv2.resize(..., interpolation=cv2.INTER_CUBIC)` to avoid per-pixel full-resolution trig/exp loops.
- Precompute static coordinate masks, rounded-rectangle masks, and vignette arrays once outside the frame loop.
- Use `sigmaX`/`sigmaY` with kernel `(0, 0)` in `cv2.GaussianBlur` so OpenCV selects the minimum odd kernel size automatically.
- Rough throughput on a 4-vCPU container at `1280x720`, `30 fps`: `~10-16 fps` including rawvideo piping to `libx264` (`-crf 17`).

## 4. Font Glyph Checks

`NotoSans-Bold.ttf` and `NotoSans-Regular.ttf` omit certain Unicode symbols (including arrows like `→`). Render arrows and geometric symbols as vector paths in `pycairo` or `ImageDraw.line` instead of relying on font fallback.
