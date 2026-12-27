# Privacy Policy — Hugo (YouTube Board Revealer)

**Last updated:** December 2026  
**Publisher:** vimal-singh-dev  
**Source Repository:** https://github.com/vimal-singh-dev/Hide-Person-on-Youtube-BoardView

## Summary

Hugo runs **100% locally on your device**. It does not collect, transmit, sell, or share any personal data, browsing history, video frames, audio, or lecture notes.

## Data Processing & AI Segmentation

- **On-Device Processing Only:** Video frame segmentation (MediaPipe Selfie Segmentation WASM + TFLite model bundled in `lib/`) and clean-board compositing (WebGL2) execute exclusively inside your local browser session.
- **Zero External Network Requests:** The extension makes no external API calls, telemetry pings, analytics requests, or remote model fetches.

## Local Storage (`chrome.storage.local`)

Hugo uses Chrome's `storage` permission solely to persist your preferences and study notes locally on your device:

- **Extension Settings:** `enabled`, `teacherOpacity`, `maskExpansion`, `boardUpdateSpeed`, and `autoSceneReset`.
- **Student Lecture Notes (`lectureNotesByVideo`):** Timestamped text notes and quick bookmarks you create per YouTube video ID (bounded locally to the most recent 50 videos, up to 100 items per video, and max 1,000 characters per note). No screenshots or image blobs are stored in browser storage.

You can clear all stored data at any time by clearing extension storage or uninstalling the extension.

## Permissions Justification

- `storage`: Stores user preferences and per-video timestamped lecture notes locally in `chrome.storage.local`.
- `https://www.youtube.com/*`: Injects the WebGL2 board-reveal overlay, player bar controls, and keyboard shortcuts on YouTube video pages.

## Contact

For privacy questions or bug reports, please open an issue on GitHub:  
https://github.com/vimal-singh-dev/Hide-Person-on-Youtube-BoardView/issues
