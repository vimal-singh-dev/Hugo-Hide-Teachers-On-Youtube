# Privacy Policy — Hugo (YouTube Board Revealer)

**Last updated:** January 2027  
**Publisher:** vimal-singh-dev  
**Source Repository:** https://github.com/vimal-singh-dev/Hugo-Hide-Teachers-On-Youtube

## Summary

Hugo runs **100% locally on your device** for all core board-reveal, smart visibility, auto-pace, timeline, and note-taking features. It does not collect, sell, or transmit analytics, telemetry, or browsing history.

## Data Processing & AI Segmentation

- **On-Device Processing Only:** Video frame segmentation (MediaPipe Selfie Segmentation WASM + TFLite model bundled in `lib/`), Smart Teacher Visibility analysis, Smart Auto-Pace audio silence detection, and clean-board WebGL2 compositing execute exclusively inside your local browser session.
- **Sandboxed Segmentation:** The segmentation iframe blocks all external network requests (`segmenter.js`).
- **Optional Box-to-Explain AI Tutor:** If you choose to paste your own Gemini or OpenAI API key in the Timeline tab and click **Explain with AI** on a cropped board selection, only that cropped PNG image and your prompt are sent directly from the extension's background service worker to your chosen provider (`https://generativelanguage.googleapis.com` or `https://api.openai.com`). If you do not configure an API key or use this button, **zero external network requests are ever made**.

## Local Storage (`chrome.storage.local`)

Hugo uses Chrome's `storage` permission solely to persist your preferences and study data locally on your device:

- **Extension Settings:** `enabled`, `teacherOpacity`, `maskExpansion`, `boardUpdateSpeed`, `autoSceneReset`, `smartVisibility`, `autoPaceEnabled`, and `autoPaceFastRate`.
- **Student Lecture Notes (`lectureNotesByVideo`):** Timestamped text notes and quick bookmarks you create per YouTube video ID (bounded locally to the most recent 50 videos, up to 100 items per video, and max 1,000 characters per note).
- **Visual Board Timeline (`boardTimelineByVideo`):** Low-resolution (`160×90`) JPEG board-state thumbnails captured locally (bounded to the most recent 8 videos and 24 entries per video).
- **Optional AI Tutor Credentials (`aiProvider`, `aiApiKey`):** Stored locally only if you enter a key, and removable at any time via the **Clear** button in the Timeline tab.

You can clear all stored data at any time by clearing extension storage or uninstalling the extension.

## Permissions Justification

- `storage`: Stores user preferences and per-video timestamped lecture notes locally in `chrome.storage.local`.
- `https://www.youtube.com/*`: Injects the WebGL2 board-reveal overlay, player bar controls, and keyboard shortcuts on YouTube video pages.

## Contact

For privacy questions or bug reports, please open an issue on GitHub:  
https://github.com/vimal-singh-dev/Hide-Person-on-Youtube-BoardView/issues
