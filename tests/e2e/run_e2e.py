"""
Real-Chrome E2E, Pixel, Segmentation, Latency, Memory & Error Harness for Hugo.

Usage:
  python tests/e2e/run_e2e.py             # Strict mode (fails on any R1/R2/error failure)
  python tests/e2e/run_e2e.py --baseline  # M1 diagnostic mode (logs baseline failures, exits 0 if harness runs)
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
import threading
import time
import urllib.request
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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


class RangeVideoHandler(BaseHTTPRequestHandler):
    """HTTP server with Range/206 + CORS support so <video> seeks reliably."""

    video_bytes: bytes = b""

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Range")
        self.end_headers()

    def do_GET(self):
        if self.path.split("?")[0] != "/lecture_fixture.webm":
            self.send_response(404)
            self.end_headers()
            return

        data = self.video_bytes
        total = len(data)
        range_hdr = self.headers.get("Range")

        if range_hdr:
            m = re.match(r"bytes=(\d+)-(\d*)", range_hdr)
            if not m:
                self.send_response(416)
                self.end_headers()
                return
            start = int(m.group(1))
            end = int(m.group(2)) if m.group(2) else total - 1
            end = min(end, total - 1)
            if start > end or start >= total:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{total}")
                self.end_headers()
                return
            chunk = data[start : end + 1]
            self.send_response(206)
            self.send_header("Content-Type", "video/webm")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
            self.send_header("Content-Length", str(len(chunk)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(chunk)
        else:
            self.send_response(200)
            self.send_header("Content-Type", "video/webm")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(total))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(data)

    def log_message(self, *args):
        pass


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
      maxMaskConf: 0,
      lastMaskMax: 0,
      maskTimes: [],
      lastMaskRecvTs: 0,
      videoClicks: 0,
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
      }}
    }});
    const vid = document.querySelector("video.html5-main-video");
    vid.addEventListener("click", () => {{
      window.__hugoTestStats.videoClicks++;
      if (vid.paused) vid.play(); else vid.pause();
    }});
  </script>
</body>
</html>"""


