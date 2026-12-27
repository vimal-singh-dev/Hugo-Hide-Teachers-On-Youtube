"""
Generate a seekable 6.0s synthetic lecture WebM video (640x360 @ 30fps, VP8)
with a whiteboard background, crisp marker equations, a richly shaded
human lecturer bust/torso, and a soft cast shadow moving across the board.

Outputs (in tests/artifacts/):
  - lecture_fixture.webm   (seekable VP8 WebM with Cues index + Duration)
  - clean_board.png        (ground-truth unobstructed whiteboard frame)
  - lecture_fixture.json   (timeline & bounding boxes for pixel assertions)
"""

import argparse
import base64
import json
import math
import os
import shutil
import socket
import struct
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont
import websocket

WIDTH = 640
HEIGHT = 360
FPS = 30
DURATION_SEC = 6.0
NUM_FRAMES = int(FPS * DURATION_SEC)  # 180 frames
KEYFRAME_INTERVAL = 15  # 0.5s GOP for crisp seeking

REPO_ROOT = Path(__file__).resolve().parents[2]
ARTIFACTS_DIR = REPO_ROOT / "tests" / "artifacts"


def find_chrome():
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


def load_font(size: int):
    font_candidates = [
        r"C:\Windows\Fonts\consolab.ttf",
        r"C:\Windows\Fonts\arialbd.ttf",
        r"C:\Windows\Fonts\arial.ttf",
        r"C:\Windows\Fonts\segoeui.ttf",
    ]
    for p in font_candidates:
        if os.path.isfile(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                pass
    return ImageFont.load_default()


def render_clean_whiteboard() -> Image.Image:
    """Render a crisp 640x360 whiteboard with grid lines and marker equations."""
    img = Image.new("RGB", (WIDTH, HEIGHT), (244, 246, 248))
    draw = ImageDraw.Draw(img)

    # Subtle whiteboard border & tray
    draw.rectangle([0, 0, WIDTH - 1, HEIGHT - 1], outline=(205, 212, 220), width=4)
    draw.rectangle([0, HEIGHT - 10, WIDTH, HEIGHT], fill=(210, 215, 222))

    # Faint grid lines
    for x in range(40, WIDTH, 40):
        draw.line([(x, 8), (x, HEIGHT - 12)], fill=(230, 235, 240), width=1)
    for y in range(40, HEIGHT - 10, 40):
        draw.line([(8, y), (WIDTH - 8, y)], fill=(230, 235, 240), width=1)

    f_title = load_font(24)
    f_eq = load_font(20)
    f_small = load_font(15)

    # Left-side equations (behind stationary Frame-1 person at t in [0, 1.5s])
    draw.text((42, 42), "1. Eigenvalue Eq:", fill=(22, 58, 128), font=f_title)
    draw.text((52, 92), "A v = lambda v", fill=(20, 28, 38), font=f_eq)
    draw.text((52, 134), "det(A - lambda I) = 0", fill=(165, 32, 32), font=f_eq)
    draw.rectangle([44, 178, 228, 250], outline=(35, 110, 70), width=2)
    draw.text((56, 198), "Null(A - lI) != {0}", fill=(35, 110, 70), font=f_small)

    # Center equations (crossed during walk t in [1.5s, 3.5s])
    draw.text((255, 42), "2. Calculus:", fill=(22, 58, 128), font=f_title)
    draw.text((258, 96), "I = S_a^b f(x) dx", fill=(20, 28, 38), font=f_eq)
    draw.text((258, 142), "= F(b) - F(a)", fill=(20, 28, 38), font=f_eq)
    # Draw simple parabola graph on center-bottom
    draw.line([(262, 265), (390, 265)], fill=(45, 55, 70), width=2)
    draw.line([(280, 195), (280, 280)], fill=(45, 55, 70), width=2)
    pts = [(280 + i * 5, int(260 - 0.04 * (i * 5 - 50) ** 2 + 12)) for i in range(21)]
    draw.line(pts, fill=(28, 95, 190), width=3)

    # Right-side equations (partially occluded at t in [3.5s, 6.0s])
    draw.text((442, 42), "3. Maxwell:", fill=(22, 58, 128), font=f_title)
    draw.text((446, 96), "div E = rho / e0", fill=(20, 28, 38), font=f_eq)
    draw.text((446, 142), "curl B = u0 J", fill=(165, 32, 32), font=f_eq)
    draw.text((446, 198), "c = 1 / sqrt(u0 e0)", fill=(20, 28, 38), font=f_small)

    return img


def build_lecturer_sprite(scale: int = 2) -> tuple[Image.Image, Image.Image]:
    """
    Build a high-detail, richly shaded human lecturer RGBA sprite + silhouette alpha
    at 2x resolution then downsample with LANCZOS for realistic anti-aliased edges.
    """
    sw = 180 * scale
    sh = 290 * scale
    canvas = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))

    # Build coordinate grids for smooth 3D-shaded skin, hair, and clothing
    yy, xx = np.mgrid[0:sh, 0:sw].astype(np.float32)
    cx = sw * 0.50

    rgba = np.zeros((sh, sw, 4), dtype=np.float32)

    # --- Torso / Blazer / Collared Shirt ---
    # Shoulder curve from y=118*scale down to bottom sh
    shoulder_y = 122.0 * scale
    dy_torso = np.maximum(0.0, yy - shoulder_y)
    # Shoulder width widens rapidly then settles
    half_w = (36.0 + 48.0 * np.tanh(dy_torso / (22.0 * scale))) * scale
    in_torso = (yy >= shoulder_y) & (np.abs(xx - cx) <= half_w)

    # Round top of shoulders smoothly
    shoulder_ellipse = (((xx - cx) / (84.0 * scale)) ** 2 + ((yy - (shoulder_y + 44 * scale)) / (46.0 * scale)) ** 2) <= 1.0
    torso_mask = ((yy >= shoulder_y + 34 * scale) & (np.abs(xx - cx) <= 84.0 * scale)) | (
        (yy >= shoulder_y) & shoulder_ellipse
    )

    # Directional lighting from upper-left (-0.45, -0.35, 0.82)
    nx_t = np.clip((xx - cx) / (84.0 * scale), -1.0, 1.0)
    nz_t = np.sqrt(np.maximum(0.05, 1.0 - nx_t * nx_t))
    shade_t = np.clip(0.58 + 0.42 * (-0.38 * nx_t + 0.85 * nz_t), 0.28, 1.05)

    # Subtle fabric fold waves
    fold = 1.0 + 0.06 * np.sin((xx - cx) * 0.09 / scale + yy * 0.03 / scale)
    # Dark navy blazer base
    jacket_r = 28.0 * shade_t * fold
    jacket_g = 42.0 * shade_t * fold
    jacket_b = 72.0 * shade_t * fold

    rgba[torso_mask, 0] = jacket_r[torso_mask]
    rgba[torso_mask, 1] = jacket_g[torso_mask]
    rgba[torso_mask, 2] = jacket_b[torso_mask]
    rgba[torso_mask, 3] = 255.0

    # Inner white/light-blue collared shirt V-opening
    v_width = np.maximum(0.0, (24.0 * scale) - (yy - shoulder_y) * 0.34)
    in_shirt = torso_mask & (yy < shoulder_y + 72 * scale) & (np.abs(xx - cx) <= v_width)
    shirt_shade = np.clip(0.84 + 0.14 * nz_t, 0.72, 1.0)
    rgba[in_shirt, 0] = 225.0 * shirt_shade[in_shirt]
    rgba[in_shirt, 1] = 232.0 * shirt_shade[in_shirt]
    rgba[in_shirt, 2] = 242.0 * shirt_shade[in_shirt]

    # --- Neck ---
    neck_w = 18.5 * scale
    in_neck = (yy >= 88 * scale) & (yy <= 134 * scale) & (np.abs(xx - cx) <= neck_w)
    nx_n = np.clip((xx - cx) / neck_w, -1.0, 1.0)
    nz_n = np.sqrt(np.maximum(0.05, 1.0 - nx_n * nx_n))
    # Chin shadow under jawline
    chin_shadow = np.clip((yy - 95 * scale) / (26 * scale), 0.55, 1.0)
    neck_shade = np.clip((0.56 + 0.44 * (-0.35 * nx_n + 0.85 * nz_n)) * chin_shadow, 0.35, 1.0)
    rgba[in_neck, 0] = 224.0 * neck_shade[in_neck]
    rgba[in_neck, 1] = 170.0 * neck_shade[in_neck]
    rgba[in_neck, 2] = 140.0 * neck_shade[in_neck]
    rgba[in_neck, 3] = 255.0

    # --- Ears ---
    for side in (-1, 1):
        ex = cx + side * 31.0 * scale
        ey = 68.0 * scale
        in_ear = (((xx - ex) / (7.5 * scale)) ** 2 + ((yy - ey) / (12.0 * scale)) ** 2) <= 1.0
        rgba[in_ear, 0] = 205.0
        rgba[in_ear, 1] = 152.0
        rgba[in_ear, 2] = 124.0
        rgba[in_ear, 3] = 255.0

    # --- Head / Face (3D shaded ellipsoid) ---
    head_cy = 63.0 * scale
    head_rx = 30.5 * scale
    head_ry = 40.5 * scale
    # Slight jaw taper for realistic face silhouette
    jaw_taper = np.where(yy > head_cy, 1.0 - 0.16 * np.clip((yy - head_cy) / head_ry, 0.0, 1.0), 1.0)
    nx_h = (xx - cx) / (head_rx * jaw_taper)
    ny_h = (yy - head_cy) / head_ry
    r2_h = nx_h * nx_h + ny_h * ny_h
    in_head = r2_h <= 1.0
    nz_h = np.sqrt(np.maximum(0.02, 1.0 - np.minimum(1.0, r2_h)))

    # Warm skin lighting with subtle specular cheek/forehead highlight
    dot = -0.35 * nx_h - 0.25 * ny_h + 0.88 * nz_h
    skin_shade = np.clip(0.55 + 0.48 * dot, 0.38, 1.05)
    # Cheek warmth
    cheek_warm = np.exp(-(((np.abs(xx - cx) - 14 * scale) / (10 * scale)) ** 2 + ((yy - 72 * scale) / (8 * scale)) ** 2))
    rgba[in_head, 0] = np.clip(232.0 * skin_shade[in_head] + 12.0 * cheek_warm[in_head], 0, 255)
    rgba[in_head, 1] = np.clip(178.0 * skin_shade[in_head], 0, 255)
    rgba[in_head, 2] = np.clip(146.0 * skin_shade[in_head], 0, 255)
    rgba[in_head, 3] = 255.0

    # --- Hair (full crown + side temples) ---
    hair_cy = 48.0 * scale
    in_hair_outer = (((xx - cx) / (34.5 * scale)) ** 2 + ((yy - hair_cy) / (35.5 * scale)) ** 2) <= 1.0
    hair_cut = (yy < 64.0 * scale) & ((yy < 40.0 * scale) | (np.abs(xx - cx) > 22.0 * scale) | (yy < (36.0 + 4.0 * np.sin((xx - cx) * 0.12 / scale)) * scale))
    in_hair = in_hair_outer & hair_cut
    hair_wave = 0.82 + 0.18 * np.sin(xx * 0.22 / scale + yy * 0.08 / scale)
    hair_spec = np.exp(-((yy - 28 * scale) / (8 * scale)) ** 2) * 0.22
    rgba[in_hair, 0] = np.clip((38.0 + 55.0 * hair_spec[in_hair]) * hair_wave[in_hair], 0, 255)
    rgba[in_hair, 1] = np.clip((28.0 + 40.0 * hair_spec[in_hair]) * hair_wave[in_hair], 0, 255)
    rgba[in_hair, 2] = np.clip((24.0 + 35.0 * hair_spec[in_hair]) * hair_wave[in_hair], 0, 255)
    rgba[in_hair, 3] = 255.0

    # Convert to PIL for crisp facial detail + smooth downsampling
    sprite_hi = Image.fromarray(np.clip(rgba, 0, 255).astype(np.uint8), mode="RGBA")
    d = ImageDraw.Draw(sprite_hi)

    # Eyebrows
    for side in (-1, 1):
        bx = cx + side * 12 * scale
        by = 53 * scale
        d.arc(
            [bx - 7 * scale, by - 3 * scale, bx + 7 * scale, by + 4 * scale],
            start=195,
            end=345,
            fill=(35, 25, 20, 255),
            width=max(2, int(2.5 * scale)),
        )

    # Eyes (sclera + iris + pupil + highlight)
    for side in (-1, 1):
        ex = cx + side * 12 * scale
        ey = 60 * scale
        d.ellipse([ex - 5.5 * scale, ey - 3 * scale, ex + 5.5 * scale, ey + 3 * scale], fill=(242, 240, 238, 255))
        d.ellipse([ex - 2.8 * scale, ey - 2.8 * scale, ex + 2.8 * scale, ey + 2.8 * scale], fill=(62, 44, 34, 255))
        d.ellipse([ex - 1.4 * scale, ey - 1.4 * scale, ex + 1.4 * scale, ey + 1.4 * scale], fill=(15, 12, 12, 255))
        d.ellipse([ex - 0.8 * scale, ey - 1.6 * scale, ex + 0.4 * scale, ey - 0.4 * scale], fill=(255, 255, 255, 255))
        # Upper eyelid line
        d.arc([ex - 6 * scale, ey - 3.5 * scale, ex + 6 * scale, ey + 3 * scale], start=190, end=350, fill=(40, 28, 24, 255), width=max(1, scale))

    # Nose shading
    d.polygon(
        [
            (cx, 60 * scale),
            (cx - 4 * scale, 75 * scale),
            (cx + 4 * scale, 75 * scale),
        ],
        fill=(196, 144, 118, 120),
    )
    d.ellipse([cx - 4.5 * scale, 72 * scale, cx + 4.5 * scale, 77 * scale], fill=(212, 158, 130, 180))

    # Natural lips
    d.polygon(
        [
            (cx - 9 * scale, 84 * scale),
            (cx - 3 * scale, 82 * scale),
            (cx, 83 * scale),
            (cx + 3 * scale, 82 * scale),
            (cx + 9 * scale, 84 * scale),
            (cx, 85.5 * scale),
        ],
        fill=(172, 92, 88, 235),
    )
    d.polygon(
        [
            (cx - 8.5 * scale, 84.5 * scale),
            (cx + 8.5 * scale, 84.5 * scale),
            (cx + 5 * scale, 88 * scale),
            (cx - 5 * scale, 88 * scale),
        ],
        fill=(194, 108, 102, 235),
    )

    # Downsample 2x -> 1x for natural anti-aliased silhouette
    sprite = sprite_hi.resize((180, 290), Image.Resampling.LANCZOS)

    # Soft cast shadow mask derived from silhouette
    alpha_only = sprite.split()[3]
    shadow_img = Image.new("RGBA", (220, 310), (0, 0, 0, 0))
    shadow_alpha = Image.new("L", (220, 310), 0)
    shadow_alpha.paste(alpha_only, (20, 10))
    shadow_alpha = shadow_alpha.filter(ImageFilter.GaussianBlur(radius=9))
    # Semi-transparent dark shadow (~38% darkness peak)
    shadow_arr = np.array(shadow_alpha, dtype=np.float32) * 0.40
    shadow_rgba = np.zeros((310, 220, 4), dtype=np.uint8)
    shadow_rgba[..., 0] = 22
    shadow_rgba[..., 1] = 26
    shadow_rgba[..., 2] = 34
    shadow_rgba[..., 3] = np.clip(shadow_arr, 0, 255).astype(np.uint8)
    shadow_img = Image.fromarray(shadow_rgba, mode="RGBA")

    return sprite, shadow_img


