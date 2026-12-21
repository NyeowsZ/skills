---
name: opencv-cairo-video-engine
description: >-
  Technical specification for headless, zero-browser programmatic video rendering
  using Python (pycairo, Pillow, OpenCV/cv2, NumPy) piped directly to FFmpeg, with
  pure NumPy WAV synthesis and AAC muxing. Use when scaffolding or debugging local
  MP4/PNG rendering pipelines in environments without headless Chromium or when
  Remotion, Revideo, HyperFrames, or Motion Canvas cannot run localhost servers.
compatibility: Linux x86-64 / Python 3.10+ / pycairo / Pillow 11+ / opencv-python / numpy / ffmpeg / ffprobe
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# OpenCV + Cairo + Pillow + FFmpeg Video Engine

Technical specification for zero-browser programmatic video rendering and audio muxing using preinstalled Python imaging libraries piped to `ffmpeg`.

## When to Use

- Scaffolding a programmatic video rendering script that must run without headless Chromium or a local HTTP server.
- Piping raw `rgb24` frames from Python into `ffmpeg` to produce H.264/AAC MP4 files.
- Combining `pycairo` vector surfaces, `Pillow` text rasterization, and `cv2` per-region blur/compositing in one frame loop.
- Synthesizing stereo PCM WAV audio in `NumPy` and muxing it onto a rendered video stream.
- Diagnosing channel-order swaps, missing font glyphs, `NaN` audio envelopes, or FFmpeg pipe deadlocks.

## Runtime Stack & Verification

Verify required modules and CLI binaries before scaffolding:

```bash
python3 - << 'EOF'
for mod in ["cairo", "PIL", "cv2", "numpy", "scipy"]:
    __import__(mod)
    print(f"OK: {mod}")
EOF
which ffmpeg ffprobe
```

Common system font paths on Debian/Ubuntu Linux:

- `/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf`
- `/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf`
- `/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf`
- `/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf`

Check browser-based renderers separately: in restricted sandboxes, headless Chromium may block `http://localhost` with `net::ERR_BLOCKED_BY_ADMINISTRATOR`. This stack avoids browser processes, sockets, and HTTP servers entirely.

## Frame Pipeline Specification

1. **Resolution & Timing:** Define integer constants `W`, `H`, `FPS`, and `FRAMES = int(FPS * DUR)`. Compute time as `sec = f / FPS` for deterministic frame evaluation.
2. **Vector Layer (`pycairo`):** Create `cairo.ImageSurface(cairo.FORMAT_ARGB32, W, H)` and `cairo.Context(surf)`. Convert the little-endian `BGRA` buffer to `RGBA` before passing to `Pillow` or `NumPy`:

```python
import numpy as np
from PIL import Image

def cairo_to_rgba(surface, w, h):
    arr = np.frombuffer(surface.get_data(), dtype=np.uint8).reshape((h, w, 4))
    return arr[:, :, [2, 1, 0, 3]].copy()  # ARGB32 (LE BGRA) -> RGBA
```

3. **Typography Layer (`Pillow`):** Render text on `RGBA` images with `ImageDraw.Draw` and `ImageFont.truetype`. Measure horizontal extents with `draw.textbbox((0, 0), text, font=font)` before positioning.
4. **Pixel Compositing (`NumPy` + `OpenCV`):** Operate in `float32` in `[0.0, 255.0]` during blending, blur, and alpha compositing, then clip and cast to `uint8` once per frame right before writing to FFmpeg stdin.
5. **Backdrop Blur Helper (`cv2`):** Crop the active ROI `[y0:y1, x0:x1]`, apply `cv2.GaussianBlur(crop, (0, 0), sigmaX=sigma, sigmaY=sigma)`, and blend back using a normalized `[0.0, 1.0]` `float32` alpha mask. Always clamp ROI indices to `[0, W]` and `[0, H]` before slicing.
6. **FFmpeg Rawvideo Pipe:** Encode `rgb24` stdin directly to H.264 `yuv420p` for universal playback compatibility:

```python
import subprocess

ff = subprocess.Popen(
    [
        "ffmpeg", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{W}x{H}", "-r", str(FPS),
        "-i", "pipe:0",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "17",
        tmp_mp4,
    ],
    stdin=subprocess.PIPE,
    stderr=subprocess.PIPE,
)
for frame_u8 in frames:  # shape (H, W, 3), dtype uint8, RGB order
    ff.stdin.write(frame_u8.tobytes())
ff.stdin.close()
stderr = ff.stderr.read().decode("utf-8", errors="replace")
if ff.wait() != 0:
    raise RuntimeError(stderr)
```

## Audio Synthesis & Muxing Specification

Synthesize stereo `44100 Hz`, 16-bit PCM WAV via `NumPy` and `wave`, validate finiteness, normalize peak headroom below `1.0`, and mux with `-c:v copy` so video is never re-encoded:

```python
import wave
import subprocess
import numpy as np

SR = 44100
stereo = np.stack([mix_l, mix_r], axis=1).astype(np.float32)
peak = float(np.max(np.abs(stereo)))
assert np.isfinite(stereo).all() and peak > 0.01, f"invalid audio buffer: peak={peak}"
stereo = (stereo / peak) * 0.86

with wave.open(wav_path, "wb") as wf:
    wf.setnchannels(2)
    wf.setsampwidth(2)
    wf.setframerate(SR)
    wf.writeframes((stereo * 32767.0).astype(np.int16).tobytes())

res = subprocess.run(
    [
        "ffmpeg", "-y",
        "-i", tmp_mp4,
        "-i", wav_path,
        "-c:v", "copy",
        "-c:a", "aac", "-b:a", "192k",
        "-shortest",
        out_mp4,
    ],
    capture_output=True,
    text=True,
)
if res.returncode != 0:
    raise RuntimeError(res.stderr)
```

## Output Verification

Verify container streams, dimensions, duration, and sample rate with `ffprobe`:

```bash
ffprobe -v error -show_entries stream=codec_type,codec_name,width,height,nb_frames,duration,sample_rate,channels -of default=noprint_wrappers=1 out.mp4
```

Also export representative still PNG frames (`cv2.imwrite(path, cv2.cvtColor(frame_u8, cv2.COLOR_RGB2BGR))`) to inspect clipping, glyph rendering, and alpha boundaries before finalizing.

## Gotchas

See `references/pipeline-gotchas.md` for full details. Key failure modes:

- **Cairo channel swap:** `cairo.FORMAT_ARGB32` stores little-endian `BGRA` bytes in memory; omitting `[2, 1, 0, 3]` swaps red and blue.
- **OpenCV BGR vs. RGB:** `cv2.imwrite` expects `BGR`, whereas FFmpeg `-pix_fmt rgb24` and Pillow expect `RGB`.
- **Negative base in `np.power`:** `np.sin(np.pi * 1.0)` evaluates to `-1.2e-16`, so `np.sin(np.pi * t) ** 1.8` produces `NaN` that poisons peak normalization. Always clamp with `np.maximum(0.0, np.sin(...)) ** p`.
- **Missing Unicode glyphs:** `NotoSans-Bold.ttf` lacks some arrow/symbol glyphs (such as `→`) and draws a tofu box (`▯`). Verify glyphs or draw simple geometric marks in `cairo`/`Pillow`.
- **FFmpeg stderr pipe deadlock:** Read `ff.stderr` only after closing `ff.stdin` (or drain it in a background thread) so FFmpeg does not block on a full stderr buffer.
