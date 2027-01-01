"""
Real-Chrome E2E, Pixel, Segmentation, Latency, Memory & Error Harness for Hugo.

Usage:
  python tests/e2e/run_e2e.py              # Full R1 + R2 + R3 strict E2E suite
  python tests/e2e/run_e2e.py --r1-r2-only # Run R1 + R2 checks only (skip R3)
  python tests/e2e/run_e2e.py --baseline   # Diagnostic mode (logs failures, exits 0)
"""

import argparse
import base64
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image
import websocket

REPO_ROOT = Path(__file__).resolve().parents[2]
ARTIFACTS_DIR = REPO_ROOT / "tests" / "artifacts"
FIXTURE_WEBM = ARTIFACTS_DIR / "lecture_fixture.webm"
FIXTURE_META = ARTIFACTS_DIR / "lecture_fixture.json"
CLEAN_BOARD_PNG = ARTIFACTS_DIR / "clean_board.png"
SPRITE_ALPHA_PNG = ARTIFACTS_DIR / "sprite_alpha.png"
SHADOW_ALPHA_PNG = ARTIFACTS_DIR / "shadow_alpha.png"
TOAST_GUARD_Y = 60  # Top toast (#yt-boardview-toast) occupies y < 56; lecturer & shadow sit at y >= 68
TRAY_GUARD_Y = 322  # Excludes .ytp-chrome-bottom (y=324..360, incl. .ytp-boardview-btn) & whiteboard tray

# Exact M3 Popup selectors (popup.html)
POPUP_SELECTORS = {
    "controls_tab_btn": "#tabControlsBtn",
    "notes_tab_btn": "#tabNotesBtn",
    "controls_panel": "#controlsTab",
    "notes_panel": "#notesTab",
    "status_text": "#statusText",
    "capture_board_btn": "#captureBoardBtn",
    "copy_board_btn": "#copyBoardBtn",
    "zoom_out_btn": "#zoomOutBtn",
    "zoom_value": "#zoomValue",
    "zoom_in_btn": "#zoomInBtn",
    "zoom_reset_btn": "#zoomResetBtn",
    "peek_btn": "#peekBtn",
    "controls_feedback": "#controlsFeedback",
    "notes_video_title": "#notesVideoTitle",
    "notes_live_time": "#notesLiveTime",
    "note_input": "#noteInput",
    "add_note_btn": "#addNoteBtn",
    "quick_bookmark_btn": "#quickBookmarkBtn",
    "notes_list": "#notesList",
    "export_md_btn": "#exportMdBtn",
    "copy_md_btn": "#copyMdBtn",
    "notes_feedback": "#notesFeedback",
}


def find_chrome() -> str:
    candidates = [
        os.path.expandvars(r"%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe"),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
    ]
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    raise RuntimeError("Chrome/Edge binary not found")


def build_mock_youtube_html(video_url: str) -> str:
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>MIT 18.06 Mock Lecture - YouTube</title>
  <style>
    html, body {{
      margin: 0; padding: 0; background: #0f0f0f; color: #fff;
      font-family: Arial, sans-serif;
    }}
    #movie_player {{
      position: relative;
      width: 640px;
      height: 360px;
      background: #000;
      overflow: hidden;
    }}
    .html5-video-container {{
      position: relative;
      width: 640px;
      height: 360px;
    }}
    video.html5-main-video {{
      position: absolute;
      left: 0;
      top: 0;
      width: 640px;
      height: 360px;
      display: block;
      object-fit: fill;
    }}
    .ytp-chrome-bottom {{
      position: absolute;
      left: 0; right: 0; bottom: 0;
      height: 36px;
      display: flex;
      justify-content: flex-end;
      align-items: center;
      padding: 0 8px;
      z-index: 30;
      pointer-events: auto;
    }}
    .ytp-right-controls {{
      display: flex;
      align-items: center;
      gap: 4px;
    }}
    .ytp-button {{
      background: transparent;
      border: 0;
      color: #fff;
      width: 36px;
      height: 36px;
      cursor: pointer;
    }}
    h1.title {{
      font-size: 16px;
      margin: 12px;
    }}
  </style>
</head>
<body>
  <div id="movie_player">
    <div class="html5-video-container">
      <video class="html5-main-video" crossorigin="anonymous" muted playsinline preload="auto"
             width="640" height="360" src="{video_url}"></video>
    </div>
    <div class="ytp-chrome-bottom">
      <div class="ytp-right-controls"></div>
    </div>
  </div>
  <div id="above-the-fold">
    <h1 class="title"><yt-formatted-string>Linear Algebra Lecture 1 - Eigenvalues</yt-formatted-string></h1>
  </div>
  <script>
    window.__hugoTestStats = {{
      segReadyCount: 0,
      segErrorMessages: [],
      maskResultCount: 0,
      lastMaskId: 0,
      maxMaskConf: 0,
      lastMaskMax: 0,
      maskTimes: [],
      maskRecvTimestamps: [],
      lastMaskRecvTs: 0,
      videoClicks: 0,
      renderedFrames: 0,
    }};
    window.addEventListener("message", (ev) => {{
      const d = ev.data;
      if (!d || typeof d !== "object") return;
      if (d.type === "SEGMENTER_READY") {{
        window.__hugoTestStats.segReadyCount++;
      }} else if (d.type === "SEGMENTER_ERROR") {{
        window.__hugoTestStats.segErrorMessages.push(d.message || "unknown");
      }} else if (d.type === "MASK_RESULT" && d.mask) {{
        const s = window.__hugoTestStats;
        s.maskResultCount++;
        s.lastMaskId = d.id || 0;
        let mx = 0;
        const arr = d.mask;
        for (let i = 0; i < arr.length; i++) {{
          if (arr[i] > mx) mx = arr[i];
        }}
        const conf = mx / 255.0;
        s.lastMaskMax = conf;
        if (conf > s.maxMaskConf) s.maxMaskConf = conf;
        const now = performance.now();
        if (s.lastMaskRecvTs > 0) {{
          s.maskTimes.push(now - s.lastMaskRecvTs);
        }}
        s.lastMaskRecvTs = now;
        s.maskRecvTimestamps.push(now);
      }}
    }});
    const vid = document.querySelector("video.html5-main-video");
    const player = document.getElementById("movie_player");
    player.addEventListener("click", (e) => {{
      if (e.target.closest && e.target.closest(".ytp-chrome-bottom")) return;
      window.__hugoTestStats.videoClicks++;
      if (vid.paused) vid.play(); else vid.pause();
    }});
  </script>