def lecturer_center_x(t_sec: float) -> float:
    if t_sec <= 1.5:
        return 155.0
    if t_sec >= 3.5:
        return 485.0
    u = (t_sec - 1.5) / 2.0
    # Smoothstep ease for natural walking motion
    u_smooth = u * u * (3.0 - 2.0 * u)
    return 155.0 + (485.0 - 155.0) * u_smooth


def compose_frame(
    board: Image.Image,
    sprite: Image.Image,
    shadow: Image.Image,
    frame_idx: int,
    rng: np.random.Generator,
) -> tuple[Image.Image, dict]:
    t_sec = frame_idx / FPS
    cx = lecturer_center_x(t_sec)
    # Subtle natural vertical bob while walking
    walk_bob = 0.0
    if 1.5 < t_sec < 3.5:
        walk_bob = 3.0 * abs(math.sin((t_sec - 1.5) * math.pi * 4.0))

    top_y = int(round(HEIGHT - sprite.height + walk_bob))
    left_x = int(round(cx - sprite.width / 2))

    # Cast shadow offset +28px right, +8px down
    sh_left = left_x + 28 - 20
    sh_top = top_y + 8 - 10

    frame = board.copy().convert("RGBA")
    frame.alpha_composite(shadow, dest=(sh_left, sh_top))
    frame.alpha_composite(sprite, dest=(left_x, top_y))

    rgb = np.array(frame.convert("RGB"), dtype=np.int16)
    # Subtle realistic sensor grain (stddev ~1.5)
    noise = rng.normal(0.0, 1.5, size=rgb.shape).astype(np.int16)
    rgb = np.clip(rgb + noise, 0, 255).astype(np.uint8)

    meta = {
        "frame": frame_idx,
        "t": round(t_sec, 4),
        "left_x": left_x,
        "top_y": top_y,
        "sh_left": sh_left,
        "sh_top": sh_top,
        "person_box": [max(0, left_x), max(0, top_y), min(WIDTH, left_x + sprite.width), HEIGHT],
        "shadow_box": [
            max(0, sh_left),
            max(0, sh_top),
            min(WIDTH, sh_left + shadow.width),
            HEIGHT,
        ],
    }
    return Image.fromarray(rgb, mode="RGB"), meta


