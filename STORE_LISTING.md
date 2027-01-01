# Chrome Web Store Listing — Hugo (YouTube Board Revealer)

## Basic Metadata

- **Extension Name:** Hugo — Hide Teacher on YouTube
- **Version:** 1.1.0
- **Category:** Education
- **Language:** English
- **Homepage / Support URL:** https://github.com/vimal-singh-dev/Hide-Person-on-Youtube-BoardView
- **Privacy Policy URL:** https://github.com/vimal-singh-dev/Hide-Person-on-Youtube-BoardView/blob/main/PRIVACY.md

## Short Summary (`<= 132` characters)

```
Hide or ghost the lecturer on YouTube to see the board clearly, with clean snapshots, zoom/pan, and timestamped lecture notes.
```
*(128 characters)*

## Detailed Description

Hugo helps students see the whiteboard, chalkboard, or presentation slides clearly during YouTube lectures by hiding or ghosting the presenter in real time—100% locally in your browser.

### Key Features

- **Smart Teacher Visibility:** Automatically keeps the lecturer visible while the board/slide behind them is unseen or while they are actively writing/explaining, then smoothly hides them once all content is visible.
- **Full Hide & Ghost Mode (`0%–100%`):** Completely hide the lecturer (`0%`) with zero-artifact edge & cast-shadow suppression, or switch to translucent Ghost (`20%`) / Faint (`45%`) presets.
- **Temporal Clean-Board Reconstruction + Stationary Inpainting:** Remembers uncovered whiteboard content as the presenter moves and cleanly fills occluded regions even before the presenter steps aside.
- **Clean Board Snapshot (`Alt+S`):** Save or copy a full-resolution PNG of the unobstructed board at any moment—even while Ghost mode or Zoom is active.
- **Board Zoom & Pan (`1.0x–3.0x`):** Zoom into small equations or diagrams (`Shift + Scroll` or popup controls), drag to pan smoothly, and reset with `Alt+0` without breaking YouTube click-to-play/pause.
- **Quick Teacher Peek (`Alt+P`):** Temporarily reveal the lecturer to follow gestures or pointing without losing your accumulated clean-board memory.
- **Timestamped Lecture Notes & Bookmarks (`Alt+M`):** Save quick bookmarks and study notes per YouTube video, click any timestamp to jump straight to that moment, and export or copy clean Markdown (`.md`) study sheets.
- **100% Private & On-Device:** Powered by bundled MediaPipe WebAssembly segmentation and WebGL2 shaders. Zero external servers, zero tracking, zero ads.

## Keyboard Shortcuts

- `Alt + B` — Toggle Hugo on/off
- `Alt + R` — Reset board memory
- `Alt + S` — Save clean board PNG snapshot
- `Alt + P` — Quick Peek teacher on/off
- `Alt + 0` — Reset board zoom (`1.0x`)
- `Alt + M` — Quick timestamped bookmark

## Permission Justifications (for CWS Review)

- **`storage`:** Saves user preferences (`teacherOpacity`, `maskExpansion`, `boardUpdateSpeed`, `autoSceneReset`, `smartVisibility`, `autoPaceEnabled`, `autoPaceFastRate`), per-video timestamped lecture notes/bookmarks, local board-timeline thumbnails, and optional user-supplied AI Tutor API keys locally in `chrome.storage.local`.
- **Host permission (`https://www.youtube.com/*`):** Required to attach the WebGL2 board-reveal canvas, player toolbar buttons, and keyboard shortcuts to YouTube lecture video players.
- **Remote code:** None. All JavaScript, WebAssembly (`lib/mediapipe/wasm/*`), and TFLite model (`lib/models/selfie_segmenter.tflite`) files are bundled directly inside the extension package.
