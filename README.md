# BoardView — Hide Teacher on YouTube

An open-source Chrome Extension (Manifest V3) that hides or ghosts the lecturer in YouTube lecture videos so you can clearly see the whiteboard, blackboard, or slides behind them.

All video processing and AI person segmentation run **100% locally in your browser** using MediaPipe Selfie Segmentation (WebAssembly) and WebGL2—no video frames or data ever leave your machine.

---

## Features

- **Hide or Ghost Mode:** Set teacher visibility from `0%` (completely hidden) to `100%`, with quick presets (`Hide 0%`, `Ghost 20%`, `Faint 45%`).
- **Live Background Reconstruction:** Uses a WebGL2 temporal clean-board buffer to continuously fill in the area behind the lecturer as they move.
- **Edge Margin (`0–20 px`):** Adjust mask dilation and feathering around the person silhouette.
- **Board Refresh Speed (`5–100%`):** Control how quickly newly revealed board content updates.
- **Auto-Reset on Scene Cuts:** Automatically resets board memory on camera cuts or slide transitions.
- **YouTube Player Integration:** Adds a toggle button directly to the YouTube player controls.
- **Keyboard Shortcuts:**
  - `Alt + B` — Toggle BoardView on/off
  - `Alt + R` — Reset board memory

---

## Running Locally (Chrome / Chromium)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/vimal-singh-dev/Hide-Person-on-Youtube-BoardView.git
   cd Hide-Person-on-Youtube-BoardView
   ```
   *(No `npm install` or build step is required—MediaPipe WASM and model assets are bundled in `lib/`.)*

2. **Load the extension in Chrome:**
   - Open `chrome://extensions` in Chrome (or Edge / Brave).
   - Enable **Developer mode** (top-right toggle).
   - Click **Load unpacked**.
   - Select the cloned `Hide-Person-on-Youtube-BoardView` folder.

3. **Use on YouTube:**
   - Open any lecture video on `https://www.youtube.com/*`.
   - Click the **BoardView** icon in the Chrome toolbar (or press `Alt + B`, or click the BoardView button in the YouTube player controls) to enable it.
   - Adjust **Teacher Visibility**, **Edge Margin**, and **Board Refresh Speed** from the popup.

---

## Known Limitations

- **DRM / CORS-restricted streams:** Some YouTube streams block canvas pixel access (`Stream blocks pixel access`), which prevents WebGL2 from reading video frames.
- **Static camera assumption:** Board reconstruction works best on fixed-camera lecture recordings where the board stays in place while the presenter moves.

---

## Project Structure

```text
├── manifest.json          # Chrome Extension Manifest V3 configuration
├── content.js             # YouTube DOM integration, WebGL2 board compositor, shortcuts
├── content.css            # Overlay canvas, player button, and toast styles
├── segmenter.html         # Sandboxed extension iframe host for MediaPipe
├── segmenter.js           # MediaPipe ImageSegmenter initialization & frame worker
├── popup.html / .js / .css# Extension popup UI and settings sync
├── icons/                 # Extension icons (16, 48, 128 px)
└── lib/
    ├── mediapipe/         # Bundled @mediapipe/tasks-vision & WASM runtime
    └── models/            # Bundled selfie_segmenter.tflite model
```

---

## Contributing & Raising Issues

This project is open source and welcomes contributions from developers!

- **Found a bug or have a feature request?**
  Open an issue on GitHub: [Issues](https://github.com/vimal-singh-dev/Hide-Person-on-Youtube-BoardView/issues)
  When reporting a bug, please include:
  - Chrome version & OS
  - YouTube video URL (or type of stream)
  - Any console errors from DevTools (both the YouTube page and the `segmenter.html` iframe)

- **Submitting a Pull Request:**
  1. Fork the repository.
  2. Create a feature branch (`git checkout -b fix/my-change`).
  3. Test your changes by reloading the unpacked extension in `chrome://extensions`.
  4. Commit your changes and open a Pull Request.

---

## License

Licensed under the [MIT License](LICENSE).