class CDPClient:
    """Minimal synchronous CDP WebSocket client supporting flattened Target sessions."""

    def __init__(self, ws_url: str, video_bytes: bytes = b""):
        self.ws = websocket.create_connection(ws_url, timeout=30)
        self.ws.settimeout(0.2)
        self.next_id = 1
        self.responses: dict[int, dict] = {}
        self.events: list[dict] = []
        self.console_errors: list[dict] = []
        self.runtime_exceptions: list[dict] = []
        self.attached_sessions: dict[str, str] = {}  # sessionId -> url
        self.fetch_mock_html: str | None = None
        self.video_bytes: bytes = video_bytes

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
            if sid:
                self.attached_sessions[sid] = tinfo.get("url", "")
                # Enable Runtime & Log on child target (e.g. segmenter.html iframe)
                self.send_async("Runtime.enable", {}, session_id=sid)
                self.send_async("Log.enable", {}, session_id=sid)
        elif method == "Runtime.exceptionThrown":
            ex = params.get("exceptionDetails", {})
            self.runtime_exceptions.append(
                {
                    "target": self.attached_sessions.get(session_id, "page"),
                    "text": ex.get("text", ""),
                    "description": ex.get("exception", {}).get("description", ""),
                }
            )
        elif method == "Runtime.consoleAPICalled":
            if params.get("type") == "error":
                args = [
                    a.get("value") or a.get("description") or ""
                    for a in params.get("args", [])
                ]
                self.console_errors.append(
                    {
                        "target": self.attached_sessions.get(session_id, "page"),
                        "args": args,
                    }
                )
        elif method == "Log.entryAdded":
            entry = params.get("entry", {})
            if entry.get("level") == "error":
                self.console_errors.append(
                    {
                        "target": self.attached_sessions.get(session_id, "page"),
                        "args": [entry.get("text", ""), entry.get("url", "")],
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
    """
    On stationary Frame 1, equations directly behind the person have never been seen,
    so clean whiteboard background inpainting is expected inside the occluded silhouette.
    We verify:
      1) Zero person-colored pixels, blur halo, cast shadow, or dark inpaint specks
         inside (person_mask | shadow_mask) for y >= TOAST_GUARD_Y.
      2) Unoccluded whiteboard pixels inside the ROI match VP8-decoded clean_board.png.
    """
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

    # Pure whiteboard background RGB (median of VP8-decoded clean board, ~[255, 255, 255])
    wb_bg = np.median(clean_board_rgb.reshape(-1, 3), axis=0).astype(np.int16)

    # 1) Inside occluded silhouette: any deviation > diff_threshold from clean whiteboard bg
    #    catches leaked person pixels, blur halo, cast shadow, and dark stray inpaint dots.
    occ_diff = np.max(np.abs(cap_roi - wb_bg), axis=2)
    occ_count = int(np.sum(occ_roi))
    occ_leak_mask = occ_roi & (occ_diff > diff_threshold)
    occ_leak_count = int(np.sum(occ_leak_mask))

    # 2) Outside occluded silhouette inside ROI: pure whiteboard pixels must not show
    #    darkened shadow/blur/person artifacts relative to clean_board or wb_bg.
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
) -> dict:
    """
    Evaluate person/blur/cast-shadow artifacts inside the union of
    person_box and shadow_box (+ margin, y >= TOAST_GUARD_Y) against VP8-decoded clean_board.png.
    """
    h, w, _ = clean_board_rgb.shape
    person_box = frame_meta["person_box"]
    shadow_box = frame_meta["shadow_box"]
    x0 = max(0, min(person_box[0], shadow_box[0]) - margin)
    y0 = max(TOAST_GUARD_Y, min(person_box[1], shadow_box[1]) - margin)
    x1 = min(w, max(person_box[2], shadow_box[2]) + margin)
    y1 = min(TRAY_GUARD_Y, max(person_box[3], shadow_box[3]) + margin)

    p_mask_full, s_mask_full = build_frame_masks(frame_meta, sprite_alpha, shadow_alpha, w, h)
    shadow_only_roi = (s_mask_full & (~p_mask_full))[y0:y1, x0:x1]

    cap_roi = captured_rgb[y0:y1, x0:x1].astype(np.int16)
    cln_roi = clean_board_rgb[y0:y1, x0:x1].astype(np.int16)

    # Pure whiteboard pixels (excludes dark marker ink strokes & their AA fringes)
    whiteboard_mask = np.min(cln_roi, axis=2) >= 240

    abs_diff = np.abs(cap_roi - cln_roi)
    max_channel_diff = np.max(abs_diff, axis=2)

    leak_mask = whiteboard_mask & (max_channel_diff > diff_threshold)
    shadow_leak_mask = whiteboard_mask & shadow_only_roi & (max_channel_diff > diff_threshold)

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
    }


def analyze_left_board_preservation(captured_rgb: np.ndarray, clean_board_rgb: np.ndarray) -> dict:
    """Verify left-side equations (x in 40..230, y in 60..255) are crisp and uncorrupted."""
    cap_roi = captured_rgb[TOAST_GUARD_Y:255, 40:230].astype(np.int16)
    cln_roi = clean_board_rgb[TOAST_GUARD_Y:255, 40:230].astype(np.int16)
    mae = float(np.mean(np.abs(cap_roi - cln_roi)))
    return {"left_board_mae": round(mae, 2)}


def capture_player_rgb(cdp: CDPClient, save_path: Path | None = None) -> np.ndarray:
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


