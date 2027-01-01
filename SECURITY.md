# Security Policy & Audit Report — Hugo (YouTube Board Revealer)

## Security Architecture

- **Manifest V3 Least Privilege:** Only requests `storage` permission and `https://www.youtube.com/*` host permission.
- **Sandboxed AI Segmentation:** MediaPipe Selfie Segmentation (WASM + TFLite) runs inside a hidden extension-origin iframe (`segmenter.html`) with a strict `fetch` network guard that blocks all external network requests.
- **Strict Origin & Sender Verification:** Cross-context `postMessage` and `chrome.runtime.onMessage` handlers verify exact extension/YouTube origins, `event.source`, and `sender.id`.
- **Zero Unsafe DOM Sinks:** UI rendering uses `textContent`, `createElement`, and `replaceChildren()` instead of `innerHTML` with untrusted content.
- **Strict Data URL Allowlisting:** Canvas exports, timeline thumbnails, and AI Tutor crops are restricted to `^data:image/(png|jpeg|webp);base64,` payloads.

---

## Security Audit Summary (January 2027)

| ID | Severity | Area | Finding | Status |
|---|---|---|---|---|
| SEC-01 | High | `PRIVACY.md`, `STORE_LISTING.md`, `README.md` | Privacy policy claimed zero external requests and zero stored image blobs, omitting optional Box-to-Explain AI Tutor API calls (`generativelanguage.googleapis.com` / `api.openai.com`), `aiApiKey` local storage, and `boardTimelineByVideo` JPEG thumbnails. | **Fixed** |
| SEC-02 | Medium | `popup.js` | `renderTimelineGrid` checked `startsWith("data:image/")`, permitting `data:image/svg+xml` URLs; `dataUrlToBlob` lacked strict base64 image regex validation. | **Fixed** |
| SEC-03 | Medium | `segmenter.js` | `window.addEventListener("message")` checked `event.origin` but did not verify `event.source === window.parent` or validate `id` / `bitmap instanceof ImageBitmap`. | **Fixed** |
| SEC-04 | Medium | `content.js` | `chrome.runtime.onMessage` used `if (sender?.id && sender.id !== chrome.runtime.id)` (allowing undefined `sender.id` through); `postMessage` listener used `(event.source && ...)` instead of strict `event.source === segIframe.contentWindow`. | **Fixed** |
| SEC-05 | Low | `background.js`, `popup.js` | `isAllowedSender` used `startsWith` instead of `URL.origin`; `apiKey` lacked control-character/newline validation before HTTP header insertion; popup lacked a button to clear a saved `aiApiKey`. | **Fixed** |
| SEC-06 | Low | `popup.js`, `content.js` | `notesList.innerHTML = ""` and `timelineGrid.innerHTML = ""` replaced with `replaceChildren()`; `downloadDataUrl` fallback validated `data:image/png;base64,`. | **Fixed** |

## Reporting a Vulnerability

If you discover a security or privacy issue, please open an issue at:
https://github.com/vimal-singh-dev/Hugo-Hide-Teachers-On-Youtube/issues