</body>
</html>"""


class CDPClient:
    """Minimal synchronous CDP WebSocket client supporting flattened Target sessions."""

    def __init__(self, ws_url: str, video_bytes: bytes = b"", target_url: str = ""):
        self.ws = websocket.create_connection(ws_url, timeout=30)
        self.ws.settimeout(0.2)
        self.next_id = 1
        self.responses: dict[int, dict] = {}
        self.events: list[dict] = []
        self.console_errors: list[dict] = []
        self.runtime_exceptions: list[dict] = []
        self.target_url: str = target_url
        self.attached_sessions: dict[str, str] = {}  # sessionId -> url
        self.target_to_session: dict[str, str] = {}  # targetId -> sessionId
        self.network_enabled_sessions: set[str] = set()
        self.observed_extension_targets: set[str] = set()
        if target_url.startswith("chrome-extension://"):
            self.observed_extension_targets.add(target_url)
        self.extension_external_requests: list[dict] = []
        self.extension_network_failures: list[dict] = []
        self.extension_http_errors: list[dict] = []
        self.extension_logs: list[dict] = []
        self._ext_req_map: dict[tuple[str | None, str], dict] = {}
        self.fetch_mock_html: str | None = None
        self.video_bytes: bytes = video_bytes

    def merge_from(self, other: "CDPClient"):
        self.console_errors.extend(other.console_errors)
        self.runtime_exceptions.extend(other.runtime_exceptions)
        self.observed_extension_targets.update(other.observed_extension_targets)
        self.extension_external_requests.extend(other.extension_external_requests)
        self.extension_network_failures.extend(other.extension_network_failures)
        self.extension_http_errors.extend(other.extension_http_errors)
        self.extension_logs.extend(other.extension_logs)

    def _resolve_target_url(self, session_id: str | None) -> str:
        if session_id is None:
            return self.target_url or "page"
        return self.attached_sessions.get(session_id, "page")

    def _maybe_enable_extension_network(self, sid: str, url: str):
        if url.startswith("chrome-extension://"):
            self.observed_extension_targets.add(url)
            if sid not in self.network_enabled_sessions:
                self.network_enabled_sessions.add(sid)
                self.send_async("Network.enable", {}, session_id=sid)

    def close(self):
        try:
            self.ws.close()
        except Exception:
            pass

    def _handle_event(self, msg: dict):
        method = msg.get("method")
        params = msg.get("params", {})
        session_id = msg.get("sessionId")
        self.events.append(msg)

        if method == "Target.attachedToTarget":
            sid = params.get("sessionId")
            tinfo = params.get("targetInfo", {})
            tid = tinfo.get("targetId")
            url = tinfo.get("url", "")
            if sid:
                self.attached_sessions[sid] = url
                if tid:
                    self.target_to_session[tid] = sid
                self.send_async("Runtime.enable", {}, session_id=sid)
                self.send_async("Log.enable", {}, session_id=sid)
                self._maybe_enable_extension_network(sid, url)
        elif method == "Target.targetInfoChanged":
            tinfo = params.get("targetInfo", {})
            tid = tinfo.get("targetId")
            url = tinfo.get("url", "")
            sid = self.target_to_session.get(tid) if tid else None
            if sid and url:
                self.attached_sessions[sid] = url
                self._maybe_enable_extension_network(sid, url)
        elif method == "Target.detachedFromTarget":
            sid = params.get("sessionId")
            if sid and sid in self.attached_sessions:
                del self.attached_sessions[sid]
            if sid:
                self.network_enabled_sessions.discard(sid)
        elif method == "Runtime.exceptionThrown":
            ex = params.get("exceptionDetails", {})
            self.runtime_exceptions.append(
                {
                    "target": self._resolve_target_url(session_id),
                    "text": ex.get("text", ""),
                    "description": ex.get("exception", {}).get("description", ""),
                }
            )
        elif method == "Runtime.consoleAPICalled":
            target_url = self._resolve_target_url(session_id)
            args = [
                a.get("value") if a.get("value") is not None else (a.get("description") or "")
                for a in params.get("args", [])
            ]
            if target_url.startswith("chrome-extension://"):
                self.extension_logs.append(
                    {
                        "target": target_url,
                        "type": params.get("type", ""),
                        "text": " ".join(str(x) for x in args),
                    }
                )
            if params.get("type") == "error":
                self.console_errors.append(
                    {
                        "target": target_url,
                        "args": args,
                    }
                )
        elif method == "Log.entryAdded":
            target_url = self._resolve_target_url(session_id)
            entry = params.get("entry", {})
            if target_url.startswith("chrome-extension://"):
                self.extension_logs.append(
                    {
                        "target": target_url,
                        "type": entry.get("level", ""),
                        "text": f"{entry.get('text', '')} {entry.get('url', '')}".strip(),
                    }
                )
            if entry.get("level") == "error":
                self.console_errors.append(
                    {
                        "target": target_url,
                        "args": [entry.get("text", ""), entry.get("url", "")],
                    }
                )
        elif method == "Network.requestWillBeSent":
            target_url = self._resolve_target_url(session_id)
            if target_url.startswith("chrome-extension://"):
                req_id = params.get("requestId", "")
                req = params.get("request", {})
                url = req.get("url", "")
                method_name = req.get("method", "")
                req_type = params.get("type", "")
                self._ext_req_map[(session_id, req_id)] = {
                    "url": url,
                    "method": method_name,
                    "target": target_url,
                    "type": req_type,
                }
                url_l = url.lower()
                is_http = url_l.startswith("http://") or url_l.startswith("https://")
                is_local = bool(re.match(r"^https?://(127\.0\.0\.1|localhost)(:|/|$)", url_l))
                if is_http and not is_local:
                    self.extension_external_requests.append(
                        {
                            "target": target_url,
                            "url": url,
                            "method": method_name,
                            "type": req_type,
                        }
                    )
        elif method == "Network.responseReceived":
            target_url = self._resolve_target_url(session_id)
            if target_url.startswith("chrome-extension://"):
                req_id = params.get("requestId", "")
                resp = params.get("response", {})
                req_info = self._ext_req_map.get((session_id, req_id), {})
                resp_url = resp.get("url") or req_info.get("url", "")
                status = int(resp.get("status", 0) or 0)
                if status >= 400:
                    self.extension_http_errors.append(
                        {
                            "target": target_url,
                            "url": resp_url,
                            "status": status,
                            "statusText": resp.get("statusText", ""),
                            "type": params.get("type", ""),
                        }
                    )
        elif method == "Network.loadingFailed":
            target_url = self._resolve_target_url(session_id)
            if target_url.startswith("chrome-extension://"):
                req_id = params.get("requestId", "")
                req_info = self._ext_req_map.get((session_id, req_id), {})
                self.extension_network_failures.append(
                    {
                        "target": target_url,
                        "url": req_info.get("url", ""),
                        "errorText": params.get("errorText", ""),
                        "blockedReason": params.get("blockedReason", ""),
                        "canceled": bool(params.get("canceled", False)),
                        "type": params.get("type", ""),
                    }
                )
        elif method == "Fetch.requestPaused" and self.fetch_mock_html is not None:
            req_id = params["requestId"]
            req = params.get("request", {})
            url = req.get("url", "")
            if url.startswith("https://www.youtube.com/watch"):
                b64 = base64.b64encode(self.fetch_mock_html.encode("utf-8")).decode("ascii")
                self.send_async(
                    "Fetch.fulfillRequest",
                    {
                        "requestId": req_id,
                        "responseCode": 200,
                        "responseHeaders": [
                            {"name": "Content-Type", "value": "text/html; charset=utf-8"},
                            {"name": "Cache-Control", "value": "no-store"},
                        ],
                        "body": b64,
                    },
                    session_id=session_id,
                )
            elif url.startswith("https://www.youtube.com/hugo_fixture.webm"):
                data = self.video_bytes
                total = len(data)
                hdrs = {k.lower(): v for k, v in req.get("headers", {}).items()}
                range_hdr = hdrs.get("range", "")
                if range_hdr:
                    m = re.match(r"bytes=(\d+)-(\d*)", range_hdr)
                    start = int(m.group(1)) if m else 0
                    end = int(m.group(2)) if (m and m.group(2)) else total - 1
                    end = min(end, total - 1)
                    chunk = data[start : end + 1]
                    b64 = base64.b64encode(chunk).decode("ascii")
                    self.send_async(
                        "Fetch.fulfillRequest",
                        {
                            "requestId": req_id,
                            "responseCode": 206,
                            "responseHeaders": [
                                {"name": "Content-Type", "value": "video/webm"},
                                {"name": "Accept-Ranges", "value": "bytes"},
                                {"name": "Content-Range", "value": f"bytes {start}-{end}/{total}"},
                                {"name": "Content-Length", "value": str(len(chunk))},
                            ],
                            "body": b64,
                        },
                        session_id=session_id,
                    )
                else:
                    b64 = base64.b64encode(data).decode("ascii")
                    self.send_async(
                        "Fetch.fulfillRequest",
                        {
                            "requestId": req_id,
                            "responseCode": 200,
                            "responseHeaders": [
                                {"name": "Content-Type", "value": "video/webm"},
                                {"name": "Accept-Ranges", "value": "bytes"},
                                {"name": "Content-Length", "value": str(total)},
                            ],
                            "body": b64,
                        },
                        session_id=session_id,
                    )
            else:
                self.send_async("Fetch.continueRequest", {"requestId": req_id}, session_id=session_id)

    def send_async(self, method: str, params: dict | None = None, session_id: str | None = None) -> int:
        cmd_id = self.next_id
        self.next_id += 1
        payload = {"id": cmd_id, "method": method, "params": params or {}}
        if session_id:
            payload["sessionId"] = session_id
        self.ws.send(json.dumps(payload))
        return cmd_id

    def pump(self, duration: float = 0.05):
        deadline = time.monotonic() + duration
        while time.monotonic() < deadline:
            try:
                raw = self.ws.recv()
            except websocket.WebSocketTimeoutException:
                break
            except Exception:
                break
            msg = json.loads(raw)
            if "id" in msg:
                self.responses[msg["id"]] = msg
            else:
                self._handle_event(msg)

    def call(self, method: str, params: dict | None = None, session_id: str | None = None, timeout: float = 20.0) -> dict:
        cmd_id = self.send_async(method, params, session_id=session_id)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if cmd_id in self.responses:
                resp = self.responses.pop(cmd_id)
                if "error" in resp:
                    raise RuntimeError(f"CDP {method} failed: {resp['error']}")
                return resp.get("result", {})
            try:
                raw = self.ws.recv()
            except websocket.WebSocketTimeoutException:
                continue
            msg = json.loads(raw)
            if "id" in msg:
                self.responses[msg["id"]] = msg
            else:
                self._handle_event(msg)
        raise TimeoutError(f"CDP timeout waiting for {method}")

    def eval_js(self, expr: str, await_promise: bool = True, session_id: str | None = None):
        res = self.call(
            "Runtime.evaluate",
            {
                "expression": expr,
                "awaitPromise": await_promise,
                "returnByValue": True,
            },
            session_id=session_id,
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS eval exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")


def build_frame_masks(
    frame_meta: dict,
    sprite_alpha: np.ndarray,
    shadow_alpha: np.ndarray,
    w: int,
    h: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Place sprite and shadow alpha masks at exact frame coordinates."""
    p_mask = np.zeros((h, w), dtype=np.uint8)
    s_mask = np.zeros((h, w), dtype=np.uint8)

    lx = int(frame_meta["left_x"])
    ty = int(frame_meta["top_y"])
    sh_h, sh_w = sprite_alpha.shape
    dx0, dy0 = max(0, lx), max(0, ty)
    dx1, dy1 = min(w, lx + sh_w), min(h, ty + sh_h)
    if dx1 > dx0 and dy1 > dy0:
        p_mask[dy0:dy1, dx0:dx1] = sprite_alpha[dy0 - ty : dy1 - ty, dx0 - lx : dx1 - lx]

    slx = int(frame_meta["sh_left"])
    sty = int(frame_meta["sh_top"])
    sd_h, sd_w = shadow_alpha.shape
    sx0, sy0 = max(0, slx), max(0, sty)
    sx1, sy1 = min(w, slx + sd_w), min(h, sty + sd_h)
    if sx1 > sx0 and sy1 > sy0:
        s_mask[sy0:sy1, sx0:sx1] = shadow_alpha[sy0 - sty : sy1 - sty, sx0 - slx : sx1 - slx]

    return p_mask > 10, s_mask > 10