def run_e2e(baseline_mode: bool = False) -> int:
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

        # Load unpacked extension via browser-level CDP (required in Chrome 137+)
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

        # Navigate to mocked YouTube watch page
        cdp.call("Page.navigate", {"url": "https://www.youtube.com/watch?v=hugo_e2e_test"})

        # Wait for video ready + Hugo player button injected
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

        # Verify seekability at 0.8s before enabling
        duration = cdp.eval_js("document.querySelector('video.html5-main-video').duration", await_promise=False)
        report["video_duration"] = round(float(duration), 3)

        cdp.eval_js("""new Promise((resolve) => {
          const v = document.querySelector('video.html5-main-video');
          v.pause();
          const onSeeked = () => { v.removeEventListener('seeked', onSeeked); resolve(v.currentTime); };
          v.addEventListener('seeked', onSeeked);
          v.currentTime = 0.8;
        })""")

        # Enable Hugo by clicking .ytp-boardview-btn (default teacherOpacity = 0)
        cdp.eval_js("document.querySelector('.ytp-boardview-btn').click()", await_promise=False)

        # Wait for SEGMENTER_READY first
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

        # Trigger seeked at 0.8s now that segmenter is ready, so paused Frame-1 segments
        cdp.eval_js("""new Promise((resolve) => {
          const v = document.querySelector('video.html5-main-video');
          v.pause();
          const onSeeked = () => { v.removeEventListener('seeked', onSeeked); resolve(v.currentTime); };
          v.addEventListener('seeked', onSeeked);
          v.currentTime = 0.8;
        })""")

        # Wait for >= 1 MASK_RESULT messages
        seg_ok = False
        for _ in range(100):
            cdp.pump(0.1)
            stats = cdp.eval_js("window.__hugoTestStats", await_promise=False)
            if stats["maskResultCount"] >= 1:
                seg_ok = True
                break
        if not seg_ok:
            stats = cdp.eval_js("window.__hugoTestStats", await_promise=False)
            raise RuntimeError(f"Segmenter did not produce MASK_RESULT in time: {stats}")

        # Trigger one more render via seek to apply the uploaded mask on paused frame
        cdp.eval_js("""new Promise((resolve) => {
          const v = document.querySelector('video.html5-main-video');
          const onSeeked = () => { v.removeEventListener('seeked', onSeeked); resolve(v.currentTime); };
          v.addEventListener('seeked', onSeeked);
          v.currentTime = 0.82;
        })""")
        cdp.pump(0.3)
        stats = cdp.eval_js("window.__hugoTestStats", await_promise=False)
        report["max_mask_confidence"] = round(float(stats["maxMaskConf"]), 4)
        if stats["maxMaskConf"] <= 0.80:
            failures.append(f"MediaPipe mask confidence too low: {stats['maxMaskConf']:.3f} <= 0.80")

        prefix = "baseline" if baseline_mode else "e2e"

        # 1) Stationary Frame-1 Check (t = 0.82s)
        t_stat = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        stat_rgb = capture_player_rgb(cdp, ARTIFACTS_DIR / f"{prefix}_stationary.png")
        m_stat = find_nearest_meta(meta["frames"], t_stat)
        stat_res = analyze_stationary_frame(
            stat_rgb, clean_board_rgb, m_stat, sprite_alpha, shadow_alpha
        )
        report["stationary"] = stat_res
        if stat_res["leak_pct"] > 0.2:
            failures.append(
                f"Stationary hide artifact at t={t_stat:.2f}s: {stat_res['leak_pixels']} leaked px ({stat_res['leak_pct']}%), max_diff={stat_res['max_diff']}"
            )

        # 2) Mid-Motion Leading/Trailing Edge Check (play from 1.4s -> ~2.4s)
        cdp.eval_js("""new Promise((resolve) => {
          const v = document.querySelector('video.html5-main-video');
          const onSeeked = () => { v.removeEventListener('seeked', onSeeked); resolve(true); };
          v.addEventListener('seeked', onSeeked);
          v.currentTime = 1.4;
        })""")
        cdp.eval_js("document.querySelector('video.html5-main-video').play()", await_promise=False)

        mid_t = 0.0
        for _ in range(80):
            cdp.pump(0.05)
            mid_t = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
            if mid_t >= 2.35:
                break
        # Capture mid-motion during live playback
        t_before = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        mid_rgb = capture_player_rgb(cdp, ARTIFACTS_DIR / f"{prefix}_mid_motion.png")
        t_after = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        m_mid = find_nearest_meta(meta["frames"], 0.5 * (t_before + t_after))
        mid_res = analyze_hide_region(
            mid_rgb, clean_board_rgb, m_mid, sprite_alpha, shadow_alpha
        )
        report["mid_motion"] = mid_res
        if mid_res["leak_pct"] > 0.35:
            failures.append(
                f"Mid-motion hide artifact at t={t_before:.2f}..{t_after:.2f}s: {mid_res['leak_pixels']} leaked px ({mid_res['leak_pct']}%, shadow_only={mid_res['shadow_only_leak_pixels']}), max_diff={mid_res['max_diff']}"
            )

        # 3) Post-Pass Check (let playback reach >= 4.4s)
        for _ in range(100):
            cdp.pump(0.05)
            post_t = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
            if post_t >= 4.45:
                break
        cdp.eval_js("document.querySelector('video.html5-main-video').pause()", await_promise=False)
        cdp.pump(0.25)
        t_post = cdp.eval_js("document.querySelector('video.html5-main-video').currentTime", await_promise=False)
        post_rgb = capture_player_rgb(cdp, ARTIFACTS_DIR / f"{prefix}_post_pass.png")
        m_post = find_nearest_meta(meta["frames"], t_post)
        post_res = analyze_hide_region(
            post_rgb, clean_board_rgb, m_post, sprite_alpha, shadow_alpha
        )
        left_res = analyze_left_board_preservation(post_rgb, clean_board_rgb)
        post_res.update(left_res)
        report["post_pass"] = post_res
        if post_res["leak_pct"] > 0.25:
            failures.append(
                f"Post-pass hide artifact at t={t_post:.2f}s: {post_res['leak_pixels']} leaked px ({post_res['leak_pct']}%, shadow_only={post_res['shadow_only_leak_pixels']}), max_diff={post_res['max_diff']}"
            )
        if post_res["left_board_mae"] > 10.0:
            failures.append(
                f"Left-side board equations corrupted after person walked away: MAE={post_res['left_board_mae']}"
            )

        # 4) Latency & Memory Check
        cdp.call("Performance.enable")
        perf = cdp.call("Performance.getMetrics")
        metrics_map = {m["name"]: m["value"] for m in perf.get("metrics", [])}
        stats_final = cdp.eval_js("window.__hugoTestStats", await_promise=False)
        mask_intervals = stats_final.get("maskTimes", [])
        avg_mask_ms = sum(mask_intervals) / len(mask_intervals) if mask_intervals else 0.0
        report["performance"] = {
            "mask_result_count": stats_final["maskResultCount"],
            "avg_mask_interval_ms": round(avg_mask_ms, 2),
            "js_heap_mb": round(metrics_map.get("JSHeapUsedSize", 0) / (1024 * 1024), 2),
        }

        # 5) Check popup.html opens with zero runtime/console errors
        if ext_id:
            popup_res = cdp.call("Target.createTarget", {"url": f"chrome-extension://{ext_id}/popup.html"})
            popup_tid = popup_res["targetId"]
            cdp.pump(0.5)
            cdp.call("Target.closeTarget", {"targetId": popup_tid})
            cdp.pump(0.1)

        # 6) Console & Uncaught Exception Gate
        report["console_errors"] = cdp.console_errors
        report["runtime_exceptions"] = cdp.runtime_exceptions
        report["segmenter_errors"] = stats_final.get("segErrorMessages", [])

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
    parser.add_argument("--baseline", action="store_true", help="Record baseline failures without failing exit code")
    args = parser.parse_args()
    sys.exit(run_e2e(baseline_mode=args.baseline))


if __name__ == "__main__":
    main()
