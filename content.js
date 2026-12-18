(() => {
  "use strict";

  const EXTENSION_ORIGIN = new URL(chrome.runtime.getURL("")).origin;
  const DEFAULT_SETTINGS = {
    enabled: false,
    teacherOpacity: 0,      // 0 = completely hidden, 100 = normal
    maskExpansion: 6,       // 0..20 px feather/dilation
    boardUpdateSpeed: 0.35, // 0.05..1.0
    autoSceneReset: true,
  };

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

  // WebGL2 state
  let gl = null;
  let quadVao = null;
  let updateProgram = null;
  let compositeProgram = null;
  let updateUniforms = null;
  let compositeUniforms = null;
  let videoTex = null;
  let maskTex = null;
  let cleanTex = [null, null];
  let cleanFbo = [null, null];
  let cleanIdx = 0;
  let texW = 0;
  let texH = 0;
  let boardInitialized = false;
  let forceResetNextFrame = false;
  let lastVideoSrc = "";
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

  // Segmentation iframe & mask pipeline
  let segIframe = null;
  let segReady = false;
  let segInFlight = false;
  let frameCounter = 0;
  let latestMask = null;
  let latestMaskW = 0;
  let latestMaskH = 0;
  let maskDirty = false;
  let lastSegSendTime = 0;

  // Scheduling handles
  let rvfcHandle = null;
  let rafHandle = null;

  // --- Helpers ---

  function showToast(text, duration = 2200) {
    if (!playerEl) return;
    if (!toastEl) {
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

  function resetBoardMemory(notify = false) {
    boardInitialized = false;
    forceResetNextFrame = true;
    prevSceneData = null;
    if (notify) showToast("BoardView: Board memory reset");
    if (settings.enabled && videoEl?.paused) {
      renderCurrentFrame(false);
    }
  }

  // --- Settings sync ---

  function loadSettings() {
    chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
      settings = { ...DEFAULT_SETTINGS, ...stored };
      applyEnabledState();
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let enabledChanged = false;
    for (const [key, { newValue }] of Object.entries(changes)) {
      if (key in settings) {
        settings[key] = newValue;
        if (key === "enabled") enabledChanged = true;
      }
    }
    if (enabledChanged) {
      applyEnabledState();
    } else if (settings.enabled && videoEl?.paused) {
      // Live preview when adjusting sliders while paused
      renderCurrentFrame(false);
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || !msg.type) return;
    if (msg.type === "GET_STATUS") {
      sendResponse({
        status: statusState,
        message: statusMessage,
        hasVideo: Boolean(videoEl),
        settings,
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
      chrome.storage.local.set({ enabled: next });
      sendResponse({ enabled: next });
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

  const UPDATE_CLEAN_FRAG = `#version 300 es
    precision mediump float;
    in vec2 v_uv;
    uniform sampler2D u_video;
    uniform sampler2D u_clean;
    uniform sampler2D u_mask;
    uniform float u_updateSpeed;
    uniform int u_reset;
    out vec4 fragColor;

    void main() {
      vec4 cur = texture(u_video, v_uv);
      if (u_reset == 1) {
        fragColor = vec4(cur.rgb, 1.0);
        return;
      }
      vec4 prev = texture(u_clean, v_uv);
      float m = texture(u_mask, v_uv).r;
      if (m < 0.16) {
        vec3 d = abs(cur.rgb - prev.rgb);
        float diff = d.r + d.g + d.b;
        float rate = diff > 0.30 ? min(1.0, u_updateSpeed * 1.85) : u_updateSpeed * 0.40;
        fragColor = vec4(mix(prev.rgb, cur.rgb, rate), 1.0);
      } else {
        fragColor = prev;
      }
    }
  `;

  const COMPOSITE_FRAG = `#version 300 es
    precision mediump float;
    in vec2 v_uv;
    uniform sampler2D u_video;
    uniform sampler2D u_clean;
    uniform sampler2D u_mask;
    uniform float u_teacherOpacity;
    uniform int u_hasMask;
    out vec4 fragColor;

    void main() {
      vec4 cur = texture(u_video, v_uv);
      if (u_hasMask == 0) {
        fragColor = vec4(cur.rgb, 1.0);
        return;
      }
      vec4 clean = texture(u_clean, v_uv);
      float m = texture(u_mask, v_uv).r;
      float alpha = smoothstep(0.15, 0.50, m);
      float hideFactor = alpha * (1.0 - u_teacherOpacity);
      fragColor = vec4(mix(cur.rgb, clean.rgb, hideFactor), 1.0);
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

  function initWebGL() {
    if (gl) return true;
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

    updateUniforms = {
      video: gl.getUniformLocation(updateProgram, "u_video"),
      clean: gl.getUniformLocation(updateProgram, "u_clean"),
      mask: gl.getUniformLocation(updateProgram, "u_mask"),
      updateSpeed: gl.getUniformLocation(updateProgram, "u_updateSpeed"),
      reset: gl.getUniformLocation(updateProgram, "u_reset"),
    };
    compositeUniforms = {
      video: gl.getUniformLocation(compositeProgram, "u_video"),
      clean: gl.getUniformLocation(compositeProgram, "u_clean"),
      mask: gl.getUniformLocation(compositeProgram, "u_mask"),
      teacherOpacity: gl.getUniformLocation(compositeProgram, "u_teacherOpacity"),
      hasMask: gl.getUniformLocation(compositeProgram, "u_hasMask"),
    };

    quadVao = gl.createVertexArray();
    gl.bindVertexArray(quadVao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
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
    cleanTex[0] = createTexture(gl.LINEAR);
    cleanTex[1] = createTexture(gl.LINEAR);
    cleanFbo[0] = gl.createFramebuffer();
    cleanFbo[1] = gl.createFramebuffer();

    return true;
  }

  function ensureCleanBuffers(w, h) {
    if (texW === w && texH === h) return;
    texW = w;
    texH = h;
    for (let i = 0; i < 2; i++) {
      gl.bindTexture(gl.TEXTURE_2D, cleanTex[i]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, cleanFbo[i]);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, cleanTex[i], 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    boardInitialized = false;
    forceResetNextFrame = true;
  }

  // --- Segmenter iframe ---

  function ensureSegmenterIframe() {
    if (segIframe) return;
    segIframe = document.createElement("iframe");
    segIframe.src = chrome.runtime.getURL("segmenter.html");
    segIframe.style.display = "none";
    segIframe.setAttribute("aria-hidden", "true");
    document.documentElement.appendChild(segIframe);
    setStatus("LOADING", "Loading AI segmentation model...");
  }

  window.addEventListener("message", (event) => {
    if (event.origin !== EXTENSION_ORIGIN) return;
    const data = event.data;
    if (!data || !data.type) return;

    if (data.type === "SEGMENTER_READY") {
      segReady = true;
      if (settings.enabled) {
        setStatus("ACTIVE", "Running (WebGL2)");
        showToast("BoardView: AI ready");
      }
    } else if (data.type === "SEGMENTER_ERROR") {
      segInFlight = false;
      setStatus("ERROR", data.message || "Segmentation error");
    } else if (data.type === "MASK_RESULT") {
      segInFlight = false;
      latestMask = processMaskFast(data.mask, data.width, data.height);
      latestMaskW = data.width;
      latestMaskH = data.height;
      maskDirty = true;
    }
  });

  // O(W*H) sliding-window 1D dilation + running-sum box blur (independent of radius)
  function processMaskFast(rawMask, w, h) {
    const r = Math.max(0, Math.round(settings.maskExpansion / 3));
    let buf = rawMask;

    if (r > 0) {
      const tmp = new Uint8Array(w * h);
      const dilated = new Uint8Array(w * h);
      // Horizontal max
      for (let y = 0; y < h; y++) {
        const row = y * w;
        for (let x = 0; x < w; x++) {
          let m = 0;
          const x0 = x - r < 0 ? 0 : x - r;
          const x1 = x + r >= w ? w - 1 : x + r;
          for (let k = x0; k <= x1; k++) {
            const v = buf[row + k];
            if (v > m) m = v;
          }
          tmp[row + x] = m;
        }
      }
      // Vertical max
      for (let y = 0; y < h; y++) {
        const y0 = y - r < 0 ? 0 : y - r;
        const y1 = y + r >= h ? h - 1 : y + r;
        for (let x = 0; x < w; x++) {
          let m = 0;
          for (let k = y0; k <= y1; k++) {
            const v = tmp[k * w + x];
            if (v > m) m = v;
          }
          dilated[y * w + x] = m;
        }
      }
      buf = dilated;
    }

    // O(W*H) running-sum 5x5 box blur (radius 2)
    const blurR = 2;
    const span = blurR * 2 + 1;
    const tmpB = new Uint8Array(w * h);
    const blurred = new Uint8Array(w * h);

    for (let y = 0; y < h; y++) {
      const row = y * w;
      let sum = buf[row] * (blurR + 1);
      for (let k = 1; k <= blurR; k++) {
        sum += buf[row + (k < w ? k : w - 1)];
      }
      tmpB[row] = (sum / span) | 0;
      for (let x = 1; x < w; x++) {
        const addIdx = x + blurR < w ? x + blurR : w - 1;
        const remIdx = x - blurR - 1 >= 0 ? x - blurR - 1 : 0;
        sum += buf[row + addIdx] - buf[row + remIdx];
        tmpB[row + x] = (sum / span) | 0;
      }
    }

    for (let x = 0; x < w; x++) {
      let sum = tmpB[x] * (blurR + 1);
      for (let k = 1; k <= blurR; k++) {
        sum += tmpB[(k < h ? k : h - 1) * w + x];
      }
      blurred[x] = (sum / span) | 0;
      for (let y = 1; y < h; y++) {
        const addY = y + blurR < h ? y + blurR : h - 1;
        const remY = y - blurR - 1 >= 0 ? y - blurR - 1 : 0;
        sum += tmpB[addY * w + x] - tmpB[remY * w + x];
        blurred[y * w + x] = (sum / span) | 0;
      }
    }

    return blurred;
  }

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

  function createPlayerButton() {
    const controls = document.querySelector(".ytp-right-controls");
    if (!controls) return;
    const existing = controls.querySelector(".ytp-boardview-btn");
    if (existing) {
      playerBtn = existing;
      updateButtonUI();
      return;
    }

    const btn = document.createElement("button");
    btn.className = "ytp-button ytp-boardview-btn";
    btn.type = "button";
    btn.title = "BoardView: Hide/Ghost Teacher (Alt+B)";
    btn.setAttribute("aria-label", "Toggle BoardView");

    const svgNS = "http://www.w3.org/2000/svg";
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
    updateButtonUI();
  }

  function updateButtonUI() {
    if (!playerBtn) return;
    playerBtn.classList.toggle("bv-on", settings.enabled);
  }

  function attachToPlayer() {
    const video = document.querySelector("video.html5-main-video");
    const player = document.querySelector("#movie_player");
    if (!video || !player) return false;

    if (videoEl !== video) {
      videoEl = video;
      playerEl = player;
      triedCrossOrigin = false;

      if (!overlayCanvas || !player.contains(overlayCanvas)) {
        overlayCanvas = document.createElement("canvas");
        overlayCanvas.id = "yt-boardview-canvas";
        const container = player.querySelector(".html5-video-container") || player;
        container.appendChild(overlayCanvas);
      }

      if (resizeObserver) resizeObserver.disconnect();
      resizeObserver = new ResizeObserver(syncOverlayBounds);
      resizeObserver.observe(videoEl);
      resizeObserver.observe(playerEl);

      videoEl.addEventListener("loadedmetadata", () => {
        resetBoardMemory(false);
        syncOverlayBounds();
      });
      videoEl.addEventListener("seeked", () => {
        resetBoardMemory(false);
        if (settings.enabled) renderCurrentFrame(true);
      });
      videoEl.addEventListener("play", () => {
        if (settings.enabled) scheduleNextFrame();
      });
    }

    createPlayerButton();
    syncOverlayBounds();
    applyEnabledState();
    return Boolean(document.querySelector(".ytp-right-controls"));
  }

  function applyEnabledState() {
    updateButtonUI();
    if (!overlayCanvas) return;

    if (settings.enabled) {
      if (!initWebGL()) {
        chrome.storage.local.set({ enabled: false });
        return;
      }
      ensureSegmenterIframe();
      overlayCanvas.classList.add("bv-active");
      syncOverlayBounds();
      setStatus(segReady ? "ACTIVE" : "LOADING", segReady ? "Running (WebGL2)" : "Loading AI model...");
      showToast(
        settings.teacherOpacity === 0
          ? "BoardView: Teacher hidden"
          : `BoardView: Ghost mode (${settings.teacherOpacity}%)`
      );
      renderCurrentFrame(true);
      scheduleNextFrame();
    } else {
      overlayCanvas.classList.remove("bv-active");
      stopLoop();
      setStatus("IDLE", "Paused");
    }
  }

  // --- Frame Scheduling (requestVideoFrameCallback with rAF fallback) ---

  function scheduleNextFrame() {
    if (!settings.enabled || !videoEl) return;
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
    if (!settings.autoSceneReset || !latestMask) return false;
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
          if (latestMask[mRow + mx] < 30) {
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
    if (!settings.enabled || !gl || !videoEl || !overlayCanvas) return;
    if (videoEl.readyState < 2 || videoEl.videoWidth === 0 || videoEl.videoHeight === 0) return;

    if (videoEl.src && videoEl.src !== lastVideoSrc) {
      lastVideoSrc = videoEl.src;
      resetBoardMemory(false);
    }

    // Cap internal clean-board texture at 1920x1080 for crispness + speed
    const aspect = videoEl.videoHeight / videoEl.videoWidth;
    const targetW = Math.min(1920, videoEl.videoWidth);
    const targetH = Math.max(1, Math.round(targetW * aspect));
    ensureCleanBuffers(targetW, targetH);

    // Upload current video frame directly GPU-to-GPU
    try {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, videoTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoEl);
    } catch (err) {
      if (err && err.name === "SecurityError") {
        if (!triedCrossOrigin && !videoEl.crossOrigin) {
          triedCrossOrigin = true;
          videoEl.crossOrigin = "anonymous";
        }
        setStatus("CORS_BLOCKED", "Video stream blocks pixel access (DRM/CORS).");
        showToast("BoardView: Stream blocks pixel access", 3500);
        chrome.storage.local.set({ enabled: false });
      }
      return;
    }

    // Send downscaled frame to AI segmenter if ready and not busy
    if (runSegmentation && segReady && !segInFlight) {
      const now = performance.now();
      if (now - lastSegSendTime >= 40) {
        lastSegSendTime = now;
        segInFlight = true;
        const maskW = 256;
        const maskH = Math.max(1, Math.round(maskW * aspect));
        createImageBitmap(videoEl, {
          resizeWidth: maskW,
          resizeHeight: maskH,
          resizeQuality: "low",
        })
          .then((bitmap) => {
            if (!segIframe?.contentWindow) {
              bitmap.close();
              segInFlight = false;
              return;
            }
            segIframe.contentWindow.postMessage(
              { type: "SEGMENT_FRAME", id: ++frameCounter, bitmap },
              EXTENSION_ORIGIN,
              [bitmap]
            );
          })
          .catch(() => {
            segInFlight = false;
          });
      }
    }

    // Upload mask texture only when a new mask arrived
    if (maskDirty && latestMask) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, maskTex);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.R8,
        latestMaskW,
        latestMaskH,
        0,
        gl.RED,
        gl.UNSIGNED_BYTE,
        latestMask
      );
      maskDirty = false;
    }

    if (runSegmentation && checkSceneCut()) {
      forceResetNextFrame = true;
    }

    const hasMask = Boolean(latestMask && latestMaskW > 0);
    gl.bindVertexArray(quadVao);

    // Pass 1: Update clean board texture on GPU (ping-pong FBO)
    if (!boardInitialized || forceResetNextFrame || hasMask) {
      const readIdx = cleanIdx;
      const writeIdx = 1 - cleanIdx;

      gl.bindFramebuffer(gl.FRAMEBUFFER, cleanFbo[writeIdx]);
      gl.viewport(0, 0, texW, texH);
      gl.useProgram(updateProgram);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, videoTex);
      gl.uniform1i(updateUniforms.video, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, cleanTex[readIdx]);
      gl.uniform1i(updateUniforms.clean, 1);

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, maskTex);
      gl.uniform1i(updateUniforms.mask, 2);

      gl.uniform1f(updateUniforms.updateSpeed, settings.boardUpdateSpeed);
      gl.uniform1i(
        updateUniforms.reset,
        !boardInitialized || forceResetNextFrame ? 1 : 0
      );

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      cleanIdx = writeIdx;
      boardInitialized = true;
      forceResetNextFrame = false;
    }

    // Pass 2: Composite final frame to screen
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, overlayCanvas.width, overlayCanvas.height);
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

    gl.uniform1f(
      compositeUniforms.teacherOpacity,
      settings.teacherOpacity / 100
    );
    gl.uniform1i(compositeUniforms.hasMask, hasMask ? 1 : 0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  // --- Keyboard shortcuts (Alt+B toggle, Alt+R reset board) ---

  document.addEventListener("keydown", (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (e.code === "KeyB") {
      e.preventDefault();
      chrome.storage.local.set({ enabled: !settings.enabled });
    } else if (e.code === "KeyR" && settings.enabled) {
      e.preventDefault();
      resetBoardMemory(true);
    }
  });

  // --- Boot & YouTube SPA Navigation ---

  function boot() {
    loadSettings();
    if (!attachToPlayer()) {
      const obs = new MutationObserver(() => {
        if (attachToPlayer()) {
          obs.disconnect();
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  window.addEventListener("yt-navigate-finish", () => {
    setTimeout(() => {
      attachToPlayer();
      resetBoardMemory(false);
    }, 300);
  });

  boot();
})();