# --- Pure-Python Seekable WebM Muxer (EBML) ---

def _vint_size(n: int) -> bytes:
    """Encode EBML element data size (1..8 bytes)."""
    for width in range(1, 9):
        max_val = (1 << (7 * width)) - 2
        if n <= max_val:
            val = n | (1 << (7 * width))
            return val.to_bytes(width, "big")
    raise ValueError(f"EBML size too large: {n}")


def _elem(tag_bytes: bytes, payload: bytes) -> bytes:
    return tag_bytes + _vint_size(len(payload)) + payload


def _uint_bytes(val: int) -> bytes:
    if val == 0:
        return b"\x00"
    nbytes = (val.bit_length() + 7) // 8
    return val.to_bytes(nbytes, "big")


def _vint_num(val: int) -> bytes:
    """Encode EBML unsigned vint (used for TrackNumber in SimpleBlock)."""
    for width in range(1, 5):
        limit = (1 << (7 * width)) - 2
        if val <= limit:
            return (val | (1 << (7 * width))).to_bytes(width, "big")
    raise ValueError(val)


def mux_vp8_webm(chunks: list[dict], width: int, height: int, duration_ms: float) -> bytes:
    """
    Mux encoded VP8 chunks ({timestamp_ms, keyframe, data}) into a seekable WebM
    with Segment.Info.Duration and Segment.Cues pointing to every keyframe Cluster.
    """
    ebml_header = _elem(
        b"\x1a\x45\xdf\xa3",
        b"".join(
            [
                _elem(b"\x42\x86", b"\x01"),  # EBMLVersion = 1
                _elem(b"\x42\xf7", b"\x01"),  # EBMLReadVersion = 1
                _elem(b"\x42\xf2", b"\x04"),  # EBMLMaxIDLength = 4
                _elem(b"\x42\xf3", b"\x08"),  # EBMLMaxSizeLength = 8
                _elem(b"\x42\x82", b"webm"),  # DocType
                _elem(b"\x42\x87", b"\x02"),  # DocTypeVersion = 2
                _elem(b"\x42\x85", b"\x02"),  # DocTypeReadVersion = 2
            ]
        ),
    )

    info_elem = _elem(
        b"\x15\x49\xa9\x66",
        b"".join(
            [
                _elem(b"\x2a\xd7\xb1", _uint_bytes(1_000_000)),  # TimecodeScale = 1ms
                _elem(b"\x44\x89", struct.pack(">d", float(duration_ms))),  # Duration (float64)
                _elem(b"\x4d\x80", b"hugo-e2e-muxer"),  # MuxingApp
                _elem(b"\x57\x41", b"hugo-e2e-muxer"),  # WritingApp
            ]
        ),
    )

    video_elem = _elem(
        b"\xe0",
        b"".join(
            [
                _elem(b"\xb0", _uint_bytes(width)),  # PixelWidth
                _elem(b"\xba", _uint_bytes(height)),  # PixelHeight
            ]
        ),
    )
    track_entry = _elem(
        b"\xae",
        b"".join(
            [
                _elem(b"\xd7", b"\x01"),  # TrackNumber = 1
                _elem(b"\x73\xc5", b"\x01"),  # TrackUID = 1
                _elem(b"\x83", b"\x01"),  # TrackType = 1 (video)
                _elem(b"\x86", b"V_VP8"),  # CodecID
                video_elem,
            ]
        ),
    )
    tracks_elem = _elem(b"\x16\x54\xae\x6b", track_entry)

    # Group chunks into Clusters starting on each keyframe
    clusters_chunks: list[list[dict]] = []
    for ch in chunks:
        if ch["keyframe"] or not clusters_chunks:
            clusters_chunks.append([ch])
        else:
            clusters_chunks[-1].append(ch)

    segment_body_prefix = info_elem + tracks_elem
    cluster_bytes_list: list[bytes] = []
    cue_points: list[bytes] = []
    offset_in_segment = len(segment_body_prefix)

    for grp in clusters_chunks:
        cluster_ts = grp[0]["timestamp_ms"]
        blocks = [_elem(b"\xe7", _uint_bytes(cluster_ts))]
        for ch in grp:
            rel_ts = ch["timestamp_ms"] - cluster_ts
            flags = 0x80 if ch["keyframe"] else 0x00
            header = _vint_num(1) + struct.pack(">hB", rel_ts, flags)
            blocks.append(_elem(b"\xa3", header + ch["data"]))
        cluster_elem = _elem(b"\x1f\x43\xb6\x75", b"".join(blocks))
        cluster_bytes_list.append(cluster_elem)

        # Record CuePoint for this cluster's keyframe
        cue_track_pos = _elem(
            b"\xb7",
            b"".join(
                [
                    _elem(b"\xf7", b"\x01"),  # CueTrack = 1
                    _elem(b"\xf1", _uint_bytes(offset_in_segment)),  # CueClusterPosition
                ]
            ),
        )
        cue_point = _elem(
            b"\xbb",
            b"".join(
                [
                    _elem(b"\xb3", _uint_bytes(cluster_ts)),  # CueTime
                    cue_track_pos,
                ]
            ),
        )
        cue_points.append(cue_point)
        offset_in_segment += len(cluster_elem)

    cues_elem = _elem(b"\x1c\x53\xbb\x6b", b"".join(cue_points))
    segment_payload = segment_body_prefix + b"".join(cluster_bytes_list) + cues_elem
    segment_elem = _elem(b"\x18\x53\x80\x67", segment_payload)
    return ebml_header + segment_elem