def analyze_stationary_frame(
    captured_rgb: np.ndarray,
    clean_board_rgb: np.ndarray,
    frame_meta: dict,
    sprite_alpha: np.ndarray,
    shadow_alpha: np.ndarray,
    margin: int = 12,
    diff_threshold: int = 24,
) -> dict:
    h, w, _ = clean_board_rgb.shape
    person_box = frame_meta["person_box"]
    shadow_box = frame_meta["shadow_box"]
    x0 = max(0, min(person_box[0], shadow_box[0]) - margin)
    y0 = max(TOAST_GUARD_Y, min(person_box[1], shadow_box[1]) - margin)
    x1 = min(w, max(person_box[2], shadow_box[2]) + margin)
    y1 = min(TRAY_GUARD_Y, max(person_box[3], shadow_box[3]) + margin)

    p_mask_full, s_mask_full = build_frame_masks(frame_meta, sprite_alpha, shadow_alpha, w, h)
    occ_roi = (p_mask_full | s_mask_full)[y0:y1, x0:x1]
    cap_roi = captured_rgb[y0:y1, x0:x1].astype(np.int16)
    cln_roi = clean_board_rgb[y0:y1, x0:x1].astype(np.int16)

    wb_bg = np.median(clean_board_rgb.reshape(-1, 3), axis=0).astype(np.int16)

    occ_diff = np.max(np.abs(cap_roi - wb_bg), axis=2)
    occ_count = int(np.sum(occ_roi))
    occ_leak_count = int(np.sum(occ_roi & (occ_diff > diff_threshold)))

    unocc_wb = (~occ_roi) & (np.min(cln_roi, axis=2) >= 240)
    unocc_diff = np.max(np.abs(cap_roi - cln_roi), axis=2)
    unocc_count = int(np.sum(unocc_wb))
    unocc_leak_count = int(np.sum(unocc_wb & (unocc_diff > diff_threshold)))

    total_checked = occ_count + unocc_count
    total_leaks = occ_leak_count + unocc_leak_count
    leak_pct = (100.0 * total_leaks / total_checked) if total_checked > 0 else 0.0
    max_diff_occ = int(np.max(occ_diff[occ_roi])) if occ_count > 0 else 0
    max_diff_unocc = int(np.max(unocc_diff[unocc_wb])) if unocc_count > 0 else 0

    return {
        "roi": [x0, y0, x1, y1],
        "checked_pixels": total_checked,
        "occluded_leak_pixels": occ_leak_count,
        "unoccluded_leak_pixels": unocc_leak_count,
        "leak_pixels": total_leaks,
        "leak_pct": round(leak_pct, 3),
        "max_diff": max(max_diff_occ, max_diff_unocc),
    }


def analyze_hide_region(
    captured_rgb: np.ndarray,
    clean_board_rgb: np.ndarray,
    frame_meta: dict,
    sprite_alpha: np.ndarray,
    shadow_alpha: np.ndarray,
    margin: int = 12,
    diff_threshold: int = 24,
    previously_unseen_mask: np.ndarray | None = None,
) -> dict:
    h, w, _ = clean_board_rgb.shape
    person_box = frame_meta["person_box"]
    shadow_box = frame_meta["shadow_box"]
    x0 = max(0, min(person_box[0], shadow_box[0]) - margin)
    y0 = max(TOAST_GUARD_Y, min(person_box[1], shadow_box[1]) - margin)
    x1 = min(w, max(person_box[2], shadow_box[2]) + margin)
    y1 = min(TRAY_GUARD_Y, max(person_box[3], shadow_box[3]) + margin)

    p_mask_full, s_mask_full = build_frame_masks(frame_meta, sprite_alpha, shadow_alpha, w, h)
    occ_roi = (p_mask_full | s_mask_full)[y0:y1, x0:x1]
    shadow_only_roi = (s_mask_full & (~p_mask_full))[y0:y1, x0:x1]

    cap_roi = captured_rgb[y0:y1, x0:x1].astype(np.int16)
    cln_roi = clean_board_rgb[y0:y1, x0:x1].astype(np.int16)

    whiteboard_mask = np.min(cln_roi, axis=2) >= 240
    abs_diff = np.abs(cap_roi - cln_roi)
    max_channel_diff = np.max(abs_diff, axis=2)

    leak_mask = whiteboard_mask & (max_channel_diff > diff_threshold)
    shadow_leak_mask = whiteboard_mask & shadow_only_roi & (max_channel_diff > diff_threshold)

    # Revealed equation pixels inside ROI (dark marker strokes outside active person+shadow mask
    # and excluding any region that was never unoccluded prior to this frame)
    unseen_roi = (
        previously_unseen_mask[y0:y1, x0:x1]
        if previously_unseen_mask is not None
        else np.zeros_like(occ_roi, dtype=bool)
    )
    unoccluded_eq_mask = (~occ_roi) & (~unseen_roi) & (np.min(cln_roi, axis=2) < 200)
    eq_count = int(np.sum(unoccluded_eq_mask))
    revealed_eq_mae = (
        float(np.mean(abs_diff[unoccluded_eq_mask])) if eq_count > 0 else 0.0
    )

    wb_count = int(np.sum(whiteboard_mask))
    leak_count = int(np.sum(leak_mask))
    shadow_leak_count = int(np.sum(shadow_leak_mask))
    leak_pct = (100.0 * leak_count / wb_count) if wb_count > 0 else 0.0
    max_diff = int(np.max(max_channel_diff[whiteboard_mask])) if wb_count > 0 else 0
    mean_diff = float(np.mean(max_channel_diff[whiteboard_mask])) if wb_count > 0 else 0.0

    return {
        "roi": [x0, y0, x1, y1],
        "whiteboard_pixels": wb_count,
        "leak_pixels": leak_count,
        "shadow_only_leak_pixels": shadow_leak_count,
        "leak_pct": round(leak_pct, 3),
        "max_diff": max_diff,
        "mean_diff": round(mean_diff, 2),
        "revealed_eq_pixels": eq_count,
        "revealed_eq_mae": round(revealed_eq_mae, 2),
    }


def analyze_left_board_preservation(captured_rgb: np.ndarray, clean_board_rgb: np.ndarray) -> dict:
    cap_roi = captured_rgb[TOAST_GUARD_Y:255, 40:230].astype(np.int16)
    cln_roi = clean_board_rgb[TOAST_GUARD_Y:255, 40:230].astype(np.int16)
    mae = float(np.mean(np.abs(cap_roi - cln_roi)))
    return {"left_board_mae": round(mae, 2)}


def capture_player_rgb(cdp: CDPClient, save_path: Path | None = None) -> np.ndarray:
    cdp.call("Page.bringToFront")
    res = cdp.call(
        "Page.captureScreenshot",
        {
            "format": "png",
            "clip": {"x": 0, "y": 0, "width": 640, "height": 360, "scale": 1},
        },
    )
    png_bytes = base64.b64decode(res["data"])
    img = Image.open(io.BytesIO(png_bytes)).convert("RGB")
    if save_path:
        save_path.parent.mkdir(parents=True, exist_ok=True)
        img.save(save_path)
    return np.array(img, dtype=np.uint8)


def find_nearest_meta(frames_meta: list[dict], t_sec: float) -> dict:
    idx = max(0, min(len(frames_meta) - 1, int(round(t_sec * 30.0))))
    return frames_meta[idx]


