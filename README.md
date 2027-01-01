# Hugo — Hide Teacher on YouTube

An open-source Chrome Extension (Manifest V3) that hides or ghosts the lecturer in YouTube lecture videos so you can clearly read the whiteboard, chalkboard, or slides behind them—plus built-in student tools for clean board snapshots, zoom/pan, quick peek, and timestamped lecture notes.

All AI person segmentation and WebGL2 compositing run **100% locally in your browser** using bundled MediaPipe Selfie Segmentation (WebAssembly) and WebGL2. No video frames, notes, or data ever leave your machine.

---

## Features

### Board Reveal & Performance (`v1.1.0`)
- **Smart Teacher Visibility:** Automatically keeps the teacher visible while the board/slide behind them has not yet been seen or while they are actively writing/explaining, then smoothly hides them once all content is visible (and re-evaluates automatically on slide transitions).
- **Zero-Artifact Full Hide (`0%`) & Ghost Mode (`1%–100%`):** Completely hides the presenter with multi-channel `RGB8` mask packing (`m_dilated`, `m_soft`, `m_wide`), frame-paired clean-board updates, cast-shadow suppression, and multi-scale GPU inpainting for stationary frames.
- **Fast & Memory-Bounded:** Separable `O(W*H)` monotonic-deque dilation and box blur with zero per-frame buffer allocations, adaptive segmentation throttling, paused-frame GPU upload skipping, and full WebGL2 + MediaPipe lifecycle teardown when idle or off video routes.
- **Edge Margin (`0–20 px`) & Board Refresh Speed (`5–100%`):** Fine-tune mask coverage and how quickly newly written board content appears.
- **Auto-Reset on Scene Cuts:** Automatically detects camera cuts or slide transitions and resets board memory.

### Student Lecture Tools
- **Clean Board Snapshot (`Alt+S` / Player Camera Button / Popup):** Captures and saves (or copies to clipboard) a full-resolution PNG of the unobstructed board—always forcing Full Hide (`0%`) and `1.0x` framing regardless of current Ghost/Zoom state.
- **Board Zoom & Pan (`1.0x–3.0x`, `Alt+0` reset):** Zoom in via popup buttons or `Shift + Mouse Wheel` and drag to pan (`> 5px` drag threshold preserves YouTube's click-to-play/pause and double-click fullscreen).
- **Quick Teacher Peek (`Alt+P`):** Instantly reveal the presenter to watch hand gestures without wiping clean-board memory.
- **Smart Auto-Pace:** Optionally speeds up playback during silent writing segments and returns to normal speed when the lecturer speaks.
- **Visual Board Timeline & Box-to-Explain (`Alt+E`):** Browse captured board states in the Timeline tab to jump to key moments, or drag a box on any board region to explain it step-by-step using your own optional Gemini or OpenAI API key.
- **Timestamped Lecture Notes & Bookmarks (`Alt+M` / Popup `Notes` tab):** Add notes or quick bookmarks tied to exact video timestamps, click any item to seek directly to that moment, and export/copy clean Markdown (`.md`) study notes.

---

## Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Alt + B` | Toggle Hugo on/off |
| `Alt + R` | Reset board memory |
| `Alt + S` | Save clean board PNG snapshot |
| `Alt + P` | Quick Peek teacher toggle |
| `Alt + E` | Box-to-Explain board region |
| `Alt + 0` | Reset board zoom (`1.0x`) |
| `Alt + M` | Save quick timestamped bookmark |

---

## Running Locally (Chrome / Chromium)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/vimal-singh-dev/Hide-Person-on-Youtube-BoardView.git
   cd Hide-Person-on-Youtube-BoardView
   ```
   *(No `npm install` is required—MediaPipe WASM and model assets are bundled in `lib/`.)*

2. **Load unpacked in Chrome:**
   - Open `chrome://extensions` in Chrome (or Edge / Brave).
   - Enable **Developer mode** (top-right toggle).
   - Click **Load unpacked** and select the cloned folder.

3. **Use on YouTube:**
   - Open any lecture on `https://www.youtube.com/watch?v=...`, `/live/...`, or `/shorts/...`.
   - Click the **Hugo** icon in the toolbar (or press `Alt + B`, or click the board icon in the YouTube player bar).

---

## Packaging & Automated Tests

Requires **Node.js 20+** (for unit tests and packaging) and **Python 3.11+** with `pillow`, `numpy`, and `websocket-client` (for the real-Chrome E2E suite).

- **Build & verify Chrome Web Store `.zip` package** (`dist/hugo-extension-v1.1.0.zip`):
  ```bash
  node scripts/package.mjs --verify
  ```
- **Run Node unit & manifest tests:**
  ```bash
  node --test tests/unit/*.test.mjs
  ```
- **Run headless Chrome WebGL2 + MediaPipe E2E suite:**
  ```bash
  python tests/e2e/run_e2e.py
  ```

---

## Known Limitations

- **DRM / CORS-restricted streams:** Some protected YouTube streams block canvas pixel access (`Stream blocks pixel access`), preventing WebGL2 frame reads.
- **Static camera assumption:** Temporal board reconstruction works best on fixed-camera whiteboard/slide lectures.

---

## Project Structure

```text
├── manifest.json            # Chrome Extension Manifest V3 configuration
├── background.js            # Service worker for optional Box-to-Explain AI Tutor requests
├── content.js / .css        # YouTube player integration, WebGL2 shaders, smart visibility, zoom/pan
├── segmenter.html / .js     # Sandboxed iframe running MediaPipe ImageSegmenter (external fetch blocked)
├── popup.html / .js / .css  # Tabbed Controls, Notes, and Timeline popup UI
├── shared/
│   ├── mask-utils.js        # O(W*H) separable dilation, blur, RGB8 mask packing, smart visibility
│   └── lecture-utils.js     # URL parsing, bounded note CRUD, Markdown export, zoom/pan math
├── icons/                   # Extension icons (16, 48, 128 px)
├── lib/                     # Bundled MediaPipe Tasks Vision WASM & selfie_segmenter.tflite
├── scripts/package.mjs      # Zero-dependency PKZIP builder & verifier
├── tests/                   # Unit & real-Chrome E2E pixel/perf tests
├── PRIVACY.md               # Chrome Web Store privacy policy
├── SECURITY.md              # Security architecture & audit report
└── STORE_LISTING.md         # Chrome Web Store submission metadata
```

---

## Contributing & Issues

- **Bug reports & feature requests:** [GitHub Issues](https://github.com/vimal-singh-dev/Hide-Person-on-Youtube-BoardView/issues)
- **Privacy Policy:** See [PRIVACY.md](PRIVACY.md)
- **Security Policy & Audit:** See [SECURITY.md](SECURITY.md)
- **License:** [MIT License](LICENSE)