def encode_frames_with_chrome_vp8(
    frames_rgb_bytes: list[bytes], clean_board_rgba: bytes
) -> tuple[list[dict], bytes]:
    """
    Use headless Chrome WebCodecs VideoEncoder (VP8) to encode deterministic frames,
    and decode the clean whiteboard frame via VideoDecoder so clean_board.png matches
    the exact VP8-decoded color space.
    """
    encoded_chunks: list[dict] = []
    decoded_clean_rgba: list[bytes] = []
    done_event = threading.Event()
    frame_map = {i: frames_rgb_bytes[i] for i in range(len(frames_rgb_bytes))}
    frame_map[-1] = clean_board_rgba

    html_page = f"""<!doctype html>
<html><body>
<script>
window.runEncode = async function(totalFrames, w, h, fps, keyEvery) {{
  const chunks = [];
  let encError = null;
  const enc = new VideoEncoder({{
    output: (chunk) => {{
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      let bin = '';
      const step = 0x8000;
      for (let i = 0; i < buf.length; i += step) {{
        bin += String.fromCharCode(...buf.subarray(i, i + step));
      }}
      chunks.push({{
        timestamp_ms: Math.round(chunk.timestamp / 1000),
        keyframe: chunk.type === 'key',
        b64: btoa(bin)
      }});
    }},
    error: (e) => {{ encError = String(e); }}
  }});
  enc.configure({{
    codec: 'vp8',
    width: w,
    height: h,
    bitrate: 1800000,
    framerate: fps
  }});
  for (let i = 0; i < totalFrames; i++) {{
    const resp = await fetch('/frame/' + i);
    const ab = await resp.arrayBuffer();
    const vf = new VideoFrame(ab, {{
      format: 'RGBA',
      codedWidth: w,
      codedHeight: h,
      timestamp: Math.round((i * 1000000) / fps),
      duration: Math.round(1000000 / fps)
    }});
    enc.encode(vf, {{ keyFrame: (i % keyEvery) === 0 }});
    vf.close();
  }}
  await enc.flush();
  enc.close();
  if (encError) throw new Error(encError);

  // Encode + decode the clean whiteboard frame via VP8 round-trip
  let cleanChunkBytes = null;
  const cleanEnc = new VideoEncoder({{
    output: (chunk) => {{
      const buf = new Uint8Array(chunk.byteLength);
      chunk.copyTo(buf);
      cleanChunkBytes = buf;
    }},
    error: (e) => {{ encError = String(e); }}
  }});
  cleanEnc.configure({{ codec: 'vp8', width: w, height: h, bitrate: 1800000, framerate: fps }});
  const cleanAb = await (await fetch('/frame/-1')).arrayBuffer();
  const cleanVf = new VideoFrame(cleanAb, {{
    format: 'RGBA', codedWidth: w, codedHeight: h, timestamp: 0, duration: Math.round(1000000 / fps)
  }});
  cleanEnc.encode(cleanVf, {{ keyFrame: true }});
  cleanVf.close();
  await cleanEnc.flush();
  cleanEnc.close();
  if (encError) throw new Error(encError);

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  let decodedDone = null;
  const decPromise = new Promise((resolve) => {{ decodedDone = resolve; }});
  const dec = new VideoDecoder({{
    output: (vf) => {{
      ctx.drawImage(vf, 0, 0, w, h);
      vf.close();
      decodedDone();
    }},
    error: (e) => {{ encError = String(e); decodedDone(); }}
  }});
  dec.configure({{ codec: 'vp8', codedWidth: w, codedHeight: h }});
  dec.decode(new EncodedVideoChunk({{ type: 'key', timestamp: 0, data: cleanChunkBytes }}));
  await dec.flush();
  await decPromise;
  dec.close();
  if (encError) throw new Error(encError);

  const imgData = ctx.getImageData(0, 0, w, h).data;
  let cleanBin = '';
  const step2 = 0x8000;
  for (let i = 0; i < imgData.length; i += step2) {{
    cleanBin += String.fromCharCode(...imgData.subarray(i, i + step2));
  }}

  await fetch('/upload', {{
    method: 'POST',
    headers: {{ 'Content-Type': 'application/json' }},
    body: JSON.stringify({{ chunks, clean_rgba_b64: btoa(cleanBin) }})
  }});
  return chunks.length;
}};
</script>
</body></html>"""

    class EncodeHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/":
                body = html_page.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path.startswith("/frame/"):
                idx = int(self.path.split("/")[-1])
                raw = frame_map[idx]
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            if self.path == "/upload":
                length = int(self.headers.get("Content-Length", "0"))
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                for item in payload["chunks"]:
                    encoded_chunks.append(
                        {
                            "timestamp_ms": item["timestamp_ms"],
                            "keyframe": item["keyframe"],
                            "data": base64.b64decode(item["b64"]),
                        }
                    )
                decoded_clean_rgba.append(base64.b64decode(payload["clean_rgba_b64"]))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")
                done_event.set()
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, *args):
            pass

    srv = HTTPServer(("127.0.0.1", 0), EncodeHandler)
    hport = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    chrome = find_chrome()
    ud = tempfile.mkdtemp(prefix="hugo_gen_")
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    dport = sock.getsockname()[1]
    sock.close()

    proc = subprocess.Popen(
        [
            chrome,
            "--headless=new",
            f"--remote-debugging-port={dport}",
            f"--user-data-dir={ud}",
            "--no-first-run",
            "--disable-gpu-sandbox",
            "--use-gl=angle",
            "--use-angle=swiftshader",
            f"http://127.0.0.1:{hport}/",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    try:
        for _ in range(60):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{dport}/json/version").read()
                break
            except Exception:
                time.sleep(0.1)

        targets = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{dport}/json/list").read())
        page_target = next(t for t in targets if t.get("type") == "page")
        ws = websocket.create_connection(page_target["webSocketDebuggerUrl"], timeout=60)
        ws.send(
            json.dumps(
                {
                    "id": 1,
                    "method": "Runtime.evaluate",
                    "params": {
                        "expression": f"window.runEncode({len(frames_rgb_bytes)}, {WIDTH}, {HEIGHT}, {FPS}, {KEYFRAME_INTERVAL})",
                        "awaitPromise": True,
                        "returnByValue": True,
                    },
                }
            )
        )
        while True:
            msg = json.loads(ws.recv())
            if msg.get("id") == 1:
                if "exceptionDetails" in msg.get("result", {}):
                    raise RuntimeError(f"Encode failed in Chrome: {msg}")
                break
        ws.close()
        done_event.wait(timeout=30)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        srv.shutdown()
        shutil.rmtree(ud, ignore_errors=True)

    return encoded_chunks, decoded_clean_rgba[0]


def generate_all(output_dir: Path = ARTIFACTS_DIR) -> dict:
    output_dir.mkdir(parents=True, exist_ok=True)
    board = render_clean_whiteboard()
    board_raw_path = output_dir / "clean_board_raw.png"
    board.save(board_raw_path)

    sprite, shadow = build_lecturer_sprite(scale=2)
    sprite_alpha_path = output_dir / "sprite_alpha.png"
    shadow_alpha_path = output_dir / "shadow_alpha.png"
    sprite.split()[3].save(sprite_alpha_path)
    shadow.split()[3].save(shadow_alpha_path)

    rng = np.random.default_rng(42)

    frames_rgba_bytes: list[bytes] = []
    frames_meta: list[dict] = []
    for i in range(NUM_FRAMES):
        img, meta = compose_frame(board, sprite, shadow, i, rng)
        frames_rgba_bytes.append(img.convert("RGBA").tobytes())
        frames_meta.append(meta)

    chunks, clean_vp8_rgba = encode_frames_with_chrome_vp8(
        frames_rgba_bytes, board.convert("RGBA").tobytes()
    )
    assert len(chunks) == NUM_FRAMES, f"Expected {NUM_FRAMES} encoded chunks, got {len(chunks)}"

    clean_board_path = output_dir / "clean_board.png"
    Image.frombytes("RGBA", (WIDTH, HEIGHT), clean_vp8_rgba).convert("RGB").save(clean_board_path)

    webm_bytes = mux_vp8_webm(chunks, WIDTH, HEIGHT, DURATION_SEC * 1000.0)
    webm_path = output_dir / "lecture_fixture.webm"
    webm_path.write_bytes(webm_bytes)

    meta_out = {
        "width": WIDTH,
        "height": HEIGHT,
        "fps": FPS,
        "duration_sec": DURATION_SEC,
        "num_frames": NUM_FRAMES,
        "webm_path": str(webm_path),
        "clean_board_path": str(clean_board_path),
        "sprite_alpha_path": str(sprite_alpha_path),
        "shadow_alpha_path": str(shadow_alpha_path),
        "frames": frames_meta,
    }
    meta_path = output_dir / "lecture_fixture.json"
    meta_path.write_text(json.dumps(meta_out, indent=2), encoding="utf-8")
    return meta_out


def main():
    parser = argparse.ArgumentParser(description="Generate seekable lecture WebM fixture")
    parser.add_argument("--out-dir", default=str(ARTIFACTS_DIR))
    args = parser.parse_args()
    info = generate_all(Path(args.out_dir))
    size_kb = Path(info["webm_path"]).stat().st_size / 1024.0
    print(
        f"Generated {info['webm_path']} ({size_kb:.1f} KB, {info['num_frames']} frames, {info['duration_sec']}s)"
    )


if __name__ == "__main__":
    main()