def dispatch_alt_shortcut(cdp: CDPClient, letter: str):
    """Send trusted Alt+<letter> shortcut via CDP Input.dispatchKeyEvent."""
    code = f"Key{letter.upper()}"
    key = letter.lower()
    vk = ord(letter.upper())
    cdp.call(
        "Input.dispatchKeyEvent",
        {
            "type": "keyDown",
            "modifiers": 1,  # Alt
            "windowsVirtualKeyCode": vk,
            "code": code,
            "key": key,
        },
    )
    cdp.call(
        "Input.dispatchKeyEvent",
        {
            "type": "keyUp",
            "modifiers": 1,
            "windowsVirtualKeyCode": vk,
            "code": code,
            "key": key,
        },
    )


def dispatch_click(cdp: CDPClient, x: int, y: int):
    cdp.call(
        "Input.dispatchMouseEvent",
        {"type": "mousePressed", "x": x, "y": y, "button": "left", "clickCount": 1},
    )
    cdp.call(
        "Input.dispatchMouseEvent",
        {"type": "mouseReleased", "x": x, "y": y, "button": "left", "clickCount": 1},
    )


def seek_video(cdp: CDPClient, t_sec: float) -> float:
    return float(
        cdp.eval_js(
            f"""new Promise((resolve) => {{
              const v = document.querySelector('video.html5-main-video');
              const onSeeked = () => {{
                v.removeEventListener('seeked', onSeeked);
                resolve(performance.now());
              }};
              v.addEventListener('seeked', onSeeked);
              v.currentTime = {t_sec};
            }})"""
        )
    )


def seek_and_wait_mask(cdp: CDPClient, t_sec: float, timeout_s: float = 10.0):
    """
    Seek video to t_sec and wait deterministically for a post-seek MASK_RESULT,
    ignoring any stale in-flight pre-seek MASK_RESULT that content.js discards.
    """
    # Let any just-sent pre-seek mask settle before issuing seeked
    cdp.pump(0.05)
    start_count = cdp.eval_js("window.__hugoTestStats.maskResultCount", await_promise=False)
    seek_done_ts = seek_video(cdp, t_sec)

    # Wait until a MASK_RESULT arrives at least 35ms after seeked resolved
    deadline = time.monotonic() + timeout_s
    first_post_ts = None
    while time.monotonic() < deadline:
        cdp.pump(0.06)
        st = cdp.eval_js(
            "({ count: window.__hugoTestStats.maskResultCount, times: window.__hugoTestStats.maskRecvTimestamps })",
            await_promise=False,
        )
        post_times = [ts for ts in st["times"][start_count:] if ts - seek_done_ts >= 35.0]
        if post_times:
            first_post_ts = post_times[-1]
            break
    if first_post_ts is None:
        raise RuntimeError(f"Timed out waiting for post-seek MASK_RESULT after seek({t_sec})")

    # Drain any second MASK_RESULT if an in-flight pre-seek frame completed after +35ms
    count_after_first = cdp.eval_js("window.__hugoTestStats.maskResultCount", await_promise=False)
    drain_deadline = time.monotonic() + 0.25
    while time.monotonic() < drain_deadline:
        cdp.pump(0.05)
        cur_count = cdp.eval_js("window.__hugoTestStats.maskResultCount", await_promise=False)
        if cur_count > count_after_first:
            break
    cdp.pump(0.12)


def open_popup_session(cdp: CDPClient, dport: int, ext_id: str) -> tuple[str, CDPClient]:
    """Open popup.html in a top-level tab and attach a dedicated CDPClient to its target."""
    popup_url = f"chrome-extension://{ext_id}/popup.html"
    res = cdp.call("Target.createTarget", {"url": "about:blank"})
    tid = res["targetId"]

    popup_ws_url = None
    for _ in range(50):
        time.sleep(0.08)
        targets = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{dport}/json/list").read())
        for t in targets:
            if t.get("id") == tid:
                popup_ws_url = t.get("webSocketDebuggerUrl")
                break
        if popup_ws_url:
            break
    if not popup_ws_url:
        raise RuntimeError("Could not find popup.html target in /json/list")

    p_cdp = CDPClient(popup_ws_url, target_url=popup_url)
    p_cdp.call("Runtime.enable")
    p_cdp.call("Log.enable")
    p_cdp.call("Page.enable")
    p_cdp.call("Network.enable")
    p_cdp.call("Page.navigate", {"url": popup_url})

    for _ in range(50):
        p_cdp.pump(0.05)
        ready = p_cdp.eval_js(
            "location.href.startsWith('chrome-extension://') && document.readyState === 'complete'",
            await_promise=False,
        )
        if ready:
            break
    return tid, p_cdp


def send_tab_msg(p_cdp: CDPClient, payload: dict):
    expr = f"""new Promise((resolve) => {{
      chrome.tabs.query({{ url: 'https://www.youtube.com/*' }}, (tabs) => {{
        if (!tabs || !tabs.length) return resolve({{ ok: false, error: 'NO_YT_TAB' }});
        chrome.tabs.sendMessage(tabs[0].id, {json.dumps(payload)}, (res) => {{
          if (chrome.runtime.lastError) return resolve({{ ok: false, error: chrome.runtime.lastError.message }});
          resolve(res);
        }});
      }});
    }})"""
    return p_cdp.eval_js(expr, await_promise=True)


