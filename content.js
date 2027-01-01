(() => {
  "use strict";

  const EXTENSION_ORIGIN = new URL(chrome.runtime.getURL("")).origin;
  const DEFAULT_SETTINGS = {
    enabled: false,
    teacherOpacity: 0,      // 0 = completely hidden, 100 = normal
    maskExpansion: 6,       // 0..20 px feather/dilation
    boardUpdateSpeed: 0.35, // 0.05..1.0
    autoSceneReset: true,
    smartVisibility: true,  // auto-show teacher while board is unseen or writing/explaining
    autoPaceEnabled: false,
    autoPaceFastRate: 1.75,
  };

  const IDLE_TEARDOWN_MS = 15000;
  const NO_MASK_HOLD_TIMEOUT_MS = 250;

  let settings = { ...DEFAULT_SETTINGS };
  let statusState = "IDLE"; // IDLE | LOADING | ACTIVE | CORS_BLOCKED | ERROR
  let statusMessage = "";

  // DOM & player state
  let videoEl = null;
  let playerEl = null;
  let overlayCanvas = null;
  let resizeObserver = null;
  let toastEl = null;
  let toastTimer = null;
  let playerBtn = null;
  let snapBtn = null;
  const boundVideos = new WeakSet();
  const boundCanvases = new WeakSet();
  const boundPlayers = new WeakSet();

  // R3 viewing & study state
  let zoomLevel = 1.0;
  let panX = 0.0;
  let panY = 0.0;
  let isPeeking = false;
  let suppressNextClickUntil = 0;
  const dragState = {
    active: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    dragged: false,
  };

  // WebGL2 state
  let gl = null;
  let quadVao = null;
  let quadVbo = null;
  let updateProgram = null;
  let compositeProgram = null;
  let blitProgram = null;
  let inpaintProgram = null;
  let updateUniforms = null;
  let compositeUniforms = null;
  let blitUniformTex = null;
  let inpaintUniforms = null;
  let videoTex = null;
  let videoTexW = 0;
  let videoTexH = 0;
  let maskTex = null;
  let maskTexW = 0;
  let maskTexH = 0;
  let pendingSegTex = null;
  let pendingSegFbo = null;
  let inpaintTex = null;
  let inpaintFbo = null;
  let inpaintW = 0;
  let inpaintH = 0;
  let snapshotTex = null;
  let snapshotFbo = null;
  let snapshotW = 0;
  let snapshotH = 0;
  let cleanTex = [null, null];
  let cleanFbo = [null, null];
  let cleanIdx = 0;
  let texW = 0;
  let texH = 0;
  let boardInitialized = false;
  let forceResetNextFrame = false;
  let lastVideoSrc = "";
  let lastUploadedSrc = "";
  let lastUploadedTime = -1;
  let triedCrossOrigin = false;

  // Tiny 32x18 canvas for ultra-cheap scene-cut detection
  const SCENE_W = 32;
  const SCENE_H = 18;
  const sceneCanvas = document.createElement("canvas");
  sceneCanvas.width = SCENE_W;
  sceneCanvas.height = SCENE_H;
  const sceneCtx = sceneCanvas.getContext("2d", { willReadFrequently: true });
  let prevSceneData = null;
  let lastSceneCheckTime = 0;

  // Smart teacher visibility (96x54 CPU analysis grid, zero per-frame allocations)
  const SMART_W = 96;
  const SMART_H = 54;
  const smartCanvas = document.createElement("canvas");
  smartCanvas.width = SMART_W;
  smartCanvas.height = SMART_H;
  const smartCtx = smartCanvas.getContext("2d", { willReadFrequently: true });
  const smartLumaBuf = new Uint8Array(SMART_W * SMART_H);
  const smartVisState = globalThis.HugoMaskUtils.createSmartVisibilityState(SMART_W, SMART_H);
  let smartCurrentOpacity = 1.0;
  let smartLastFadeTime = 0;
  let smartFadeRaf = null;

  // Segmentation iframe & frame-paired mask pipeline
  let segIframe = null;
  let segReady = false;
  let segInFlight = false;
  let frameCounter = 0;
  let pendingSegFrameId = 0;
  let minValidFrameId = 1;
  let latestRawMask = null;
  let latestMaskW = 0;
  let latestMaskH = 0;
  let prevSmoothedMask = null;
  let prevSmoothedW = 0;
  let prevSmoothedH = 0;
  let hasMask = false;
  let noMaskSinceTime = 0;
  let lastSegSendTime = 0;
  let segSendTimestamp = 0;
  let segLatencyMs = 0;
  let lastSegRoundTripMs = 0;
  let currentSegIntervalMs = 40;
  const maskScratch = {};

  // Scheduling & lifecycle handles
  let rvfcHandle = null;
  let rafHandle = null;
  let idleTeardownTimer = null;

  // --- Route & Helpers ---

  function isVideoRoute() {
    const p = location.pathname;
    return (
      p === "/watch" ||
      p.startsWith("/watch/") ||
      p.startsWith("/live/") ||
      p.startsWith("/shorts/")
    );
  }

  function showToast(text, duration = 2200) {
    if (!playerEl) return;
    if (!toastEl || !playerEl.contains(toastEl)) {
      toastEl = document.createElement("div");
      toastEl.id = "yt-boardview-toast";
      playerEl.appendChild(toastEl);
    }
    toastEl.textContent = text;
    toastEl.classList.add("bv-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastEl?.classList.remove("bv-visible");
    }, duration);
  }

  function setStatus(state, msg = "") {
    statusState = state;
    statusMessage = msg;
  }

  function getVideoTitle() {
    const selectors = [
      "#above-the-fold h1.title",
      "ytd-watch-metadata h1 yt-formatted-string",
      "ytd-watch-metadata h1",
      "h1.ytd-video-primary-info-renderer",
      "h1.title",
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const txt = el?.textContent?.trim();
      if (txt) return txt;
    }
    return document.title.replace(/\s*-\s*YouTube\s*$/i, "").trim() || "YouTube Lecture";
  }

  function updateZoomClasses() {
    if (!playerEl) return;
    const zoomed = settings.enabled && zoomLevel > 1.0;
    playerEl.classList.toggle("bv-zoomed", zoomed);
    if (!zoomed) {
      playerEl.classList.remove("bv-dragging");
    }
  }

  function setZoomState(nextZoom, nextPanX = panX, nextPanY = panY) {
    const utils = globalThis.HugoLectureUtils;
    zoomLevel = utils ? utils.clampZoom(nextZoom) : Math.max(1.0, Math.min(3.0, Number(nextZoom) || 1.0));
    if (utils) {
      const clamped = utils.clampPan(nextPanX, nextPanY, zoomLevel);
      panX = clamped.panX;
      panY = clamped.panY;
    } else {
      const maxOff = Math.max(0, 0.5 - 0.5 / zoomLevel);
      panX = Math.max(-maxOff, Math.min(maxOff, Number(nextPanX) || 0));
      panY = Math.max(-maxOff, Math.min(maxOff, Number(nextPanY) || 0));
    }
    updateZoomClasses();
    if (settings.enabled && gl && !gl.isContextLost() && texW > 0 && texH > 0) {
      runCompositePass();
    }
  }

  function resetZoomState() {
    setZoomState(1.0, 0.0, 0.0);
  }

  function togglePeekState(explicitVal) {
    if (!settings.enabled) {
      isPeeking = false;
      return false;
    }
    isPeeking = typeof explicitVal === "boolean" ? explicitVal : !isPeeking;
    if (gl && !gl.isContextLost() && texW > 0 && texH > 0) {
      runCompositePass();
    }
    showToast(isPeeking ? "Hugo: Peeking teacher" : "Hugo: Teacher hidden");
    return isPeeking;
  }

  function resetSmartVisibility() {
    if (smartFadeRaf !== null) {
      cancelAnimationFrame(smartFadeRaf);
      smartFadeRaf = null;
    }
    globalThis.HugoMaskUtils.resetSmartVisibilityState(smartVisState);
    smartCurrentOpacity = settings.smartVisibility ? 1.0 : settings.teacherOpacity / 100;
    smartLastFadeTime = performance.now();
  }

  function updateSmartVisibilityFromVideo(rawMask, maskW, maskH) {
    if (!settings.smartVisibility || !rawMask || maskW <= 0 || maskH <= 0) return;
    let lumaArg = null;
    if (videoEl && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
      try {
        smartCtx.drawImage(videoEl, 0, 0, SMART_W, SMART_H);
        const rgba = smartCtx.getImageData(0, 0, SMART_W, SMART_H).data;
        const len = SMART_W * SMART_H;
        for (let i = 0, p = 0; i < len; i++, p += 4) {
          smartLumaBuf[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
        }
        lumaArg = smartLumaBuf;
      } catch {
        lumaArg = null;
      }
    }
    globalThis.HugoMaskUtils.updateSmartVisibilityState(
      smartVisState,
      rawMask,
      maskW,
      maskH,
      lumaArg,
      SMART_W,
      SMART_H,
      performance.now()
    );
  }

  function getEffectiveTeacherOpacity() {
    if (isPeeking) return 1.0;
    const baseOpacity = settings.teacherOpacity / 100;
    if (!settings.smartVisibility) return baseOpacity;
    const target = smartVisState.teacherVisible ? 1.0 : baseOpacity;
    const now = performance.now();
    const dt = smartLastFadeTime > 0 ? Math.max(0, Math.min(120, now - smartLastFadeTime)) : 16;
    smartLastFadeTime = now;
    const alpha = Math.min(1.0, dt / 180);
    smartCurrentOpacity += (target - smartCurrentOpacity) * alpha;
    if (Math.abs(target - smartCurrentOpacity) < 0.025) {
      smartCurrentOpacity = target;
    } else if (smartFadeRaf === null && settings.enabled) {
      smartFadeRaf = requestAnimationFrame(() => {
        smartFadeRaf = null;
        if (settings.enabled && settings.smartVisibility && gl && !gl.isContextLost() && texW > 0 && texH > 0) {
          runCompositePass();
        }
      });
    }
    return smartCurrentOpacity;
  }

  function invalidateAndResetBoard(notify = false) {
    minValidFrameId = frameCounter + 1;
    pendingSegFrameId = 0;
    segInFlight = false;
    hasMask = false;
    noMaskSinceTime = performance.now();
    latestRawMask = null;
    latestMaskW = 0;
    latestMaskH = 0;
    prevSmoothedMask = null;
    prevSmoothedW = 0;
    prevSmoothedH = 0;
    lastSegSendTime = 0;
    lastUploadedTime = -1;
    boardInitialized = false;
    forceResetNextFrame = true;
    prevSceneData = null;
    resetSmartVisibility();

    if (notify) showToast("Hugo: Board memory reset");
    if (settings.enabled && videoEl?.paused) {
      renderCurrentFrame(true);
    }
  }

  function resetBoardMemory(notify = false) {
    invalidateAndResetBoard(notify);
  }

  // --- Settings sync ---

  function loadSettings() {
    chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
      if (chrome.runtime.lastError) return;
      settings = { ...DEFAULT_SETTINGS, ...stored };
      applyEnabledState();
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let enabledChanged = false;
    let maskOptionsChanged = false;
    let opacityChanged = false;
    let autoPaceChanged = false;
    let smartVisChanged = false;
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key in settings) {
        settings[key] = newValue;
        if (key === "enabled") enabledChanged = true;
        if (key === "teacherOpacity") opacityChanged = true;
        if (key === "smartVisibility") smartVisChanged = true;
        if (key === "maskExpansion" || key === "teacherOpacity") {
          maskOptionsChanged = true;
        }
        if (key === "autoPaceEnabled" || key === "autoPaceFastRate") {
          autoPaceChanged = true;
        }
      }
    }
    if (opacityChanged) {
      isPeeking = false;
      if (!settings.smartVisibility) {
        smartCurrentOpacity = settings.teacherOpacity / 100;
      }
    }
    if (smartVisChanged) {
      resetSmartVisibility();
    }
    if (enabledChanged) {
      applyEnabledState();
    } else if (settings.enabled) {
      if (autoPaceChanged) {
        syncAutoPaceState();
      }
      if (maskOptionsChanged && latestRawMask && latestMaskW > 0 && latestMaskH > 0 && gl) {
        uploadPackedMask(latestRawMask, latestMaskW, latestMaskH);
      }
      if (videoEl?.paused) {
        renderCurrentFrame(false);
      }
    }
  });

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return;
    if (!sender || sender.id !== chrome.runtime.id) return;
    if (msg.type === "GET_STATUS") {
      sendResponse({
        status: statusState,
        message: statusMessage,
        hasVideo: Boolean(videoEl && isVideoRoute()),
        settings,
        zoom: zoomLevel,
        panX,
        panY,
        isPeeking,
        smartVisibilityState: {
          teacherVisible: smartVisState.teacherVisible,
          reason: smartVisState.reason,
          unseenRatio: Number(smartVisState.unseenRatio.toFixed(3)),
          effectiveOpacity: Number(smartCurrentOpacity.toFixed(3)),
        },
      });
      return true;
    }
    if (msg.type === "RESET_BOARD") {
      resetBoardMemory(true);
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === "TOGGLE_ENABLED") {
      const next = typeof msg.enabled === "boolean" ? msg.enabled : !settings.enabled;
      chrome.storage.local.set({ enabled: next }, () => {
        sendResponse({ enabled: next, error: chrome.runtime.lastError?.message || null });
      });
      return true;
    }
    if (msg.type === "CAPTURE_BOARD") {
      sendResponse(captureCleanBoardSnapshot());
      return true;
    }
    if (msg.type === "SET_ZOOM") {
      if (!settings.enabled) {
        resetZoomState();
        sendResponse({ ok: false, error: "Enable Hugo to adjust zoom.", zoom: 1.0, panX: 0, panY: 0 });
        return true;
      }
      if (msg.reset) {
        resetZoomState();
      } else {
        setZoomState(msg.zoom ?? zoomLevel, msg.panX ?? panX, msg.panY ?? panY);
      }
      sendResponse({ ok: true, zoom: zoomLevel, panX, panY });
      return true;
    }
    if (msg.type === "TOGGLE_PEEK") {
      if (!settings.enabled) {
        sendResponse({ ok: false, isPeeking: false, error: "Enable Hugo to peek." });
        return true;
      }
      const next = togglePeekState(typeof msg.peeking === "boolean" ? msg.peeking : undefined);
      sendResponse({ ok: true, isPeeking: next });
      return true;
    }
    if (msg.type === "GET_VIDEO_INFO") {
      const url = location.href;
      const videoId = globalThis.HugoLectureUtils
        ? globalThis.HugoLectureUtils.extractVideoId(url)
        : null;
      sendResponse({
        ok: Boolean(videoEl && isVideoRoute()),
        videoId,
        title: getVideoTitle(),
        url,
        currentTime: videoEl ? videoEl.currentTime : 0,
        duration: videoEl && Number.isFinite(videoEl.duration) ? videoEl.duration : 0,
        enabled: settings.enabled,
        zoom: zoomLevel,
        panX,
        panY,
        isPeeking,
      });
      return true;
    }
    if (msg.type === "SEEK_TO") {
      if (!videoEl || !isVideoRoute()) {
        sendResponse({ ok: false, error: "No active YouTube video." });
        return true;
      }
      const rawTime = Number(msg.time ?? msg.timestamp);
      const maxDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : Infinity;
      const targetTime = Number.isFinite(rawTime) ? Math.max(0, Math.min(maxDur, rawTime)) : 0;
      videoEl.currentTime = targetTime;
      sendResponse({ ok: true, currentTime: videoEl.currentTime });
      return true;
    }
    if (msg.type === "GET_BOARD_TIMELINE") {
      const vid = getCurrentVideoId();
      loadTimelineForVideo(vid).then((entries) => {
        sendResponse({ ok: true, videoId: vid, entries });
      });
      return true;
    }
    if (msg.type === "CAPTURE_TIMELINE_SNAPSHOT") {
      captureTimelineFrame(true).then((res) => {
        sendResponse(res);
      });
      return true;
    }
    if (msg.type === "CLEAR_BOARD_TIMELINE") {
      const vid = getCurrentVideoId();
      clearTimelineForVideo(vid).then(() => {
        sendResponse({ ok: true, videoId: vid });
      });
      return true;
    }
    if (msg.type === "START_BOX_EXPLAIN") {
      if (!settings.enabled) {
        sendResponse({ ok: false, error: "Enable Hugo to select a board region." });
        return true;
      }
      startBoxExplainMode();
      sendResponse({ ok: true });
      return true;
    }
  });

  // --- WebGL2 Shaders & Setup ---

  const VERT_SRC = `#version 300 es
    in vec2 a_pos;
    out vec2 v_uv;
    void main() {
      v_uv = a_pos * 0.5 + 0.5;
      gl_Position = vec4(a_pos, 0.0, 1.0);
    }
  `;

  const BLIT_FRAG = `#version 300 es
    precision mediump float;
    in vec2 v_uv;
    uniform sampler2D u_tex;
    out vec4 fragColor;
    void main() {
      fragColor = texture(u_tex, v_uv);
    }
  `;

  const UPDATE_CLEAN_FRAG = `#version 300 es
    precision mediump float;
    in vec2 v_uv;
    uniform sampler2D u_video;
    uniform sampler2D u_clean;
    uniform sampler2D u_mask;
    uniform float u_updateSpeed;
    uniform int u_reset;
    uniform int u_hasMask;
    out vec4 fragColor;

    void main() {
      vec4 cur = texture(u_video, v_uv);
      float mWide = texture(u_mask, v_uv).b;

      if (u_reset == 1) {
        if (u_hasMask == 0) {
          fragColor = vec4(cur.rgb, 0.0);
        } else {
          fragColor = vec4(cur.rgb, mWide < 0.02 ? 1.0 : 0.0);
        }
        return;
      }

      vec4 prev = texture(u_clean, v_uv);
      if (mWide >= 0.02) {
        fragColor = prev;
        return;
      }

      if (prev.a < 0.5) {
        fragColor = vec4(cur.rgb, 1.0);
        return;
      }

      // Update verified clean background gradually without fast-overwrite darkening spikes
      float rate = clamp(u_updateSpeed * 0.35, 0.01, 0.5);
      fragColor = vec4(mix(prev.rgb, cur.rgb, rate), 1.0);
    }
  `;

  const INPAINT_FRAG = `#version 300 es
    precision mediump float;
    in vec2 v_uv;
    uniform sampler2D u_clean;
    uniform vec2 u_texelSize;
    out vec4 fragColor;

    void main() {
      vec4 curClean = texture(u_clean, v_uv);
      if (curClean.a > 0.95) {
        fragColor = vec4(curClean.rgb, 1.0);
        return;
      }

      float pxScale = max(1.0, 1.0 / max(1e-5, u_texelSize.x * 640.0));
      float radii[6] = float[6](10.0, 34.0, 76.0, 136.0, 216.0, 325.0);
      vec2 dirs[8] = vec2[8](
        vec2(1.0, 0.0), vec2(-1.0, 0.0), vec2(0.0, 1.0), vec2(0.0, -1.0),
        vec2(0.7071, 0.7071), vec2(-0.7071, 0.7071), vec2(0.7071, -0.7071), vec2(-0.7071, -0.7071)
      );

      vec3 sArr[8];
      float sRayW[8];
      int count = 0;

      vec3 fbArr[8];
      float fbRayW[8];
      int fbCount = 0;

      for (int di = 0; di < 8; di++) {
        vec2 dir = dirs[di];
        vec2 perp = vec2(-dir.y, dir.x);
        bool hasFb = false;
        for (int ri = 0; ri < 6; ri++) {
          float r = radii[ri] * pxScale;
          vec2 suv = v_uv + dir * r * u_texelSize;
          if (suv.x < 0.006 || suv.x > 0.994 || suv.y < 0.035 || suv.y > 0.994) continue;
          vec4 s = texture(u_clean, suv);
          if (s.a > 0.95) {
            if (!hasFb && fbCount < 8) {
              fbArr[fbCount] = s.rgb;
              fbRayW[fbCount] = 1.0 / (1.0 + float(ri) * 0.5);
              fbCount++;
              hasFb = true;
            }
            vec2 suvPerp = suv + perp * (8.0 * pxScale) * u_texelSize;
            if (suvPerp.x >= 0.006 && suvPerp.x <= 0.994 && suvPerp.y >= 0.035 && suvPerp.y <= 0.994) {
              vec4 s2 = texture(u_clean, suvPerp);
              if (s2.a > 0.95 && length(s.rgb - s2.rgb) < 0.09) {
                sArr[count] = 0.5 * (s.rgb + s2.rgb);
                sRayW[count] = 1.0 / (1.0 + float(ri) * 0.5);
                count++;
                break;
              }
            }
          }
        }
      }

      if (count == 0 && fbCount > 0) {
        for (int i = 0; i < fbCount; i++) {
          sArr[i] = fbArr[i];
          sRayW[i] = fbRayW[i];
        }
        count = fbCount;
      }

      if (count < 3) {
        vec2 extra[4] = vec2[4](
          vec2(0.04, 0.95), vec2(0.96, 0.95),
          vec2(0.50, 0.95), vec2(0.96, 0.50)
        );
        for (int i = 0; i < 4 && count < 8; i++) {
          vec4 s = texture(u_clean, extra[i]);
          if (s.a > 0.95) {
            sArr[count] = s.rgb;
            sRayW[count] = 0.25;
            count++;
          }
        }
      }

      if (count > 0) {
        const vec3 LUMA = vec3(0.299, 0.587, 0.114);
        float maxValidLum = 0.0;
        float sLum[8];
        for (int i = 0; i < count; i++) {
          sLum[i] = dot(sArr[i], LUMA);
          if (sLum[i] > maxValidLum) maxValidLum = sLum[i];
        }

        // On bright boards/slides, filter out dark marker text outliers before consensus
        if (maxValidLum > 0.55) {
          int kept = 0;
          for (int i = 0; i < count; i++) {
            if (sLum[i] >= maxValidLum - 0.12) {
              sArr[kept] = sArr[i];
              sRayW[kept] = sRayW[i];
              kept++;
            }
          }
          if (kept > 0) count = kept;
        }

        float maxAgree = 0.0;
        float agree[8];
        for (int i = 0; i < count; i++) {
          float a = 0.0;
          for (int j = 0; j < count; j++) {
            float d = length(sArr[i] - sArr[j]);
            if (d < 0.055) {
              a += 1.0 - (d / 0.055) * 0.35;
            }
          }
          agree[i] = a;
          if (a > maxAgree) maxAgree = a;
        }
        vec3 sum = vec3(0.0);
        float wSum = 0.0;
        for (int i = 0; i < count; i++) {
          if (agree[i] >= maxAgree * 0.65) {
            float w = sRayW[i] * agree[i] * agree[i];
            sum += sArr[i] * w;
            wSum += w;
          }
        }
        if (wSum > 0.0) {
          fragColor = vec4(sum / wSum, 1.0);
          return;
        }
      }

      vec3 cSum = vec3(0.0);
      float cWSum = 0.0;
      vec3 cFallbackSum = vec3(0.0);
      vec2 coarse[4] = vec2[4](
        vec2(0.04, 0.92), vec2(0.96, 0.92),
        vec2(0.04, 0.12), vec2(0.96, 0.12)
      );
      for (int i = 0; i < 4; i++) {
        vec4 s = texture(u_clean, coarse[i]);
        cFallbackSum += s.rgb;
        if (s.a > 0.95) {
          cSum += s.rgb;
          cWSum += 1.0;
        }
      }
      if (cWSum > 0.0) {
        fragColor = vec4(cSum / cWSum, 1.0);
        return;
      }

      fragColor = vec4(cFallbackSum * 0.25, 1.0);
    }
  `;

  const COMPOSITE_FRAG = `#version 300 es
    precision mediump float;
    in vec2 v_uv;
    uniform sampler2D u_video;
    uniform sampler2D u_clean;
    uniform sampler2D u_mask;
    uniform sampler2D u_inpaint;
    uniform float u_teacherOpacity;
    uniform int u_hasMask;
    uniform int u_holdActive;
    uniform vec2 u_texelSize;
    uniform float u_zoom;
    uniform vec2 u_pan;
    out vec4 fragColor;

    vec3 blurredHold(vec2 uv) {
      vec2 stepUv = u_texelSize * 8.0;
      vec3 acc = texture(u_video, uv).rgb;
      acc += texture(u_video, clamp(uv + vec2(stepUv.x, 0.0), 0.0, 1.0)).rgb;
      acc += texture(u_video, clamp(uv - vec2(stepUv.x, 0.0), 0.0, 1.0)).rgb;
      acc += texture(u_video, clamp(uv + vec2(0.0, stepUv.y), 0.0, 1.0)).rgb;
      acc += texture(u_video, clamp(uv - vec2(0.0, stepUv.y), 0.0, 1.0)).rgb;
      return acc * 0.2;
    }

    void main() {
      vec2 zUv = clamp((v_uv - 0.5) / max(1.0, u_zoom) + 0.5 + u_pan, 0.0, 1.0);
      vec4 cur = texture(u_video, zUv);

      if (u_hasMask == 0) {
        if (u_teacherOpacity <= 0.001 && u_holdActive == 1) {
          fragColor = vec4(blurredHold(zUv), 1.0);
        } else {
          fragColor = vec4(cur.rgb, 1.0);
        }
        return;
      }

      vec4 clean = texture(u_clean, zUv);
      vec3 maskRgb = texture(u_mask, zUv).rgb;
      float mDilated = maskRgb.r;
      float mSoft = maskRgb.g;
      float mWide = maskRgb.b;

      vec3 inpaintRgb = texture(u_inpaint, zUv).rgb;
      vec3 boardRgb = mix(inpaintRgb, clean.rgb, smoothstep(0.65, 0.98, clean.a));

      if (u_teacherOpacity <= 0.001) {
        // Smooth feathered silhouette eliminates jagged edges and white-pixel flicker
        float core = max(smoothstep(0.04, 0.34, mSoft), smoothstep(0.18, 0.52, mDilated));
        float hideFactor = core;

        if (mWide > 0.02) {
          float wideGate = smoothstep(0.02, 0.22, mWide);
          if (clean.a > 0.95) {
            const vec3 LUMA = vec3(0.299, 0.587, 0.114);
            float diff = length(cur.rgb - clean.rgb);
            float lumDrop = dot(clean.rgb, LUMA) - dot(cur.rgb, LUMA);
            // Smooth deadzone suppresses compression noise while catching cast shadows & motion lag
            float diffGate = max(smoothstep(0.04, 0.10, diff), smoothstep(0.03, 0.075, lumDrop));
            hideFactor = max(hideFactor, wideGate * diffGate);
          } else {
            float diff = length(cur.rgb - boardRgb);
            float strongWide = smoothstep(0.12, 0.45, mWide);
            hideFactor = max(hideFactor, strongWide * smoothstep(0.08, 0.22, diff));
          }
        }

        fragColor = vec4(mix(cur.rgb, boardRgb, hideFactor), 1.0);
        return;
      }

      float alpha = smoothstep(0.05, 0.42, mSoft);
      float hideFactor = alpha * (1.0 - u_teacherOpacity);
      fragColor = vec4(mix(cur.rgb, boardRgb, hideFactor), 1.0);
    }
  `;

  function compileShader(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(`Shader compile error: ${info}`);
    }
    return sh;
  }

  function createProgram(vsSrc, fsSrc) {
    const vs = compileShader(gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
    }
    return prog;
  }

  function createTexture(filter = gl.LINEAR) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    return tex;
  }

  function resetGlHandles() {
    gl = null;
    quadVao = null;
    quadVbo = null;
    updateProgram = null;
    compositeProgram = null;
    blitProgram = null;
    inpaintProgram = null;
    updateUniforms = null;
    compositeUniforms = null;
    blitUniformTex = null;
    inpaintUniforms = null;
    videoTex = null;
    videoTexW = 0;
    videoTexH = 0;
    maskTex = null;
    maskTexW = 0;
    maskTexH = 0;
    pendingSegTex = null;
    pendingSegFbo = null;
    inpaintTex = null;
    inpaintFbo = null;
    inpaintW = 0;
    inpaintH = 0;
    snapshotTex = null;
    snapshotFbo = null;
    snapshotW = 0;
    snapshotH = 0;
    cleanTex = [null, null];
    cleanFbo = [null, null];
    cleanIdx = 0;
    texW = 0;
    texH = 0;
    boardInitialized = false;
    lastUploadedTime = -1;
    lastUploadedSrc = "";
  }

  function destroyWebGLResources() {
    if (gl && !gl.isContextLost()) {
      if (videoTex) gl.deleteTexture(videoTex);
      if (maskTex) gl.deleteTexture(maskTex);
      if (pendingSegTex) gl.deleteTexture(pendingSegTex);
      if (inpaintTex) gl.deleteTexture(inpaintTex);
      if (snapshotTex) gl.deleteTexture(snapshotTex);
      if (cleanTex[0]) gl.deleteTexture(cleanTex[0]);
      if (cleanTex[1]) gl.deleteTexture(cleanTex[1]);
      if (pendingSegFbo) gl.deleteFramebuffer(pendingSegFbo);
      if (inpaintFbo) gl.deleteFramebuffer(inpaintFbo);
      if (snapshotFbo) gl.deleteFramebuffer(snapshotFbo);
      if (cleanFbo[0]) gl.deleteFramebuffer(cleanFbo[0]);
      if (cleanFbo[1]) gl.deleteFramebuffer(cleanFbo[1]);
      if (updateProgram) gl.deleteProgram(updateProgram);
      if (compositeProgram) gl.deleteProgram(compositeProgram);
      if (blitProgram) gl.deleteProgram(blitProgram);
      if (inpaintProgram) gl.deleteProgram(inpaintProgram);
      if (quadVbo) gl.deleteBuffer(quadVbo);
      if (quadVao) gl.deleteVertexArray(quadVao);
    }
    resetGlHandles();
  }

  function initWebGL() {
    if (gl && !gl.isContextLost()) return true;
    if (!overlayCanvas) return false;

    gl = overlayCanvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
    });
    if (!gl) {
      setStatus("ERROR", "WebGL2 is unavailable in this browser.");
      return false;
    }

    updateProgram = createProgram(VERT_SRC, UPDATE_CLEAN_FRAG);
    compositeProgram = createProgram(VERT_SRC, COMPOSITE_FRAG);
    blitProgram = createProgram(VERT_SRC, BLIT_FRAG);
    inpaintProgram = createProgram(VERT_SRC, INPAINT_FRAG);

    updateUniforms = {
      video: gl.getUniformLocation(updateProgram, "u_video"),
      clean: gl.getUniformLocation(updateProgram, "u_clean"),
      mask: gl.getUniformLocation(updateProgram, "u_mask"),
      updateSpeed: gl.getUniformLocation(updateProgram, "u_updateSpeed"),
      reset: gl.getUniformLocation(updateProgram, "u_reset"),
      hasMask: gl.getUniformLocation(updateProgram, "u_hasMask"),
    };
    compositeUniforms = {
      video: gl.getUniformLocation(compositeProgram, "u_video"),
      clean: gl.getUniformLocation(compositeProgram, "u_clean"),
      mask: gl.getUniformLocation(compositeProgram, "u_mask"),
      inpaint: gl.getUniformLocation(compositeProgram, "u_inpaint"),
      teacherOpacity: gl.getUniformLocation(compositeProgram, "u_teacherOpacity"),
      hasMask: gl.getUniformLocation(compositeProgram, "u_hasMask"),
      holdActive: gl.getUniformLocation(compositeProgram, "u_holdActive"),
      texelSize: gl.getUniformLocation(compositeProgram, "u_texelSize"),
      zoom: gl.getUniformLocation(compositeProgram, "u_zoom"),
      pan: gl.getUniformLocation(compositeProgram, "u_pan"),
    };
    blitUniformTex = gl.getUniformLocation(blitProgram, "u_tex");
    inpaintUniforms = {
      clean: gl.getUniformLocation(inpaintProgram, "u_clean"),
      texelSize: gl.getUniformLocation(inpaintProgram, "u_texelSize"),
    };

    quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    quadVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW
    );
    const loc = gl.getAttribLocation(updateProgram, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    videoTex = createTexture(gl.LINEAR);
    maskTex = createTexture(gl.LINEAR);
    pendingSegTex = createTexture(gl.LINEAR);
    pendingSegFbo = gl.createFramebuffer();
    inpaintTex = createTexture(gl.LINEAR);
    inpaintFbo = gl.createFramebuffer();
    cleanTex[0] = createTexture(gl.LINEAR);
    cleanTex[1] = createTexture(gl.LINEAR);
    cleanFbo[0] = gl.createFramebuffer();
    cleanFbo[1] = gl.createFramebuffer();

    return true;
  }

  function uploadVideoToTexture() {
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, videoTex);
    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    if (videoTexW === vw && videoTexH === vh && vw > 0 && vh > 0) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, videoEl);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoEl);
      videoTexW = vw;
      videoTexH = vh;
    }
  }

  function ensureCleanBuffers(w, h) {
    if (texW === w && texH === h) return;
    texW = w;
    texH = h;
    inpaintW = Math.max(48, Math.round(w / 8));
    inpaintH = Math.max(27, Math.round(h / 8));
    for (let i = 0; i < 2; i++) {
      gl.bindTexture(gl.TEXTURE_2D, cleanTex[i]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, cleanFbo[i]);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cleanTex[i], 0);
    }
    gl.bindTexture(gl.TEXTURE_2D, pendingSegTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, pendingSegFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, pendingSegTex, 0);

    gl.bindTexture(gl.TEXTURE_2D, inpaintTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, inpaintW, inpaintH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, inpaintFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, inpaintTex, 0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    boardInitialized = false;
    forceResetNextFrame = true;
  }

  function uploadPackedMask(rawMask, width, height) {
    if (!gl || gl.isContextLost() || !rawMask || width <= 0 || height <= 0) return;
    const isFullHide = settings.teacherOpacity <= 0;
    const scale = Math.max(0.5, width / 256);
    const radii = globalThis.HugoMaskUtils.computeDilateRadius(
      settings.maskExpansion,
      width,
      isFullHide
    );
    const baseShadow = Math.max(11, Math.round(12 * scale));
    const effectiveLagMs = Math.max(segLatencyMs, lastSegRoundTripMs, currentSegIntervalMs);
    const lagPad = Math.min(24, Math.round((effectiveLagMs / 1000) * 120 * scale));
    const wideRadius = radii.dilateR + baseShadow + lagPad;
    const packed = globalThis.HugoMaskUtils.packMaskRgb(
      rawMask,
      width,
      height,
      {
        maskExpansion: settings.maskExpansion,
        isFullHide,
        despeckle: true,
        despeckleSupportConf: 42,
        blurRadius: 2,
        smoothPasses: 2,
        dilateMinConf: isFullHide ? 64 : 0,
        wideRadius,
        wideMinConf: 112,
      },
      maskScratch
    );

    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    if (maskTexW === packed.width && maskTexH === packed.height) {
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        packed.width,
        packed.height,
        gl.RGB,
        gl.UNSIGNED_BYTE,
        packed.rgb
      );
    } else {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGB8,
        packed.width,
        packed.height,
        0,
        gl.RGB,
        gl.UNSIGNED_BYTE,
        packed.rgb
      );
      maskTexW = packed.width;
      maskTexH = packed.height;
    }
  }

  function runCleanUpdatePass(sourceVideoTex) {
    if (!gl || gl.isContextLost() || texW <= 0 || texH <= 0) return;

    const readIdx = cleanIdx;
    const writeIdx = 1 - cleanIdx;

    gl.bindVertexArray(quadVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, cleanFbo[writeIdx]);
    gl.viewport(0, 0, texW, texH);
    gl.useProgram(updateProgram);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sourceVideoTex);
    gl.uniform1i(updateUniforms.video, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, cleanTex[readIdx]);
    gl.uniform1i(updateUniforms.clean, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.uniform1i(updateUniforms.mask, 2);

    gl.uniform1f(updateUniforms.updateSpeed, settings.boardUpdateSpeed);
    gl.uniform1i(updateUniforms.reset, !boardInitialized || forceResetNextFrame ? 1 : 0);
    gl.uniform1i(updateUniforms.hasMask, hasMask ? 1 : 0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    cleanIdx = writeIdx;
    boardInitialized = true;
    forceResetNextFrame = false;
  }

  function runInpaintPass() {
    if (!gl || gl.isContextLost() || inpaintW <= 0 || inpaintH <= 0) return;

    gl.bindVertexArray(quadVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, inpaintFbo);
    gl.viewport(0, 0, inpaintW, inpaintH);
    gl.useProgram(inpaintProgram);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, cleanTex[cleanIdx]);
    gl.uniform1i(inpaintUniforms.clean, 1);
    gl.uniform2f(inpaintUniforms.texelSize, 1.0 / texW, 1.0 / texH);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function runCompositePass(overrideOpts) {
    if (!gl || gl.isContextLost() || !overlayCanvas || texW <= 0 || texH <= 0) return;

    const opts = overrideOpts || {};
    const targetFbo = opts.targetFbo !== undefined ? opts.targetFbo : null;
    const viewportW = opts.viewportW !== undefined ? opts.viewportW : overlayCanvas.width;
    const viewportH = opts.viewportH !== undefined ? opts.viewportH : overlayCanvas.height;
    const effectiveOpacity =
      opts.teacherOpacity !== undefined
        ? opts.teacherOpacity
        : getEffectiveTeacherOpacity();
    const effectiveZoom = opts.zoom !== undefined ? opts.zoom : zoomLevel;
    const effectivePanX = opts.panX !== undefined ? opts.panX : panX;
    const effectivePanY = opts.panY !== undefined ? opts.panY : panY;

    const holdActive =
      !hasMask &&
      effectiveOpacity <= 0.001 &&
      performance.now() - noMaskSinceTime < NO_MASK_HOLD_TIMEOUT_MS
        ? 1
        : 0;

    gl.bindVertexArray(quadVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, viewportW, viewportH);
    gl.useProgram(compositeProgram);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, videoTex);
    gl.uniform1i(compositeUniforms.video, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, cleanTex[cleanIdx]);
    gl.uniform1i(compositeUniforms.clean, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, maskTex);
    gl.uniform1i(compositeUniforms.mask, 2);

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, inpaintTex);
    gl.uniform1i(compositeUniforms.inpaint, 3);

    gl.uniform1f(compositeUniforms.teacherOpacity, effectiveOpacity);
    gl.uniform1i(compositeUniforms.hasMask, hasMask ? 1 : 0);
    gl.uniform1i(compositeUniforms.holdActive, holdActive);
    gl.uniform2f(compositeUniforms.texelSize, 1.0 / texW, 1.0 / texH);
    gl.uniform1f(compositeUniforms.zoom, effectiveZoom);
    gl.uniform2f(compositeUniforms.pan, effectivePanX, effectivePanY);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    if (targetFbo !== null) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
  }

  function ensureSnapshotBuffers(w, h) {
    if (snapshotTex && snapshotFbo && snapshotW === w && snapshotH === h) return;
    if (!snapshotTex) snapshotTex = createTexture(gl.LINEAR);
    if (!snapshotFbo) snapshotFbo = gl.createFramebuffer();
    snapshotW = w;
    snapshotH = h;
    gl.bindTexture(gl.TEXTURE_2D, snapshotTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, snapshotFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, snapshotTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function captureCleanBoardSnapshot() {
    if (!settings.enabled) {
      return { ok: false, error: "Enable Hugo before capturing a clean board snapshot." };
    }
    if (statusState === "CORS_BLOCKED") {
      return { ok: false, error: "Video stream blocks pixel access (DRM/CORS)." };
    }
    if (!videoEl || !isVideoRoute() || videoEl.readyState < 2 || videoEl.videoWidth === 0 || videoEl.videoHeight === 0) {
      return { ok: false, error: "No active YouTube video frame ready." };
    }
    if (!gl || gl.isContextLost()) {
      return { ok: false, error: "WebGL2 context unavailable." };
    }

    const aspect = videoEl.videoHeight / videoEl.videoWidth;
    const targetW = Math.min(1920, videoEl.videoWidth);
    const targetH = Math.max(1, Math.round(targetW * aspect));
    ensureCleanBuffers(targetW, targetH);

    // Ensure videoTex holds current video frame & check CORS pixel access
    try {
      uploadVideoToTexture();
      lastUploadedTime = videoEl.currentTime;
      lastUploadedSrc = videoEl.currentSrc || videoEl.src || "";
    } catch (err) {
      if (err && err.name === "SecurityError") {
        setStatus("CORS_BLOCKED", "Video stream blocks pixel access (DRM/CORS).");
        return { ok: false, error: "Video stream blocks pixel access (DRM/CORS)." };
      }
      return { ok: false, error: err?.message || "Failed to capture video frame." };
    }

    ensureSnapshotBuffers(texW, texH);
    runCompositePass({
      targetFbo: snapshotFbo,
      viewportW: texW,
      viewportH: texH,
      teacherOpacity: 0.0,
      zoom: 1.0,
      panX: 0.0,
      panY: 0.0,
    });

    const rawPixels = new Uint8Array(texW * texH * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, snapshotFbo);
    gl.readPixels(0, 0, texW, texH, gl.RGBA, gl.UNSIGNED_BYTE, rawPixels);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    // Flip vertically from WebGL FBO coordinates into upright 2D canvas
    const outCanvas = document.createElement("canvas");
    outCanvas.width = texW;
    outCanvas.height = texH;
    const ctx = outCanvas.getContext("2d");
    const imgData = ctx.createImageData(texW, texH);
    const dst = imgData.data;
    const rowBytes = texW * 4;
    for (let y = 0; y < texH; y++) {
      const srcOffset = (texH - 1 - y) * rowBytes;
      const dstOffset = y * rowBytes;
      dst.set(rawPixels.subarray(srcOffset, srcOffset + rowBytes), dstOffset);
    }
    ctx.putImageData(imgData, 0, 0);

    let dataUrl;
    try {
      dataUrl = outCanvas.toDataURL("image/png");
    } catch (err) {
      return { ok: false, error: "CORS_BLOCKED: Unable to export snapshot." };
    }

    const utils = globalThis.HugoLectureUtils;
    const rawId = utils ? utils.extractVideoId(location.href) : null;
    const safeId = utils ? utils.sanitizeFilenamePart(rawId || "video", "video") : "video";
    const ts = utils ? utils.formatTimestamp(videoEl.currentTime).replace(/:/g, "-") : "00-00";
    const filename = `hugo-board-${safeId}-${ts}.png`;

    return { ok: true, dataUrl, filename, width: texW, height: texH };
  }

  function downloadDataUrl(dataUrl, filename) {
    if (typeof dataUrl !== "string" || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
      return;
    }
    try {
      const parts = dataUrl.split(",");
      const bin = atob(parts[1]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: "image/png" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch {
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }

  function handleSnapshotDownload() {
    const res = captureCleanBoardSnapshot();
    if (!res.ok) {
      showToast(`Hugo: ${res.error}`);
      return res;
    }
    downloadDataUrl(res.dataUrl, res.filename);
    showToast("Hugo: Board snapshot saved");
    return res;
  }

  function saveQuickBookmark() {
    if (!videoEl || !isVideoRoute()) return;
    const utils = globalThis.HugoLectureUtils;
    if (!utils) return;
    const url = location.href;
    const videoId = utils.extractVideoId(url);
    if (!videoId) {
      showToast("Hugo: Open a YouTube video to bookmark");
      return;
    }
    const timestamp = Math.max(0, Number(videoEl.currentTime) || 0);
    const title = getVideoTitle();
    chrome.storage.local.get({ lectureNotesByVideo: {} }, (stored) => {
      if (chrome.runtime.lastError) return;
      const item = utils.createNoteItem({ timestamp, type: "bookmark", text: "" });
      const updated = utils.upsertVideoNotes(stored.lectureNotesByVideo || {}, {
        videoId,
        title,
        url,
        item,
      });
      chrome.storage.local.set({ lectureNotesByVideo: updated }, () => {
        if (chrome.runtime.lastError) return;
        showToast(`Hugo: Bookmarked ${utils.formatTimestamp(timestamp)}`);
      });
    });
  }

  function blitVideoToPendingSeg() {
    gl.bindVertexArray(quadVao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, pendingSegFbo);
    gl.viewport(0, 0, texW, texH);
    gl.useProgram(blitProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, videoTex);
    gl.uniform1i(blitUniformTex, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  // --- Segmenter iframe & Lifecycle Teardown ---

  function ensureSegmenterIframe() {
    if (segIframe) return;
    segIframe = document.createElement("iframe");
    segIframe.src = chrome.runtime.getURL("segmenter.html");
    segIframe.style.display = "none";
    segIframe.setAttribute("aria-hidden", "true");
    document.documentElement.appendChild(segIframe);
    setStatus("LOADING", "Loading AI segmentation model...");
  }

  function teardownResources(removeCanvas = false) {
    clearTimeout(idleTeardownTimer);
    idleTeardownTimer = null;
    stopLoop();
    stopAutoPace(true);
    exitBoxExplainMode();

    if (segIframe) {
      const oldIframe = segIframe;
      segIframe = null;
      try {
        oldIframe.contentWindow?.postMessage({ type: "DISPOSE" }, EXTENSION_ORIGIN);
      } catch (_) {}
      setTimeout(() => {
        oldIframe.remove();
      }, 50);
    }

    segReady = false;
    segInFlight = false;
    minValidFrameId = frameCounter + 1;
    pendingSegFrameId = 0;
    latestRawMask = null;
    latestMaskW = 0;
    latestMaskH = 0;
    prevSmoothedMask = null;
    prevSmoothedW = 0;
    prevSmoothedH = 0;
    hasMask = false;
    noMaskSinceTime = 0;
    lastSegSendTime = 0;
    segSendTimestamp = 0;
    segLatencyMs = 0;
    lastSegRoundTripMs = 0;
    currentSegIntervalMs = 40;
    prevSceneData = null;
    resetSmartVisibility();

    destroyWebGLResources();

    if (removeCanvas) {
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      if (overlayCanvas) {
        overlayCanvas.remove();
        overlayCanvas = null;
      }
    }
  }

  window.addEventListener("message", (event) => {
    if (event.origin !== EXTENSION_ORIGIN) return;
    if (!segIframe || event.source !== segIframe.contentWindow) return;
    const data = event.data;
    if (!data || !data.type) return;

    if (data.type === "SEGMENTER_READY") {
      segReady = true;
      if (settings.enabled && isVideoRoute()) {
        setStatus("ACTIVE", "Running (WebGL2)");
        showToast("Hugo: AI ready");
        lastSegSendTime = 0;
        renderCurrentFrame(true);
      }
    } else if (data.type === "SEGMENTER_ERROR") {
      if (data.id === undefined || data.id === pendingSegFrameId) {
        segInFlight = false;
        pendingSegFrameId = 0;
      }
      setStatus("ERROR", data.message || "Segmentation error");
    } else if (data.type === "MASK_RESULT") {
      const { id, width, height, mask } = data;
      if (id < minValidFrameId || id !== pendingSegFrameId) {
        if (id === pendingSegFrameId) {
          segInFlight = false;
          pendingSegFrameId = 0;
        }
        return;
      }

      segInFlight = false;
      pendingSegFrameId = 0;

      if (segSendTimestamp > 0) {
        const rtt = performance.now() - segSendTimestamp;
        lastSegRoundTripMs = rtt;
        segLatencyMs = segLatencyMs > 0 ? segLatencyMs * 0.7 + rtt * 0.3 : rtt;
      }

      if (
        !settings.enabled ||
        !gl ||
        gl.isContextLost() ||
        !mask ||
        !mask.length ||
        width <= 0 ||
        height <= 0
      ) {
        return;
      }

      const len = width * height;
      if (!prevSmoothedMask || prevSmoothedW !== width || prevSmoothedH !== height) {
        prevSmoothedMask = new Uint8Array(len);
        prevSmoothedMask.set(mask);
        prevSmoothedW = width;
        prevSmoothedH = height;
      } else {
        globalThis.HugoMaskUtils.smoothMaskTemporal(
          mask,
          prevSmoothedMask,
          prevSmoothedMask,
          len,
          { attack: 0.78, release: 0.72, snapDelta: 80 }
        );
      }

      latestRawMask = prevSmoothedMask;
      latestMaskW = width;
      latestMaskH = height;
      hasMask = true;
      noMaskSinceTime = 0;

      updateSmartVisibilityFromVideo(latestRawMask, latestMaskW, latestMaskH);
      uploadPackedMask(latestRawMask, latestMaskW, latestMaskH);
      runCleanUpdatePass(pendingSegTex);
      if (!isPeeking && (!settings.smartVisibility || smartCurrentOpacity < 0.999)) {
        runInpaintPass();
      }
      runCompositePass();
    }
  });

  // --- Video & Canvas Sync ---

  function syncOverlayBounds() {
    if (!videoEl || !overlayCanvas || !playerEl) return;
    const vRect = videoEl.getBoundingClientRect();
    const pRect = playerEl.getBoundingClientRect();

    const cssW = Math.max(1, Math.round(vRect.width));
    const cssH = Math.max(1, Math.round(vRect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    overlayCanvas.style.left = `${vRect.left - pRect.left}px`;
    overlayCanvas.style.top = `${vRect.top - pRect.top}px`;
    overlayCanvas.style.width = `${cssW}px`;
    overlayCanvas.style.height = `${cssH}px`;

    const backingW = Math.max(1, Math.round(cssW * dpr));
    const backingH = Math.max(1, Math.round(cssH * dpr));
    if (overlayCanvas.width !== backingW || overlayCanvas.height !== backingH) {
      overlayCanvas.width = backingW;
      overlayCanvas.height = backingH;
    }
  }

  function ensureOverlayCanvas() {
    if (!playerEl) return;
    if (!overlayCanvas || !playerEl.contains(overlayCanvas)) {
      overlayCanvas = document.createElement("canvas");
      overlayCanvas.id = "yt-boardview-canvas";
      const container = playerEl.querySelector(".html5-video-container") || playerEl;
      container.appendChild(overlayCanvas);
    }
    if (!boundCanvases.has(overlayCanvas)) {
      boundCanvases.add(overlayCanvas);
      overlayCanvas.addEventListener("webglcontextlost", (e) => {
        e.preventDefault();
        stopLoop();
      });
      overlayCanvas.addEventListener("webglcontextrestored", () => {
        resetGlHandles();
        if (settings.enabled && isVideoRoute() && initWebGL()) {
          invalidateAndResetBoard(false);
          renderCurrentFrame(true);
          scheduleNextFrame();
        }
      });
    }
  }

  function createPlayerButton() {
    const controls = playerEl?.querySelector(".ytp-right-controls") || document.querySelector(".ytp-right-controls");
    if (!controls) return;

    const svgNS = "http://www.w3.org/2000/svg";

    const existing = controls.querySelector(".ytp-boardview-btn");
    if (existing) {
      playerBtn = existing;
    } else {
      const btn = document.createElement("button");
      btn.className = "ytp-button ytp-boardview-btn";
      btn.type = "button";
      btn.title = "Hugo: Hide/Ghost Teacher (Alt+B)";
      btn.setAttribute("aria-label", "Toggle Hugo");

      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("viewBox", "0 0 24 24");

      const rect = document.createElementNS(svgNS, "rect");
      rect.setAttribute("x", "3");
      rect.setAttribute("y", "4");
      rect.setAttribute("width", "18");
      rect.setAttribute("height", "13");
      rect.setAttribute("rx", "2");

      const path = document.createElementNS(svgNS, "path");
      path.setAttribute("d", "M8 21h8M12 17v4M7 9h6M7 12h10");

      svg.appendChild(rect);
      svg.appendChild(path);
      btn.appendChild(svg);

      btn.addEventListener("click", () => {
        chrome.storage.local.set({ enabled: !settings.enabled });
      });

      controls.insertBefore(btn, controls.firstChild);
      playerBtn = btn;
    }

    const existingSnap = controls.querySelector(".ytp-boardview-snap-btn");
    if (existingSnap) {
      snapBtn = existingSnap;
    } else {
      const sBtn = document.createElement("button");
      sBtn.className = "ytp-button ytp-boardview-snap-btn";
      sBtn.type = "button";
      sBtn.title = "Hugo: Save Clean Board Snapshot (Alt+S)";
      sBtn.setAttribute("aria-label", "Save clean board snapshot");

      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("viewBox", "0 0 24 24");

      const body = document.createElementNS(svgNS, "path");
      body.setAttribute("d", "M4 8h3l2-3h6l2 3h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z");
      const lens = document.createElementNS(svgNS, "circle");
      lens.setAttribute("cx", "12");
      lens.setAttribute("cy", "13");
      lens.setAttribute("r", "3.5");

      svg.appendChild(body);
      svg.appendChild(lens);
      sBtn.appendChild(svg);

      sBtn.addEventListener("click", () => {
        handleSnapshotDownload();
      });

      controls.insertBefore(sBtn, playerBtn.nextSibling);
      snapBtn = sBtn;
    }

    updateButtonUI();
  }

  function bindPlayerZoomPanHandlers(player) {
    if (!player || boundPlayers.has(player)) return;
    boundPlayers.add(player);

    player.addEventListener("pointerdown", (e) => {
      if (!settings.enabled || zoomLevel <= 1.0 || e.button !== 0) return;
      if (e.target && e.target.closest(".ytp-chrome-bottom, .ytp-chrome-top, button, a, input")) {
        return;
      }
      dragState.active = true;
      dragState.pointerId = e.pointerId;
      dragState.startX = e.clientX;
      dragState.startY = e.clientY;
      dragState.lastX = e.clientX;
      dragState.lastY = e.clientY;
      dragState.dragged = false;
    });

    window.addEventListener("pointermove", (e) => {
      if (!dragState.active || e.pointerId !== dragState.pointerId) return;
      const totalDist = Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY);
      if (!dragState.dragged && totalDist <= 5) return;

      dragState.dragged = true;
      player.classList.add("bv-dragging");

      const dx = e.clientX - dragState.lastX;
      const dy = e.clientY - dragState.lastY;
      dragState.lastX = e.clientX;
      dragState.lastY = e.clientY;

      const rect = overlayCanvas?.getBoundingClientRect();
      if (rect && rect.width > 0 && rect.height > 0) {
        const nextPanX = panX - dx / (rect.width * zoomLevel);
        const nextPanY = panY + dy / (rect.height * zoomLevel);
        setZoomState(zoomLevel, nextPanX, nextPanY);
      }
    });

    const endDrag = (e) => {
      if (!dragState.active) return;
      if (e.pointerId !== undefined && e.pointerId !== dragState.pointerId) return;
      if (dragState.dragged) {
        suppressNextClickUntil = performance.now() + 250;
      }
      dragState.active = false;
      dragState.pointerId = null;
      dragState.dragged = false;
      player.classList.remove("bv-dragging");
    };

    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);

    player.addEventListener(
      "click",
      (e) => {
        if (performance.now() < suppressNextClickUntil) {
          suppressNextClickUntil = 0;
          e.stopPropagation();
          e.preventDefault();
        }
      },
      true
    );

    player.addEventListener(
      "wheel",
      (e) => {
        if (!settings.enabled || !isVideoRoute()) return;
        if (!e.shiftKey && zoomLevel <= 1.0) return;
        if (e.target && e.target.closest(".ytp-chrome-bottom, .ytp-chrome-top")) return;
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.25 : -0.25;
        setZoomState(zoomLevel + delta, panX, panY);
      },
      { passive: false }
    );
  }

  function updateButtonUI() {
    if (!playerBtn) return;
    playerBtn.classList.toggle("bv-on", settings.enabled);
  }

  function attachToPlayer() {
    if (!isVideoRoute()) {
      teardownResources(true);
      videoEl = null;
      playerEl = null;
      setStatus("IDLE", "Not on a YouTube video page");
      return false;
    }

    const player = document.querySelector("#movie_player");
    const video = player ? player.querySelector("video.html5-main-video") : null;
    if (!video || !player) return false;

    const changedVideo = videoEl !== video || playerEl !== player;
    videoEl = video;
    playerEl = player;

    if (changedVideo) {
      triedCrossOrigin = false;
      ensureOverlayCanvas();

      if (resizeObserver) resizeObserver.disconnect();
      resizeObserver = new ResizeObserver(syncOverlayBounds);
      resizeObserver.observe(videoEl);
      resizeObserver.observe(playerEl);

      if (!boundVideos.has(videoEl)) {
        boundVideos.add(videoEl);
        videoEl.addEventListener("loadedmetadata", () => {
          invalidateAndResetBoard(false);
          syncOverlayBounds();
        });
        videoEl.addEventListener("seeked", () => {
          invalidateAndResetBoard(false);
          if (settings.enabled) renderCurrentFrame(true);
        });
        videoEl.addEventListener("play", () => {
          if (settings.enabled) {
            scheduleNextFrame();
            syncAutoPaceState();
          }
        });
        videoEl.addEventListener("pause", () => {
          stopLoop();
          stopAutoPace(true);
        });
      }
    } else {
      ensureOverlayCanvas();
    }

    createPlayerButton();
    bindPlayerZoomPanHandlers(playerEl);
    syncOverlayBounds();
    applyEnabledState();
    return Boolean(player.querySelector(".ytp-right-controls"));
  }

  function applyEnabledState() {
    updateButtonUI();
    if (!isVideoRoute()) return;

    if (settings.enabled) {
      clearTimeout(idleTeardownTimer);
      idleTeardownTimer = null;

      if (!playerEl || !videoEl) return;
      ensureOverlayCanvas();

      if (!initWebGL()) {
        chrome.storage.local.set({ enabled: false });
        return;
      }
      ensureSegmenterIframe();
      overlayCanvas.classList.add("bv-active");
      syncOverlayBounds();
      updateZoomClasses();
      noMaskSinceTime = performance.now();
      lastSegSendTime = 0;
      resetSmartVisibility();

      setStatus(segReady ? "ACTIVE" : "LOADING", segReady ? "Running (WebGL2)" : "Loading AI model...");
      showToast(
        settings.teacherOpacity === 0
          ? "Hugo: Teacher hidden"
          : `Hugo: Ghost mode (${settings.teacherOpacity}%)`
      );
      renderCurrentFrame(true);
      scheduleNextFrame();
      syncAutoPaceState();
    } else {
      isPeeking = false;
      zoomLevel = 1.0;
      panX = 0.0;
      panY = 0.0;
      updateZoomClasses();
      overlayCanvas?.classList.remove("bv-active");
      stopLoop();
      stopAutoPace(true);
      exitBoxExplainMode();
      setStatus("IDLE", "Paused");
      clearTimeout(idleTeardownTimer);
      idleTeardownTimer = setTimeout(() => {
        if (!settings.enabled) {
          teardownResources(false);
        }
      }, IDLE_TEARDOWN_MS);
    }
  }

  // --- Frame Scheduling (requestVideoFrameCallback with rAF fallback) ---

  function scheduleNextFrame() {
    if (!settings.enabled || !videoEl || !isVideoRoute()) return;
    if (typeof videoEl.requestVideoFrameCallback === "function") {
      if (rvfcHandle !== null) return;
      rvfcHandle = videoEl.requestVideoFrameCallback(() => {
        rvfcHandle = null;
        if (!settings.enabled) return;
        renderCurrentFrame(true);
        if (!videoEl.paused && !videoEl.ended) {
          scheduleNextFrame();
        }
      });
    } else {
      if (rafHandle !== null) return;
      const tick = () => {
        rafHandle = null;
        if (!settings.enabled) return;
        renderCurrentFrame(!videoEl.paused);
        if (!videoEl.paused && !videoEl.ended) {
          rafHandle = requestAnimationFrame(tick);
        }
      };
      rafHandle = requestAnimationFrame(tick);
    }
  }

  function stopLoop() {
    if (rvfcHandle !== null && videoEl && typeof videoEl.cancelVideoFrameCallback === "function") {
      videoEl.cancelVideoFrameCallback(rvfcHandle);
      rvfcHandle = null;
    }
    if (rafHandle !== null) {
      cancelAnimationFrame(rafHandle);
      rafHandle = null;
    }
  }

  // --- Scene Cut Check (32x18 = 576 px) ---

  function checkSceneCut() {
    if (!settings.autoSceneReset || !latestRawMask || latestMaskW <= 0 || latestMaskH <= 0) {
      return false;
    }
    const now = performance.now();
    if (now - lastSceneCheckTime < 150) return false;
    lastSceneCheckTime = now;

    try {
      sceneCtx.drawImage(videoEl, 0, 0, SCENE_W, SCENE_H);
      const cur = sceneCtx.getImageData(0, 0, SCENE_W, SCENE_H).data;
      if (!prevSceneData) {
        prevSceneData = new Uint8ClampedArray(cur);
        return false;
      }

      let bgSamples = 0;
      let bgChanged = 0;
      for (let y = 0; y < SCENE_H; y++) {
        const my = ((y * latestMaskH) / SCENE_H) | 0;
        const mRow = my * latestMaskW;
        for (let x = 0; x < SCENE_W; x++) {
          const mx = ((x * latestMaskW) / SCENE_W) | 0;
          if (latestRawMask[mRow + mx] < 30) {
            bgSamples++;
            const idx = (y * SCENE_W + x) * 4;
            const d =
              Math.abs(cur[idx] - prevSceneData[idx]) +
              Math.abs(cur[idx + 1] - prevSceneData[idx + 1]) +
              Math.abs(cur[idx + 2] - prevSceneData[idx + 2]);
            if (d > 110) bgChanged++;
          }
        }
      }
      prevSceneData.set(cur);
      return bgSamples > 40 && bgChanged / bgSamples > 0.6;
    } catch {
      return false;
    }
  }

  // --- Main GPU Render ---

  function renderCurrentFrame(runSegmentation) {
    if (!settings.enabled || !gl || gl.isContextLost() || !videoEl || !overlayCanvas) return;
    if (videoEl.readyState < 2 || videoEl.videoWidth === 0 || videoEl.videoHeight === 0) return;

    const currentSrc = videoEl.currentSrc || videoEl.src || "";
    if (currentSrc && currentSrc !== lastVideoSrc) {
      lastVideoSrc = currentSrc;
      minValidFrameId = frameCounter + 1;
      pendingSegFrameId = 0;
      segInFlight = false;
      hasMask = false;
      noMaskSinceTime = performance.now();
      latestRawMask = null;
      latestMaskW = 0;
      latestMaskH = 0;
      prevSmoothedMask = null;
      prevSmoothedW = 0;
      prevSmoothedH = 0;
      lastSegSendTime = 0;
      lastUploadedTime = -1;
      boardInitialized = false;
      forceResetNextFrame = true;
      prevSceneData = null;
      resetSmartVisibility();
    }

    // Cap internal clean-board texture at 1920x1080 for crispness + speed
    const aspect = videoEl.videoHeight / videoEl.videoWidth;
    const targetW = Math.min(1920, videoEl.videoWidth);
    const targetH = Math.max(1, Math.round(targetW * aspect));
    ensureCleanBuffers(targetW, targetH);

    // Skip redundant paused-frame GPU upload if paused at exact same timestamp & src
    const curTime = videoEl.currentTime;
    const canSkipUpload =
      videoEl.paused &&
      curTime === lastUploadedTime &&
      currentSrc === lastUploadedSrc &&
      texW > 0;

    if (!canSkipUpload) {
      try {
        uploadVideoToTexture();
        lastUploadedTime = curTime;
        lastUploadedSrc = currentSrc;
      } catch (err) {
        if (err && err.name === "SecurityError") {
          if (!triedCrossOrigin && !videoEl.crossOrigin) {
            triedCrossOrigin = true;
            videoEl.crossOrigin = "anonymous";
          }
          setStatus("CORS_BLOCKED", "Video stream blocks pixel access (DRM/CORS).");
          showToast("Hugo: Stream blocks pixel access", 3500);
          chrome.storage.local.set({ enabled: false });
        }
        return;
      }
    }

    if (runSegmentation && checkSceneCut()) {
      minValidFrameId = frameCounter + 1;
      pendingSegFrameId = 0;
      segInFlight = false;
      hasMask = false;
      noMaskSinceTime = performance.now();
      latestRawMask = null;
      latestMaskW = 0;
      latestMaskH = 0;
      prevSmoothedMask = null;
      prevSmoothedW = 0;
      prevSmoothedH = 0;
      lastSegSendTime = 0;
      boardInitialized = false;
      forceResetNextFrame = true;
      prevSceneData = null;
      resetSmartVisibility();
    }

    // Send frame-paired bitmap + pendingSegTex snapshot to AI segmenter
    if (runSegmentation && segReady && !segInFlight) {
      const now = performance.now();
      const segInterval = segLatencyMs > 45 ? Math.min(80, Math.round(segLatencyMs * 1.35)) : 40;
      currentSegIntervalMs = segInterval;
      if (lastSegSendTime === 0 || now - lastSegSendTime >= segInterval) {
        const sendId = ++frameCounter;
        pendingSegFrameId = sendId;
        segInFlight = true;
        segSendTimestamp = now;
        lastSegSendTime = now;

        blitVideoToPendingSeg();

        const maskW = 256;
        const maskH = Math.max(1, Math.round(maskW * aspect));
        createImageBitmap(videoEl, {
          resizeWidth: maskW,
          resizeHeight: maskH,
          resizeQuality: "medium",
        })
          .then((bitmap) => {
            if (
              !segIframe?.contentWindow ||
              sendId < minValidFrameId ||
              sendId !== pendingSegFrameId
            ) {
              bitmap.close();
              if (sendId === pendingSegFrameId) {
                pendingSegFrameId = 0;
                segInFlight = false;
              }
              return;
            }
            segIframe.contentWindow.postMessage(
              { type: "SEGMENT_FRAME", id: sendId, bitmap },
              EXTENSION_ORIGIN,
              [bitmap]
            );
          })
          .catch(() => {
            if (sendId === pendingSegFrameId) {
              pendingSegFrameId = 0;
              segInFlight = false;
            }
          });
      }
    }

    runCompositePass();
    maybeAutoCaptureTimeline();
  }

  // --- Feature 1: Visual Board Timeline (Scrub by Board State) ---

  const TIMELINE_MAX_ENTRIES = 24;
  const TIMELINE_MAX_VIDEOS = 8;
  const TIMELINE_W = 160;
  const TIMELINE_H = 90;
  const TIMELINE_SIG_W = 16;
  const TIMELINE_SIG_H = 9;
  let timelineCanvas = null;
  let timelineCtx = null;
  let timelineImgData = null;
  let timelineReadBuf = null;
  let lastTimelineCheckTime = 0;
  let lastTimelineSig = null;
  let lastTimelineVideoTime = -10;
  let timelineCache = { videoId: null, entries: [] };

  function getCurrentVideoId() {
    const utils = globalThis.HugoLectureUtils;
    return utils ? utils.extractVideoId(location.href) : null;
  }

  function computeThumbSignature(ctx, w, h) {
    const img = ctx.getImageData(0, 0, w, h).data;
    const stepX = Math.max(1, Math.floor(w / TIMELINE_SIG_W));
    const stepY = Math.max(1, Math.floor(h / TIMELINE_SIG_H));
    const sig = [];
    for (let y = 0; y < h; y += stepY) {
      for (let x = 0; x < w; x += stepX) {
        const idx = (y * w + x) * 4;
        const lum = Math.round(img[idx] * 0.299 + img[idx + 1] * 0.587 + img[idx + 2] * 0.114);
        sig.push(lum);
      }
    }
    return sig;
  }

  function sigDiff(a, b) {
    if (!a || !b || a.length !== b.length || a.length === 0) return 255;
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      sum += Math.abs(a[i] - b[i]);
    }
    return sum / a.length;
  }

  function loadTimelineForVideo(videoId) {
    return new Promise((resolve) => {
      if (!videoId) {
        resolve([]);
        return;
      }
      if (timelineCache.videoId === videoId && Array.isArray(timelineCache.entries)) {
        resolve(timelineCache.entries.slice());
        return;
      }
      chrome.storage.local.get({ boardTimelineByVideo: {} }, (res) => {
        if (chrome.runtime.lastError) {
          resolve([]);
          return;
        }
        const map = res.boardTimelineByVideo || {};
        const entries = Array.isArray(map[videoId]) ? map[videoId] : [];
        timelineCache = { videoId, entries: entries.slice() };
        resolve(entries.slice());
      });
    });
  }

  function saveTimelineEntry(videoId, entry) {
    return new Promise((resolve) => {
      if (!videoId) {
        resolve([]);
        return;
      }
      chrome.storage.local.get({ boardTimelineByVideo: {} }, (res) => {
        const map = (res && res.boardTimelineByVideo) || {};
        const existing = Array.isArray(map[videoId]) ? map[videoId].slice() : [];
        existing.push(entry);
        existing.sort((a, b) => a.time - b.time);
        while (existing.length > TIMELINE_MAX_ENTRIES) {
          existing.shift();
        }
        map[videoId] = existing;

        const keys = Object.keys(map);
        if (keys.length > TIMELINE_MAX_VIDEOS) {
          keys.sort((a, b) => {
            const ta = map[a]?.[map[a].length - 1]?.createdAt || 0;
            const tb = map[b]?.[map[b].length - 1]?.createdAt || 0;
            return ta - tb;
          });
          while (keys.length > TIMELINE_MAX_VIDEOS) {
            const drop = keys.shift();
            delete map[drop];
          }
        }

        timelineCache = { videoId, entries: existing.slice() };
        chrome.storage.local.set({ boardTimelineByVideo: map }, () => {
          resolve(existing.slice());
        });
      });
    });
  }

  function clearTimelineForVideo(videoId) {
    return new Promise((resolve) => {
      if (!videoId) {
        resolve();
        return;
      }
      lastTimelineSig = null;
      lastTimelineVideoTime = -10;
      timelineCache = { videoId, entries: [] };
      chrome.storage.local.get({ boardTimelineByVideo: {} }, (res) => {
        const map = (res && res.boardTimelineByVideo) || {};
        delete map[videoId];
        chrome.storage.local.set({ boardTimelineByVideo: map }, () => resolve());
      });
    });
  }

  async function captureTimelineFrame(force = false) {
    if (!settings.enabled || !gl || gl.isContextLost() || !videoEl || !isVideoRoute()) {
      return { ok: false, error: "Enable Hugo on a playing video first." };
    }
    if (statusState === "CORS_BLOCKED") {
      return { ok: false, error: "Video stream blocks pixel access." };
    }
    if (texW <= 0 || texH <= 0) {
      return { ok: false, error: "Board buffer not ready yet." };
    }

    ensureSnapshotBuffers(TIMELINE_W, TIMELINE_H);
    runCompositePass({
      targetFbo: snapshotFbo,
      viewportW: TIMELINE_W,
      viewportH: TIMELINE_H,
      teacherOpacity: 0.0,
      zoom: 1.0,
      panX: 0.0,
      panY: 0.0,
    });

    if (!timelineCanvas) {
      timelineCanvas = document.createElement("canvas");
      timelineCanvas.width = TIMELINE_W;
      timelineCanvas.height = TIMELINE_H;
      timelineCtx = timelineCanvas.getContext("2d");
      timelineImgData = timelineCtx.createImageData(TIMELINE_W, TIMELINE_H);
      timelineReadBuf = new Uint8Array(TIMELINE_W * TIMELINE_H * 4);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, snapshotFbo);
    gl.readPixels(0, 0, TIMELINE_W, TIMELINE_H, gl.RGBA, gl.UNSIGNED_BYTE, timelineReadBuf);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const dst = timelineImgData.data;
    const rowBytes = TIMELINE_W * 4;
    for (let y = 0; y < TIMELINE_H; y++) {
      dst.set(
        timelineReadBuf.subarray((TIMELINE_H - 1 - y) * rowBytes, (TIMELINE_H - y) * rowBytes),
        y * rowBytes
      );
    }
    timelineCtx.putImageData(timelineImgData, 0, 0);
    const sig = computeThumbSignature(timelineCtx, TIMELINE_W, TIMELINE_H);
    const curTime = videoEl.currentTime || 0;

    if (!force && lastTimelineSig) {
      const diff = sigDiff(sig, lastTimelineSig);
      if (diff < 12 || Math.abs(curTime - lastTimelineVideoTime) < 3.0) {
        return { ok: true, skipped: true };
      }
    }

    const videoId = getCurrentVideoId();
    if (!videoId) return { ok: false, error: "No video ID." };

    const utils = globalThis.HugoLectureUtils;
    const label = utils ? utils.formatTimestamp(curTime) : `${Math.floor(curTime)}s`;
    const dataUrl = timelineCanvas.toDataURL("image/jpeg", 0.72);
    const entry = {
      id: `${Date.now()}-${Math.floor(curTime * 10)}`,
      time: Math.round(curTime * 10) / 10,
      label,
      dataUrl,
      createdAt: Date.now(),
    };

    lastTimelineSig = sig;
    lastTimelineVideoTime = curTime;
    const entries = await saveTimelineEntry(videoId, entry);
    return { ok: true, entry, entries };
  }

  function maybeAutoCaptureTimeline() {
    if (!settings.enabled || !hasMask || !videoEl || videoEl.paused || videoEl.ended) return;
    const now = performance.now();
    if (now - lastTimelineCheckTime < 2600) return;
    lastTimelineCheckTime = now;
    captureTimelineFrame(false).catch(() => {});
  }

  // --- Feature 2: Smart "Writing-Speed" Auto-Pacing ---

  let autoPaceTimer = null;
  let autoPaceAudioCtx = null;
  let autoPaceAnalyser = null;
  let autoPaceSource = null;
  let autoPaceBuf = null;
  let autoPaceStream = null;
  let autoPaceIsFast = false;
  let autoPaceSavedRate = 1.0;
  let autoPaceSilenceStart = 0;
  let autoPaceLastCaption = "";
  let autoPaceLastCaptionTime = 0;

  function initAutoPaceAudio() {
    if (!videoEl || autoPaceAnalyser) return;
    try {
      const capFn = videoEl.captureStream || videoEl.mozCaptureStream;
      if (typeof capFn !== "function") return;
      autoPaceStream = capFn.call(videoEl);
      if (!autoPaceStream || autoPaceStream.getAudioTracks().length === 0) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      autoPaceAudioCtx = new AudioCtx();
      autoPaceSource = autoPaceAudioCtx.createMediaStreamSource(autoPaceStream);
      autoPaceAnalyser = autoPaceAudioCtx.createAnalyser();
      autoPaceAnalyser.fftSize = 512;
      autoPaceSource.connect(autoPaceAnalyser);
      autoPaceBuf = new Float32Array(autoPaceAnalyser.fftSize);
    } catch (_) {
      autoPaceAnalyser = null;
    }
  }

  function stopAutoPace(restoreRate = true) {
    if (autoPaceTimer) {
      clearInterval(autoPaceTimer);
      autoPaceTimer = null;
    }
    if (restoreRate && autoPaceIsFast && videoEl) {
      videoEl.playbackRate = autoPaceSavedRate || 1.0;
    }
    autoPaceIsFast = false;
    autoPaceSilenceStart = 0;
    if (autoPaceSource) {
      try {
        autoPaceSource.disconnect();
      } catch (_) {}
      autoPaceSource = null;
    }
    if (autoPaceAudioCtx) {
      try {
        autoPaceAudioCtx.close();
      } catch (_) {}
      autoPaceAudioCtx = null;
    }
    autoPaceAnalyser = null;
    autoPaceBuf = null;
    autoPaceStream = null;
  }

  function syncAutoPaceState() {
    if (!settings.enabled || !settings.autoPaceEnabled || !videoEl || videoEl.paused || videoEl.ended) {
      stopAutoPace(true);
      return;
    }
    initAutoPaceAudio();
    if (autoPaceTimer) return;

    autoPaceTimer = setInterval(() => {
      if (!settings.enabled || !settings.autoPaceEnabled || !videoEl || videoEl.paused || videoEl.ended) {
        stopAutoPace(true);
        return;
      }

      const now = performance.now();
      let isSpeaking = false;

      if (autoPaceAnalyser && autoPaceBuf) {
        if (autoPaceAudioCtx?.state === "suspended") {
          autoPaceAudioCtx.resume().catch(() => {});
        }
        autoPaceAnalyser.getFloatTimeDomainData(autoPaceBuf);
        let sumSq = 0;
        for (let i = 0; i < autoPaceBuf.length; i++) {
          sumSq += autoPaceBuf[i] * autoPaceBuf[i];
        }
        const rms = Math.sqrt(sumSq / autoPaceBuf.length);
        if (rms > 0.012) {
          isSpeaking = true;
        }
      }

      // Secondary caption activity check
      const capEl = playerEl?.querySelector(".ytp-caption-segment");
      const capText = capEl ? capEl.textContent.trim() : "";
      if (capText && capText !== autoPaceLastCaption) {
        autoPaceLastCaption = capText;
        autoPaceLastCaptionTime = now;
      }
      if (now - autoPaceLastCaptionTime < 1400) {
        isSpeaking = true;
      }

      if (isSpeaking) {
        autoPaceSilenceStart = 0;
        if (autoPaceIsFast) {
          videoEl.playbackRate = autoPaceSavedRate || 1.0;
          autoPaceIsFast = false;
          showToast(`Hugo: Normal speed (${videoEl.playbackRate}x)`);
        }
      } else {
        if (autoPaceSilenceStart === 0) {
          autoPaceSilenceStart = now;
        } else if (!autoPaceIsFast && now - autoPaceSilenceStart >= 1800) {
          const fastRate = Math.max(1.25, Math.min(2.5, Number(settings.autoPaceFastRate) || 1.75));
          autoPaceSavedRate = videoEl.playbackRate || 1.0;
          if (videoEl.playbackRate < fastRate) {
            videoEl.playbackRate = fastRate;
            autoPaceIsFast = true;
            showToast(`Hugo: Auto-Pace ${fastRate}x (silent writing)`);
          }
        }
      }
    }, 250);
  }

  // --- Feature 4: Select-on-Board AI Tutor (Box-to-Explain) ---

  let boxOverlayEl = null;
  let boxRectEl = null;
  let explainCardEl = null;
  let boxDragStart = null;

  function exitBoxExplainMode() {
    boxDragStart = null;
    if (boxOverlayEl) {
      boxOverlayEl.remove();
      boxOverlayEl = null;
      boxRectEl = null;
    }
    if (explainCardEl) {
      explainCardEl.remove();
      explainCardEl = null;
    }
  }

  function cropCleanBoardRegion(normX, normY, normW, normH) {
    const full = captureCleanBoardSnapshot();
    if (!full.ok) return Promise.resolve(full);

    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        // Account for current zoom & pan so the box selects the exact visible region
        const z = Math.max(1.0, zoomLevel);
        const u0 = Math.max(0, Math.min(1, (normX - 0.5) / z + 0.5 + panX));
        const v0 = Math.max(0, Math.min(1, (normY - 0.5) / z + 0.5 - panY));
        const u1 = Math.max(0, Math.min(1, (normX + normW - 0.5) / z + 0.5 + panX));
        const v1 = Math.max(0, Math.min(1, (normY + normH - 0.5) / z + 0.5 - panY));

        const sx = Math.max(0, Math.floor(Math.min(u0, u1) * img.width));
        const sy = Math.max(0, Math.floor(Math.min(v0, v1) * img.height));
        const sw = Math.max(8, Math.min(img.width - sx, Math.ceil(Math.abs(u1 - u0) * img.width)));
        const sh = Math.max(8, Math.min(img.height - sy, Math.ceil(Math.abs(v1 - v0) * img.height)));

        const cropCanvas = document.createElement("canvas");
        cropCanvas.width = sw;
        cropCanvas.height = sh;
        const ctx = cropCanvas.getContext("2d");
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
        resolve({ ok: true, dataUrl: cropCanvas.toDataURL("image/png"), width: sw, height: sh });
      };
      img.onerror = () => resolve({ ok: false, error: "Failed to process board crop." });
      img.src = full.dataUrl;
    });
  }

  function showExplainCard(cropResult) {
    if (!playerEl) return;
    if (explainCardEl) explainCardEl.remove();

    const card = document.createElement("div");
    card.id = "yt-boardview-explain-card";

    const header = document.createElement("div");
    header.className = "bv-explain-header";
    const titleSpan = document.createElement("span");
    titleSpan.textContent = "Board Tutor";
    header.appendChild(titleSpan);
    const closeBtn = document.createElement("button");
    closeBtn.className = "bv-explain-close";
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", () => exitBoxExplainMode());
    header.appendChild(closeBtn);

    const preview = document.createElement("img");
    preview.className = "bv-explain-preview";
    if (typeof cropResult.dataUrl === "string" && cropResult.dataUrl.startsWith("data:image/png;base64,")) {
      preview.src = cropResult.dataUrl;
    }
    preview.alt = "Selected board region";

    const input = document.createElement("input");
    input.className = "bv-explain-input";
    input.type = "text";
    input.placeholder = "Ask about this (default: Explain step-by-step)";

    const actions = document.createElement("div");
    actions.className = "bv-explain-actions";

    const askBtn = document.createElement("button");
    askBtn.className = "bv-explain-btn primary";
    askBtn.type = "button";
    askBtn.textContent = "Explain with AI";

    const copyBtn = document.createElement("button");
    copyBtn.className = "bv-explain-btn";
    copyBtn.type = "button";
    copyBtn.textContent = "Copy Crop";

    const saveNoteBtn = document.createElement("button");
    saveNoteBtn.className = "bv-explain-btn";
    saveNoteBtn.type = "button";
    saveNoteBtn.textContent = "Save Note";

    actions.append(askBtn, copyBtn, saveNoteBtn);

    const output = document.createElement("div");
    output.className = "bv-explain-output";

    let latestExplanation = "";

    askBtn.addEventListener("click", () => {
      askBtn.disabled = true;
      askBtn.textContent = "Thinking...";
      output.textContent = "Analyzing selected board region...";
      chrome.runtime.sendMessage(
        {
          type: "EXPLAIN_BOARD_REGION",
          imageDataUrl: cropResult.dataUrl,
          prompt: input.value.trim(),
        },
        (res) => {
          askBtn.disabled = false;
          askBtn.textContent = "Explain with AI";
          if (chrome.runtime.lastError) {
            output.textContent = chrome.runtime.lastError.message;
            return;
          }
          if (res?.ok) {
            latestExplanation = res.answer;
            output.textContent = res.answer;
          } else {
            output.textContent = res?.error || "Failed to get explanation.";
          }
        }
      );
    });

    copyBtn.addEventListener("click", async () => {
      try {
        const resp = await fetch(cropResult.dataUrl);
        const blob = await resp.blob();
        await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          copyBtn.textContent = "Copy Crop";
        }, 1500);
      } catch {
        copyBtn.textContent = "Copy failed";
      }
    });

    saveNoteBtn.addEventListener("click", () => {
      const utils = globalThis.HugoLectureUtils;
      const vid = getCurrentVideoId();
      if (!utils || !vid || !videoEl) return;
      const text =
        latestExplanation ||
        input.value.trim() ||
        `Board selection (${utils.formatTimestamp(videoEl.currentTime)})`;
      chrome.storage.local.get({ lectureNotesByVideo: {} }, (res) => {
        const map = (res && res.lectureNotesByVideo) || {};
        const item = utils.createNoteItem({
          timestamp: videoEl.currentTime,
          text: text.slice(0, 1000),
          type: "note",
        });
        const updated = utils.upsertVideoNotes(map, {
          videoId: vid,
          title: getVideoTitle(),
          url: location.href,
          item,
        });
        chrome.storage.local.set({ lectureNotesByVideo: updated }, () => {
          saveNoteBtn.textContent = "Saved!";
          setTimeout(() => {
            saveNoteBtn.textContent = "Save Note";
          }, 1500);
        });
      });
    });

    card.append(header, preview, input, actions, output);
    playerEl.appendChild(card);
    explainCardEl = card;
  }

  function startBoxExplainMode() {
    if (!settings.enabled || !playerEl || !overlayCanvas) return;
    exitBoxExplainMode();

    const overlay = document.createElement("div");
    overlay.id = "yt-boardview-box-overlay";
    const rect = document.createElement("div");
    rect.id = "yt-boardview-box-rect";
    overlay.appendChild(rect);

    showToast("Drag a box on the board to explain (Esc to cancel)");

    overlay.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const bounds = overlay.getBoundingClientRect();
      boxDragStart = {
        x: e.clientX - bounds.left,
        y: e.clientY - bounds.top,
        w: bounds.width,
        h: bounds.height,
      };
      rect.style.display = "block";
      rect.style.left = `${boxDragStart.x}px`;
      rect.style.top = `${boxDragStart.y}px`;
      rect.style.width = "0px";
      rect.style.height = "0px";
    });

    overlay.addEventListener("mousemove", (e) => {
      if (!boxDragStart) return;
      const bounds = overlay.getBoundingClientRect();
      const curX = Math.max(0, Math.min(bounds.width, e.clientX - bounds.left));
      const curY = Math.max(0, Math.min(bounds.height, e.clientY - bounds.top));
      const left = Math.min(boxDragStart.x, curX);
      const top = Math.min(boxDragStart.y, curY);
      const width = Math.abs(curX - boxDragStart.x);
      const height = Math.abs(curY - boxDragStart.y);
      rect.style.left = `${left}px`;
      rect.style.top = `${top}px`;
      rect.style.width = `${width}px`;
      rect.style.height = `${height}px`;
    });

    overlay.addEventListener("mouseup", async (e) => {
      if (!boxDragStart) return;
      const bounds = overlay.getBoundingClientRect();
      const curX = Math.max(0, Math.min(bounds.width, e.clientX - bounds.left));
      const curY = Math.max(0, Math.min(bounds.height, e.clientY - bounds.top));
      const left = Math.min(boxDragStart.x, curX);
      const top = Math.min(boxDragStart.y, curY);
      const width = Math.abs(curX - boxDragStart.x);
      const height = Math.abs(curY - boxDragStart.y);
      boxDragStart = null;
      overlay.remove();
      boxOverlayEl = null;
      boxRectEl = null;

      if (width < 16 || height < 16 || bounds.width <= 0 || bounds.height <= 0) {
        showToast("Selection too small");
        return;
      }

      const cropRes = await cropCleanBoardRegion(
        left / bounds.width,
        top / bounds.height,
        width / bounds.width,
        height / bounds.height
      );
      if (!cropRes.ok) {
        showToast(cropRes.error || "Could not crop board");
        return;
      }
      showExplainCard(cropRes);
    });

    playerEl.appendChild(overlay);
    boxOverlayEl = overlay;
    boxRectEl = rect;
  }

  // --- Keyboard shortcuts (Alt+B/R/S/P/0/M) ---

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && (boxOverlayEl || explainCardEl)) {
      e.preventDefault();
      exitBoxExplainMode();
      return;
    }
    if (e.repeat) return;
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.target && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName))) {
      return;
    }
    if (e.code === "KeyB") {
      e.preventDefault();
      chrome.storage.local.set({ enabled: !settings.enabled });
    } else if (e.code === "KeyR" && settings.enabled) {
      e.preventDefault();
      resetBoardMemory(true);
    } else if (e.code === "KeyS" && settings.enabled) {
      e.preventDefault();
      handleSnapshotDownload();
    } else if (e.code === "KeyP" && settings.enabled) {
      e.preventDefault();
      togglePeekState();
    } else if (e.code === "KeyE" && settings.enabled) {
      e.preventDefault();
      startBoxExplainMode();
    } else if ((e.code === "Digit0" || e.code === "Numpad0" || e.key === "0") && settings.enabled) {
      e.preventDefault();
      resetZoomState();
      showToast("Hugo: Zoom reset (1.0x)");
    } else if (e.code === "KeyM" && videoEl && isVideoRoute()) {
      e.preventDefault();
      saveQuickBookmark();
    }
  });

  // --- Boot & YouTube SPA Navigation ---

  let playerAttachObserver = null;

  function ensureAttachedWithObserver() {
    if (playerAttachObserver) {
      playerAttachObserver.disconnect();
      playerAttachObserver = null;
    }
    if (!isVideoRoute()) return;
    if (!attachToPlayer()) {
      playerAttachObserver = new MutationObserver(() => {
        if (attachToPlayer()) {
          playerAttachObserver?.disconnect();
          playerAttachObserver = null;
        }
      });
      playerAttachObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  function boot() {
    loadSettings();
    ensureAttachedWithObserver();
  }

  window.addEventListener("yt-navigate-finish", () => {
    setTimeout(() => {
      if (!isVideoRoute()) {
        if (playerAttachObserver) {
          playerAttachObserver.disconnect();
          playerAttachObserver = null;
        }
        teardownResources(true);
        videoEl = null;
        playerEl = null;
        setStatus("IDLE", "Not on a YouTube video page");
        return;
      }
      ensureAttachedWithObserver();
      invalidateAndResetBoard(false);
    }, 300);
  });

  boot();
})();