def run_r3_checks(
    cdp: CDPClient,
    dport: int,
    ext_id: str,
    meta: dict,
    clean_board_rgb: np.ndarray,
    sprite_alpha: np.ndarray,
    shadow_alpha: np.ndarray,
    failures: list[str],
    report: dict,
):
    r3_report: dict = {}
    popup_tid, p_cdp = open_popup_session(cdp, dport, ext_id)
    try:
        p_cdp.pump(0.25)
        cdp.call("Page.bringToFront")
        cdp.pump(0.1)

        # 0) Check popup container height (< 560px) on Controls tab
        controls_h = p_cdp.eval_js(
            "Math.max(document.querySelector('.container').getBoundingClientRect().height, document.body.scrollHeight)",
            await_promise=False,
        )
        r3_report["controls_height_px"] = round(float(controls_h), 1)
        if controls_h >= 560:
            failures.append(f"Controls popup height {controls_h}px exceeds 560px budget")

        # Seek to stationary t=0.82s while Hugo is enabled and wait for fresh mask
        cdp.eval_js("document.querySelector('video.html5-main-video').pause()", await_promise=False)
        seek_and_wait_mask(cdp, 0.82)

        # 1) Zoom & Pan via Popup UI + Click-to-Play Preservation + Alt+0 Reset
        base_rgb = capture_player_rgb(cdp)
        zoom_ui = p_cdp.eval_js(
            """(async () => {
              document.querySelector('#zoomInBtn').click();
              await new Promise(r => setTimeout(r, 150));
              document.querySelector('#zoomInBtn').click();
              await new Promise(r => setTimeout(r, 150));
              return {
                zoomText: document.querySelector('#zoomValue').textContent,
                feedback: document.querySelector('#controlsFeedback').textContent
              };
            })()""",
            await_promise=True,
        )
        cdp.pump(0.2)
        zoomed_rgb = capture_player_rgb(cdp)
        zoom_diff = float(np.mean(np.abs(zoomed_rgb.astype(np.int16) - base_rgb.astype(np.int16))))
        r3_report["zoom_ui"] = {**zoom_ui, "visual_diff": round(zoom_diff, 2)}
        if zoom_ui.get("zoomText") != "1.5x" or zoom_diff < 2.0:
            failures.append(f"Popup zoom failed: {zoom_ui}, diff={zoom_diff:.2f}")

        # Also test SET_ZOOM(2.0) directly for stronger zoom coverage
        zoom_res = send_tab_msg(p_cdp, {"type": "SET_ZOOM", "zoom": 2.0, "panX": 0.1, "panY": 0.0})
        cdp.pump(0.15)
        if not zoom_res or not zoom_res.get("ok"):
            failures.append(f"SET_ZOOM 2.0 failed: {zoom_res}")

        # 2) Clean Board Snapshot while zoomed (must output full 640x360 unzoomed clean PNG)
        snap_res = send_tab_msg(p_cdp, {"type": "CAPTURE_BOARD"})
        snap_ok = bool(snap_res and snap_res.get("ok") and str(snap_res.get("dataUrl", "")).startswith("data:image/png;base64,"))
        if snap_ok:
            raw_png = base64.b64decode(snap_res["dataUrl"].split(",", 1)[1])
            snap_img = Image.open(io.BytesIO(raw_png)).convert("RGB")
            snap_size = list(snap_img.size)
            snap_stat = analyze_stationary_frame(
                np.array(snap_img, dtype=np.uint8),
                clean_board_rgb,
                find_nearest_meta(meta["frames"], 0.82),
                sprite_alpha,
                shadow_alpha,
            )
            r3_report["snapshot"] = {"size": snap_size, **snap_stat}
            if snap_size != [640, 360] or snap_stat["leak_pct"] > 0.25:
                failures.append(f"Snapshot invalid or leaked person pixels: size={snap_size}, stat={snap_stat}")
        else:
            r3_report["snapshot"] = {"ok": False, "res": snap_res}
            failures.append(f"CAPTURE_BOARD failed: {snap_res}")

        # Test popup Snapshot button download trigger + Copy Image clipboard path
        dl_res = p_cdp.eval_js(
            """(async () => {
              let lastBlob = null;
              let lastFilename = null;
              const origCreate = URL.createObjectURL;
              URL.createObjectURL = (b) => { lastBlob = b; return 'blob:hugo-test-snap'; };
              const origClick = HTMLAnchorElement.prototype.click;
              HTMLAnchorElement.prototype.click = function() { lastFilename = this.download; };
              let copiedMime = null;
              Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: {
                  write: async (items) => { copiedMime = items && items[0] ? items[0].types : null; },
                  writeText: async (txt) => { window.__copiedText = txt; }
                }
              });
              document.querySelector('#captureBoardBtn').click();
              await new Promise(r => setTimeout(r, 250));
              const snapFeedback = document.querySelector('#controlsFeedback').textContent;
              document.querySelector('#copyBoardBtn').click();
              await new Promise(r => setTimeout(r, 250));
              const copyFeedback = document.querySelector('#controlsFeedback').textContent;
              URL.createObjectURL = origCreate;
              HTMLAnchorElement.prototype.click = origClick;
              return {
                filename: lastFilename,
                blobSize: lastBlob ? lastBlob.size : 0,
                blobType: lastBlob ? lastBlob.type : null,
                snapFeedback,
                copiedMime,
                copyFeedback
              };
            })()""",
            await_promise=True,
        )
        r3_report["popup_snapshot_and_copy"] = dl_res
        if not dl_res.get("filename", "").startswith("hugo-board-") or dl_res.get("blobSize", 0) < 1000:
            failures.append(f"Popup Snapshot button download failed: {dl_res}")
        if not dl_res.get("copiedMime") or "image/png" not in dl_res.get("copiedMime", []):
            failures.append(f"Popup Copy Image clipboard failed: {dl_res}")

        # Click without dragging while zoomed -> must preserve YouTube play/pause click
        clicks_before = cdp.eval_js("window.__hugoTestStats.videoClicks", await_promise=False)
        dispatch_click(cdp, 320, 180)
        cdp.pump(0.15)
        clicks_after = cdp.eval_js("window.__hugoTestStats.videoClicks", await_promise=False)
        cdp.eval_js("document.querySelector('video.html5-main-video').pause()", await_promise=False)
        r3_report["click_preserved_while_zoomed"] = clicks_after > clicks_before
        if clicks_after <= clicks_before:
            failures.append("Click without drag while zoomed did not trigger YouTube player click")

        # Reset zoom via Alt+0
        dispatch_alt_shortcut(cdp, "0")
        cdp.pump(0.2)
        reset_rgb = capture_player_rgb(cdp)
        reset_diff = float(np.mean(np.abs(reset_rgb.astype(np.int16) - base_rgb.astype(np.int16))))
        r3_report["alt0_reset_diff"] = round(reset_diff, 2)
        if reset_diff > 5.0:
            failures.append(f"Alt+0 did not reset zoom back to 1.0x (diff={reset_diff:.2f})")

        # 3) Quick Teacher Peek (Alt+P)
        seek_and_wait_mask(cdp, 0.82)
        dispatch_alt_shortcut(cdp, "p")
        cdp.pump(0.25)
        peek_on_rgb = capture_player_rgb(cdp)
        m_stat = find_nearest_meta(meta["frames"], 0.82)
        peek_on_stat = analyze_stationary_frame(peek_on_rgb, clean_board_rgb, m_stat, sprite_alpha, shadow_alpha)

        dispatch_alt_shortcut(cdp, "p")
        cdp.pump(0.25)
        peek_off_rgb = capture_player_rgb(cdp)
        peek_off_stat = analyze_stationary_frame(peek_off_rgb, clean_board_rgb, m_stat, sprite_alpha, shadow_alpha)
        r3_report["peek"] = {
            "on_occluded_leak_pixels": peek_on_stat["occluded_leak_pixels"],
            "off_occluded_leak_pixels": peek_off_stat["occluded_leak_pixels"],
        }
        if peek_on_stat["occluded_leak_pixels"] < 5000:
            failures.append(f"Alt+P peek ON did not reveal lecturer: {peek_on_stat}")
        if peek_off_stat["leak_pct"] > 0.25:
            failures.append(f"Alt+P peek OFF did not restore full hide: {peek_off_stat}")

        # 4) Quick Bookmark (Alt+M) & Storage Verification
        seek_video(cdp, 1.2)
        cdp.pump(0.15)
        dispatch_alt_shortcut(cdp, "m")
        cdp.pump(0.3)
        notes_store = p_cdp.eval_js(
            "new Promise(r => chrome.storage.local.get({ lectureNotesByVideo: {} }, d => r(d.lectureNotesByVideo)))",
            await_promise=True,
        )
        vid_entry = (notes_store or {}).get("hugo_e2e_test")
        has_bm = bool(
            vid_entry
            and any(it.get("type") == "bookmark" and abs(it.get("timestamp", -1) - 1.2) <= 1.0 for it in vid_entry.get("items", []))
        )
        r3_report["alt_m_bookmark_saved"] = has_bm
        if not has_bm:
            failures.append(f"Alt+M did not save bookmark in lectureNotesByVideo: {notes_store}")

        # 5) Popup Notes Tab: Add Note, Height Check, Seek, Export .md, Copy Markdown, Delete
        seek_video(cdp, 3.6)
        cdp.pump(0.15)
        notes_ui = p_cdp.eval_js(
            """(async () => {
              document.querySelector('#tabNotesBtn').click();
              await new Promise(r => setTimeout(r, 250));
              const notesHeight = Math.max(
                document.querySelector('.container').getBoundingClientRect().height,
                document.body.scrollHeight
              );
              const input = document.querySelector('#noteInput');
              input.value = 'Maxwell curl equation note';
              input.dispatchEvent(new Event('input', { bubbles: true }));
              document.querySelector('#addNoteBtn').click();
              await new Promise(r => setTimeout(r, 250));

              const items = Array.from(document.querySelectorAll('.note-item'));
              const timestamps = items.map(el => Number(el.dataset.timestamp));

              // Click seek button on the newly added ~3.6s note
              const noteItem = items.find(el => el.textContent.includes('Maxwell curl equation note'));
              if (noteItem) {
                noteItem.querySelector('.note-seek-btn').click();
              }
              await new Promise(r => setTimeout(r, 200));

              // Export Markdown & Copy Markdown
              let exportedMdText = null;
              let exportedMdFilename = null;
              const origCreate = URL.createObjectURL;
              URL.createObjectURL = (b) => { window.__exportedBlob = b; return 'blob:hugo-test-md'; };
              const origClick = HTMLAnchorElement.prototype.click;
              HTMLAnchorElement.prototype.click = function() { exportedMdFilename = this.download; };
              document.querySelector('#exportMdBtn').click();
              await new Promise(r => setTimeout(r, 150));
              if (window.__exportedBlob) {
                exportedMdText = await window.__exportedBlob.text();
              }
              URL.createObjectURL = origCreate;
              HTMLAnchorElement.prototype.click = origClick;

              document.querySelector('#copyMdBtn').click();
              await new Promise(r => setTimeout(r, 150));
              const copyMdFeedback = document.querySelector('#notesFeedback').textContent;

              // Delete the added note and verify count drops by 1
              const countBeforeDel = document.querySelectorAll('.note-item').length;
              if (noteItem) {
                noteItem.querySelector('.note-delete-btn').click();
              }
              await new Promise(r => setTimeout(r, 200));
              const countAfterDel = document.querySelectorAll('.note-item').length;

              return {
                notesHeight: Math.round(notesHeight * 10) / 10,
                itemCountBeforeDel: countBeforeDel,
                itemCountAfterDel: countAfterDel,
                timestamps,
                exportedMdFilename,
                exportedMdHasNote: Boolean(exportedMdText && exportedMdText.includes('Maxwell curl equation note')),
                copiedTextHasNote: Boolean(window.__copiedText && window.__copiedText.includes('Maxwell curl equation note')),
                copyMdFeedback
              };
            })()""",
            await_promise=True,
        )
        r3_report["popup_notes_ui"] = notes_ui
        if notes_ui["notesHeight"] >= 560:
            failures.append(f"Notes popup height {notes_ui['notesHeight']}px exceeds 560px")
        if notes_ui["itemCountBeforeDel"] < 2 or notes_ui["itemCountAfterDel"] != notes_ui["itemCountBeforeDel"] - 1:
            failures.append(f"Notes CRUD count mismatch: {notes_ui}")
        if notes_ui["timestamps"] != sorted(notes_ui["timestamps"]):
            failures.append(f"Notes not sorted ascending by timestamp: {notes_ui['timestamps']}")
        if not notes_ui["exportedMdFilename"].startswith("hugo-notes-") or not notes_ui["exportedMdHasNote"]:
            failures.append(f"Markdown export invalid: {notes_ui}")
        if not notes_ui["copiedTextHasNote"]:
            failures.append(f"Copy Markdown did not copy expected text: {notes_ui}")

        # Verify click-to-seek actually positioned the video at ~3.6s, then test SEEK_TO(2.0)
        t_after_ui_seek = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        seek_res = send_tab_msg(p_cdp, {"type": "SEEK_TO", "time": 2.0})
        cdp.pump(0.25)
        cur_t = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        r3_report["seek_to"] = {
            "ui_seek_time": round(float(t_after_ui_seek), 2),
            "msg_res": seek_res,
            "msg_seek_time": round(float(cur_t), 2),
        }
        if abs(float(t_after_ui_seek) - 3.6) > 0.5:
            failures.append(f"Popup .note-seek-btn did not seek video to ~3.6s: got {t_after_ui_seek}")
        if not seek_res or not seek_res.get("ok") or abs(float(cur_t) - 2.0) > 0.35:
            failures.append(f"SEEK_TO 2.0 failed: res={seek_res}, currentTime={cur_t}")

        # 6) Verify disabled-state snapshot handling
        cdp.eval_js("document.querySelector('.ytp-boardview-btn').click()", await_promise=False)
        cdp.pump(0.2)
        dis_snap = send_tab_msg(p_cdp, {"type": "CAPTURE_BOARD"})
        r3_report["disabled_snapshot_ok"] = dis_snap.get("ok") if dis_snap else None
        if not dis_snap or dis_snap.get("ok") is not False:
            failures.append(f"Expected CAPTURE_BOARD while disabled to return ok=false, got {dis_snap}")
        cdp.eval_js("document.querySelector('.ytp-boardview-btn').click()", await_promise=False)
        cdp.pump(0.2)

    finally:
        # Merge any popup console, runtime, and network events into main CDP lists before closing
        try:
            p_cdp.pump(0.1)
            cdp.merge_from(p_cdp)
        finally:
            p_cdp.close()
            cdp.call("Target.closeTarget", {"targetId": popup_tid})
            cdp.pump(0.1)

    report["r3"] = r3_report


def run_e2e(baseline_mode: bool = False, skip_r3: bool = False) -> int:
    if (
        not FIXTURE_WEBM.is_file()
        or not FIXTURE_META.is_file()
        or not CLEAN_BOARD_PNG.is_file()
        or not SPRITE_ALPHA_PNG.is_file()
        or not SHADOW_ALPHA_PNG.is_file()
    ):
        print("Fixture missing; generating via generate_fixture.py...")
        from generate_fixture import generate_all
        generate_all(ARTIFACTS_DIR)

    meta = json.loads(FIXTURE_META.read_text(encoding="utf-8"))
    if "left_x" not in meta["frames"][0]:
        from generate_fixture import generate_all
        generate_all(ARTIFACTS_DIR)
        meta = json.loads(FIXTURE_META.read_text(encoding="utf-8"))

    clean_board_rgb = np.array(Image.open(CLEAN_BOARD_PNG).convert("RGB"), dtype=np.uint8)
    sprite_alpha = np.array(Image.open(SPRITE_ALPHA_PNG).convert("L"), dtype=np.uint8)
    shadow_alpha = np.array(Image.open(SHADOW_ALPHA_PNG).convert("L"), dtype=np.uint8)

    video_bytes = FIXTURE_WEBM.read_bytes()
    video_url = "https://www.youtube.com/hugo_fixture.webm"
    mock_html = build_mock_youtube_html(video_url)

    chrome = find_chrome()
    ud = tempfile.mkdtemp(prefix="hugo_e2e_")
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    dport = sock.getsockname()[1]
    sock.close()

    cmd = [
        chrome,
        "--headless=new",
        f"--remote-debugging-port={dport}",
        f"--user-data-dir={ud}",
        "--enable-unsafe-extension-debugging",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu-sandbox",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        "--autoplay-policy=no-user-gesture-required",
        "--window-size=900,720",
        "about:blank",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    failures: list[str] = []
    report: dict = {"mode": "baseline" if baseline_mode else "strict"}
    cdp = None

    try:
        ver = None
        for _ in range(80):
            try:
                ver = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{dport}/json/version").read())
                break
            except Exception:
                time.sleep(0.1)
        if not ver or "webSocketDebuggerUrl" not in ver:
            raise RuntimeError("Chrome CDP /json/version did not respond")

        browser_ws = websocket.create_connection(ver["webSocketDebuggerUrl"], timeout=15)
        browser_ws.send(json.dumps({
            "id": 1,
            "method": "Extensions.loadUnpacked",
            "params": {"path": str(REPO_ROOT)},
        }))
        ext_resp = json.loads(browser_ws.recv())
        browser_ws.close()
        if "error" in ext_resp:
            raise RuntimeError(f"Extensions.loadUnpacked failed: {ext_resp['error']}")
        ext_id = ext_resp["result"]["id"]
        report["extension_id"] = ext_id

        targets = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{dport}/json/list").read())
        page_target = next(t for t in targets if t.get("type") == "page")
        cdp = CDPClient(page_target["webSocketDebuggerUrl"], video_bytes=video_bytes)
        cdp.fetch_mock_html = mock_html

        cdp.call("Emulation.setDeviceMetricsOverride", {
            "width": 900, "height": 720, "deviceScaleFactor": 1, "mobile": False
        })
        cdp.call("Runtime.enable")
        cdp.call("Log.enable")
        cdp.call("Page.enable")
        cdp.call("Performance.enable")
        cdp.call("Target.setAutoAttach", {
            "autoAttach": True,
            "waitForDebuggerOnStart": False,
            "flatten": True,
        })
        cdp.call("Fetch.enable", {
            "patterns": [
                {"urlPattern": "https://www.youtube.com/watch*", "requestStage": "Request"},
                {"urlPattern": "https://www.youtube.com/hugo_fixture.webm*", "requestStage": "Request"},
            ]
        })

        cdp.call("Page.navigate", {"url": "https://www.youtube.com/watch?v=hugo_e2e_test"})

        ready = False
        last_diag = None
        for _ in range(80):
            cdp.pump(0.1)
            diag = cdp.eval_js("""(() => {
              const v = document.querySelector('video.html5-main-video');
              const b = document.querySelector('.ytp-boardview-btn');
              return {
                readyState: v ? v.readyState : -1,
                duration: v ? v.duration : 0,
                err: v && v.error ? v.error.code : null,
                hasBtn: Boolean(b)
              };
            })()""", await_promise=False)
            last_diag = diag
            if diag and diag["readyState"] >= 2 and diag["duration"] > 5.0 and diag["hasBtn"]:
                ready = True
                break
        if not ready:
            raise RuntimeError(f"Mock YouTube player / Hugo button did not become ready: {last_diag}, console={cdp.console_errors}, ex={cdp.runtime_exceptions}")

        duration = cdp.eval_js("document.querySelector('video.html5-main-video').duration", await_promise=False)
        report["video_duration"] = round(float(duration), 3)

        seek_video(cdp, 0.8)
        # Disable smartVisibility for raw full-hide R1/R2 pixel assertions
        p_tid_init, p_cdp_init = open_popup_session(cdp, dport, ext_id)
        try:
            p_cdp_init.eval_js(
                """(() => {
                  const cb = document.querySelector('#smartVisibility');
                  if (cb && cb.checked) cb.click();
                })()""",
                await_promise=False,
            )
            cdp.pump(0.15)
        finally:
            p_cdp_init.close()
            cdp.call("Target.closeTarget", {"targetId": p_tid_init})

        cdp.eval_js("document.querySelector('.ytp-boardview-btn').click()", await_promise=False)

        # Wait for SEGMENTER_READY and drain its initial MASK_RESULT before seeking
        seg_ready = False
        for _ in range(150):
            cdp.pump(0.1)
            stats = cdp.eval_js("window.__hugoTestStats", await_promise=False)
            if stats["segReadyCount"] >= 1:
                seg_ready = True
                break
        if not seg_ready:
            stats = cdp.eval_js("window.__hugoTestStats", await_promise=False)
            raise RuntimeError(f"Segmenter did not become ready in time: {stats}")

        for _ in range(80):
            cdp.pump(0.08)
            if cdp.eval_js("window.__hugoTestStats.maskResultCount", await_promise=False) >= 1:
                cdp.pump(0.1)
                break

        seek_and_wait_mask(cdp, 0.8)

        stats = cdp.eval_js("window.__hugoTestStats", await_promise=False)
        report["max_mask_confidence"] = round(float(stats["maxMaskConf"]), 4)
        if stats["maxMaskConf"] <= 0.80:
            failures.append(f"MediaPipe mask confidence too low: {stats['maxMaskConf']:.3f} <= 0.80")

        perf_start = {m["name"]: m["value"] for m in cdp.call("Performance.getMetrics").get("metrics", [])}
        heap_start_mb = perf_start.get("JSHeapUsedSize", 0) / (1024 * 1024)

        prefix = "baseline" if baseline_mode else "e2e"

        # 1) R1 Stationary Frame-1 Check (t = 0.82s)
        t_stat = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        stat_rgb = capture_player_rgb(cdp, ARTIFACTS_DIR / f"{prefix}_stationary.png")
        m_stat = find_nearest_meta(meta["frames"], t_stat)
        stat_res = analyze_stationary_frame(stat_rgb, clean_board_rgb, m_stat, sprite_alpha, shadow_alpha)
        report["stationary"] = stat_res
        if stat_res["leak_pct"] > 0.2:
            failures.append(
                f"Stationary hide artifact at t={t_stat:.2f}s: {stat_res['leak_pixels']} leaked px ({stat_res['leak_pct']}%), max_diff={stat_res['max_diff']}"
            )

        # 2) R1 Mid-Motion Leading/Trailing Edge Check (continue live playback from 0.8s -> ~2.35s
        #    so cleanTex observes center/right board naturally before walk begins at 1.5s)
        cdp.eval_js("document.querySelector('video.html5-main-video').play()", await_promise=False)

        for _ in range(140):
            cdp.pump(0.04)
            mid_t = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
            if mid_t >= 2.35:
                break
        t_before = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        mid_rgb = capture_player_rgb(cdp, ARTIFACTS_DIR / f"{prefix}_mid_motion.png")
        t_after = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        m_mid = find_nearest_meta(meta["frames"], min(t_after, t_before + 0.12))
        # Pixels x < 310 were inside stationary t=0.8s person+m_wide zone before walk cleared them
        mid_unseen = np.zeros((clean_board_rgb.shape[0], clean_board_rgb.shape[1]), dtype=bool)
        mid_unseen[:, :310] = True
        mid_res = analyze_hide_region(
            mid_rgb,
            clean_board_rgb,
            m_mid,
            sprite_alpha,
            shadow_alpha,
            previously_unseen_mask=mid_unseen,
        )
        report["mid_motion"] = mid_res
        if mid_res["leak_pct"] > 0.35:
            failures.append(
                f"Mid-motion hide artifact at t={t_before:.2f}..{t_after:.2f}s: {mid_res['leak_pixels']} leaked px ({mid_res['leak_pct']}%, shadow_only={mid_res['shadow_only_leak_pixels']}), max_diff={mid_res['max_diff']}"
            )
        if mid_res["revealed_eq_pixels"] > 0 and mid_res["revealed_eq_mae"] > 25.0:
            failures.append(
                f"Mid-motion revealed equations degraded: eq_px={mid_res['revealed_eq_pixels']}, mae={mid_res['revealed_eq_mae']}"
            )

        # 3) R1 Post-Pass Check (let playback reach >= 4.45s, pause, drain in-flight mask)
        for _ in range(120):
            cdp.pump(0.05)
            post_t = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
            if post_t >= 4.45:
                break
        cdp.eval_js("document.querySelector('video.html5-main-video').pause()", await_promise=False)
        cdp.pump(0.05)
        prev_post_c = cdp.eval_js("window.__hugoTestStats.maskResultCount", await_promise=False)
        for _ in range(25):
            cdp.pump(0.05)
            if cdp.eval_js("window.__hugoTestStats.maskResultCount", await_promise=False) > prev_post_c:
                cdp.pump(0.2)
                break
        t_post = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        post_rgb = capture_player_rgb(cdp, ARTIFACTS_DIR / f"{prefix}_post_pass.png")
        m_post = find_nearest_meta(meta["frames"], t_post)
        post_res = analyze_hide_region(post_rgb, clean_board_rgb, m_post, sprite_alpha, shadow_alpha)
        left_res = analyze_left_board_preservation(post_rgb, clean_board_rgb)
        post_res.update(left_res)
        report["post_pass"] = post_res
        if post_res["leak_pct"] > 0.25:
            failures.append(
                f"Post-pass hide artifact at t={t_post:.2f}s: {post_res['leak_pixels']} leaked px ({post_res['leak_pct']}%, shadow_only={post_res['shadow_only_leak_pixels']}), max_diff={post_res['max_diff']}"
            )
        if post_res["revealed_eq_pixels"] > 0 and post_res["revealed_eq_mae"] > 25.0:
            failures.append(
                f"Post-pass revealed equations degraded: eq_px={post_res['revealed_eq_pixels']}, mae={post_res['revealed_eq_mae']}"
            )
        if post_res["left_board_mae"] > 10.0:
            failures.append(
                f"Left-side board equations corrupted after person walked away: MAE={post_res['left_board_mae']}"
            )

        # 4) R2 Sustained Playback Benchmark (>= 180 video frames across looped playback) & Heap Bound
        cdp.eval_js("""(() => {
          const v = document.querySelector('video.html5-main-video');
          v.loop = true;
          v.currentTime = 0.0;
          v.play();
        })()""", await_promise=False)
        t_bench_start = time.monotonic()
        while time.monotonic() - t_bench_start < 6.2:
            cdp.pump(0.1)
        cdp.eval_js("""(() => {
          const v = document.querySelector('video.html5-main-video');
          v.pause();
          v.loop = false;
        })()""", await_promise=False)
        cdp.pump(0.2)

        perf_end = {m["name"]: m["value"] for m in cdp.call("Performance.getMetrics").get("metrics", [])}
        heap_end_mb = perf_end.get("JSHeapUsedSize", 0) / (1024 * 1024)
        heap_delta_mb = heap_end_mb - heap_start_mb
        stats_final = cdp.eval_js("window.__hugoTestStats", await_promise=False)
        mask_intervals = stats_final.get("maskTimes", [])
        avg_mask_ms = sum(mask_intervals) / len(mask_intervals) if mask_intervals else 0.0
        report["performance"] = {
            "mask_result_count": stats_final["maskResultCount"],
            "avg_mask_interval_ms": round(avg_mask_ms, 2),
            "js_heap_start_mb": round(heap_start_mb, 2),
            "js_heap_end_mb": round(heap_end_mb, 2),
            "js_heap_delta_mb": round(heap_delta_mb, 2),
        }
        if heap_end_mb > 64.0 or heap_delta_mb > 16.0:
            failures.append(f"JS heap exceeded bound during sustained playback: end={heap_end_mb:.2f}MB, delta={heap_delta_mb:.2f}MB")

        # 5) R2 Disable / Re-enable Lifecycle Check
        seek_and_wait_mask(cdp, 0.82)
        cdp.eval_js("document.querySelector('.ytp-boardview-btn').click()", await_promise=False)
        cdp.pump(0.25)
        disabled_rgb = capture_player_rgb(cdp)
        dis_stat = analyze_stationary_frame(disabled_rgb, clean_board_rgb, m_stat, sprite_alpha, shadow_alpha)
        prev_c = cdp.eval_js("window.__hugoTestStats.maskResultCount", await_promise=False)
        cdp.eval_js("document.querySelector('.ytp-boardview-btn').click()", await_promise=False)
        for _ in range(100):
            cdp.pump(0.08)
            if cdp.eval_js("window.__hugoTestStats.maskResultCount", await_promise=False) > prev_c:
                cdp.pump(0.12)
                break
        reenabled_rgb = capture_player_rgb(cdp)
        reen_stat = analyze_stationary_frame(reenabled_rgb, clean_board_rgb, m_stat, sprite_alpha, shadow_alpha)
        report["lifecycle_toggle"] = {
            "disabled_occluded_pixels": dis_stat["occluded_leak_pixels"],
            "reenabled_leak_pct": reen_stat["leak_pct"],
        }
        if dis_stat["occluded_leak_pixels"] < 5000:
            failures.append("Disabling Hugo did not reveal the original video lecturer")
        if reen_stat["leak_pct"] > 0.25:
            failures.append(f"Re-enabling Hugo failed to hide lecturer cleanly: {reen_stat}")

        # 5b) Non-Vacuous DISPOSE & Extension Zero-Network Isolation Check
        seg_sessions = [
            url for url in cdp.attached_sessions.values()
            if url.startswith("chrome-extension://") and "segmenter.html" in url
        ]
        if not seg_sessions:
            failures.append("Expected live segmenter.html CDP session before DISPOSE check")
        else:
            logs_before = len(cdp.extension_logs)
            ready_before = int(cdp.eval_js("window.__hugoTestStats.segReadyCount", await_promise=False))
            dispose_post = cdp.eval_js(
                """(() => {
                  const iframe = Array.from(document.querySelectorAll('iframe')).find(
                    (el) => (el.getAttribute('src') || '').includes('segmenter.html')
                  );
                  if (!iframe || !iframe.contentWindow) return { ok: false, error: 'NO_SEGMENTER_IFRAME' };
                  iframe.contentWindow.postMessage({ type: 'DISPOSE' }, new URL(iframe.src).origin);
                  return { ok: true, src: iframe.src };
                })()""",
                await_promise=False,
            )
            close_logged = False
            dispose_deadline = time.monotonic() + 3.0
            while time.monotonic() < dispose_deadline:
                cdp.pump(0.08)
                new_logs = cdp.extension_logs[logs_before:]
                if any("graph finished closing" in entry.get("text", "").lower() for entry in new_logs):
                    close_logged = True
                    break
            # Allow any async post-close telemetry attempts to surface on Network.*
            cdp.pump(0.35)

            # Trigger re-init on the same segmenter iframe via seek and verify SEGMENTER_READY + clean mask
            seek_and_wait_mask(cdp, 0.82)
            ready_after = int(cdp.eval_js("window.__hugoTestStats.segReadyCount", await_promise=False))
            post_dispose_rgb = capture_player_rgb(cdp)
            post_dispose_stat = analyze_stationary_frame(
                post_dispose_rgb, clean_board_rgb, m_stat, sprite_alpha, shadow_alpha
            )
            report["dispose_isolation"] = {
                "post_result": dispose_post,
                "close_logged": close_logged,
                "ready_before": ready_before,
                "ready_after": ready_after,
                "reinit_leak_pct": post_dispose_stat["leak_pct"],
            }
            if not dispose_post or not dispose_post.get("ok"):
                failures.append(f"DISPOSE postMessage failed: {dispose_post}")
            if not close_logged and ready_after <= ready_before:
                failures.append(
                    f"DISPOSE did not close/re-init segmenter (close_logged={close_logged}, ready={ready_before}->{ready_after})"
                )
            if ready_after <= ready_before:
                failures.append(
                    f"Expected SEGMENTER_READY after DISPOSE re-init (ready={ready_before}->{ready_after})"
                )
            if post_dispose_stat["leak_pct"] > 0.25:
                failures.append(f"Post-DISPOSE re-init failed to hide lecturer cleanly: {post_dispose_stat}")

        # 6) R3 Student Lecture Features (Snapshot, Zoom/Pan, Peek, Bookmarks, Notes, Seek)
        if not skip_r3:
            run_r3_checks(cdp, dport, ext_id, meta, clean_board_rgb, sprite_alpha, shadow_alpha, failures, report)

        # 6b) Smart Teacher Visibility E2E Check
        p_tid_sv, p_cdp_sv = open_popup_session(cdp, dport, ext_id)
        try:
            p_cdp_sv.eval_js(
                """(() => {
                  const cb = document.querySelector('#smartVisibility');
                  if (cb && !cb.checked) cb.click();
                })()""",
                await_promise=False,
            )
            cdp.pump(0.15)
            seek_and_wait_mask(cdp, 0.8)
            cdp.pump(0.25)
            sv_seek_t = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
            sv_status_occluded = p_cdp_sv.eval_js(
                """new Promise(r => chrome.tabs.query({url: 'https://www.youtube.com/*'}, tabs => {
                  chrome.tabs.sendMessage(tabs[0].id, {type: 'GET_STATUS'}, r);
                }))""",
                await_promise=True,
            )
            sv_occ_rgb = capture_player_rgb(cdp)
            sv_m_occ = find_nearest_meta(meta["frames"], sv_seek_t)
            sv_occ_res = analyze_stationary_frame(sv_occ_rgb, clean_board_rgb, sv_m_occ, sprite_alpha, shadow_alpha)

            # Now play through walk (0.8s -> >= 4.4s) and keep playing while settling so fade completes
            cdp.eval_js("document.querySelector('video.html5-main-video').play()", await_promise=False)
            sv_status_visible = None
            for _ in range(240):
                cdp.pump(0.05)
                cur_t = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
                if cur_t >= 4.4:
                    sv_status_visible = p_cdp_sv.eval_js(
                        """new Promise(r => chrome.tabs.query({url: 'https://www.youtube.com/*'}, tabs => {
                          chrome.tabs.sendMessage(tabs[0].id, {type: 'GET_STATUS'}, r);
                        }))""",
                        await_promise=True,
                    )
                    sv_state = (sv_status_visible or {}).get("smartVisibilityState", {})
                    if not sv_state.get("teacherVisible") and sv_state.get("effectiveOpacity", 1) <= 0.001:
                        break
                if cur_t >= 5.85:
                    break
            cdp.eval_js("document.querySelector('video.html5-main-video').pause()", await_promise=False)
            cdp.pump(0.15)
            sv_post_t = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
            sv_post_rgb = capture_player_rgb(cdp)
            sv_m_post = find_nearest_meta(meta["frames"], sv_post_t)
            sv_post_res = analyze_hide_region(sv_post_rgb, clean_board_rgb, sv_m_post, sprite_alpha, shadow_alpha)

            report["smart_visibility"] = {
                "occluded_status": sv_status_occluded.get("smartVisibilityState") if sv_status_occluded else None,
                "occluded_teacher_pixels": sv_occ_res["occluded_leak_pixels"],
                "settled_status": sv_status_visible.get("smartVisibilityState") if sv_status_visible else None,
                "settled_leak_pct": sv_post_res["leak_pct"],
            }

            if not sv_status_occluded or not sv_status_occluded.get("smartVisibilityState", {}).get("teacherVisible"):
                failures.append(f"Smart visibility should show teacher when board behind them is unseen: {sv_status_occluded}")
            if sv_occ_res["occluded_leak_pixels"] < 5000:
                failures.append(f"Smart visibility did not render teacher when occluded (occluded_leak_pixels={sv_occ_res['occluded_leak_pixels']})")
            if not sv_status_visible or sv_status_visible.get("smartVisibilityState", {}).get("teacherVisible"):
                failures.append(f"Smart visibility should hide teacher once board is visible and settled: {sv_status_visible}")
            if sv_post_res["leak_pct"] > 0.3:
                failures.append(f"Smart visibility failed to hide teacher after board became visible: {sv_post_res}")
        finally:
            p_cdp_sv.close()
            cdp.call("Target.closeTarget", {"targetId": p_tid_sv})

        # 7) Console, Extension Network Isolation & Uncaught Exception Gate
        report["console_errors"] = cdp.console_errors
        report["runtime_exceptions"] = cdp.runtime_exceptions
        report["segmenter_errors"] = stats_final.get("segErrorMessages", [])
        report["extension_network"] = {
            "observed_extension_targets": sorted(cdp.observed_extension_targets),
            "external_requests": cdp.extension_external_requests,
            "loading_failed": cdp.extension_network_failures,
            "http_errors": cdp.extension_http_errors,
        }

        if not cdp.observed_extension_targets:
            failures.append("No chrome-extension:// targets observed by CDP Network monitor")
        if cdp.extension_external_requests:
            failures.append(f"Extension initiated external network requests: {cdp.extension_external_requests}")
        if cdp.extension_network_failures:
            failures.append(f"Extension network loading failures detected: {cdp.extension_network_failures}")
        if cdp.extension_http_errors:
            failures.append(f"Extension HTTP >= 400 responses detected: {cdp.extension_http_errors}")
        if cdp.console_errors:
            failures.append(f"Console errors detected: {cdp.console_errors}")
        if cdp.runtime_exceptions:
            failures.append(f"Uncaught exceptions detected: {cdp.runtime_exceptions}")
        if stats_final.get("segErrorMessages"):
            failures.append(f"Segmenter errors detected: {stats_final['segErrorMessages']}")

        report["failures"] = failures
        (ARTIFACTS_DIR / f"{prefix}_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps(report, indent=2))

        if failures and not baseline_mode:
            return 1
        return 0
    finally:
        if cdp is not None:
            cdp.close()
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(ud, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description="Run Hugo Chrome E2E suite")
    parser.add_argument("--baseline", action="store_true", help="Record diagnostic failures without failing exit code")
    parser.add_argument("--r1-r2-only", action="store_true", help="Skip R3 student feature checks")
    args = parser.parse_args()
    sys.exit(run_e2e(baseline_mode=args.baseline, skip_r3=args.r1_r2_only))


if __name__ == "__main__":
    main()
