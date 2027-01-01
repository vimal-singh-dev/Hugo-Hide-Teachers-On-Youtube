const ALLOWED_ORIGIN = "https://www.youtube.com";
const BLOCKED_FETCH_MESSAGE = "External network requests are disabled in Hugo.";

let segmenter = null;
let personIsInverted = false;
let initPromise = null;
let disposed = false;
let initGeneration = 0;
let networkGuardInstalled = false;
let visionModulePromise = null;

function installNetworkGuard() {
  if (networkGuardInstalled) return;
  networkGuardInstalled = true;

  const originalFetch = globalThis.fetch?.bind(globalThis);
  globalThis.fetch = function guardedFetch(input, init) {
    const rawUrl = input instanceof Request ? input.url : String(input ?? "");
    let url;
    try {
      url = new URL(rawUrl, location.href);
    } catch (_) {
      return Promise.reject(new TypeError(BLOCKED_FETCH_MESSAGE));
    }

    if (url.origin === "https://odml.pa.googleapis.com") {
      return Promise.resolve(new Response("", { status: 200, statusText: "OK" }));
    }

    if (
      url.origin === location.origin ||
      url.protocol === "blob:" ||
      url.protocol === "data:"
    ) {
      if (!originalFetch) {
        return Promise.reject(new TypeError(BLOCKED_FETCH_MESSAGE));
      }
      return originalFetch(input, init);
    }

    return Promise.reject(new TypeError(BLOCKED_FETCH_MESSAGE));
  };
}

function loadVisionModule() {
  installNetworkGuard();
  if (!visionModulePromise) {
    visionModulePromise = import("./lib/mediapipe/vision_bundle.mjs").catch((err) => {
      visionModulePromise = null;
      throw err;
    });
  }
  return visionModulePromise;
}

function postToParent(message) {
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(message, ALLOWED_ORIGIN);
  }
}

function createSegmenter(ImageSegmenter, vision, modelPath, delegate) {
  return ImageSegmenter.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath: modelPath,
      delegate,
    },
    runningMode: "IMAGE",
    outputCategoryMask: false,
    outputConfidenceMasks: true,
  });
}

async function initSegmenter() {
  if (segmenter) return segmenter;
  if (initPromise) return initPromise;

  disposed = false;
  const generation = ++initGeneration;
  initPromise = (async () => {
    const { FilesetResolver, ImageSegmenter } = await loadVisionModule();
    if (disposed || generation !== initGeneration) return null;

    const wasmPath = chrome.runtime.getURL("lib/mediapipe/wasm");
    const modelPath = chrome.runtime.getURL("lib/models/selfie_segmenter.tflite");

    const vision = await FilesetResolver.forVisionTasks(wasmPath);
    if (disposed || generation !== initGeneration) return null;

    let created = null;
    try {
      created = await createSegmenter(ImageSegmenter, vision, modelPath, "GPU");
    } catch (gpuErr) {
      console.warn("[Hugo Segmenter] GPU delegate unavailable, falling back to CPU:", gpuErr);
      created = await createSegmenter(ImageSegmenter, vision, modelPath, "CPU");
    }

    if (disposed || generation !== initGeneration) {
      try {
        created?.close?.();
      } catch (_) {}
      return null;
    }

    segmenter = created;
    personIsInverted = false;
    const labels = typeof segmenter.getLabels === "function" ? segmenter.getLabels() : [];
    // MediaPipe selfie_segmenter outputs background confidence at index 0 in some builds.
    if (labels.length > 0 && labels[0].toLowerCase().includes("background")) {
      personIsInverted = true;
    }

    postToParent({ type: "SEGMENTER_READY" });
    return segmenter;
  })().catch((err) => {
    if (generation === initGeneration) {
      initPromise = null;
      segmenter = null;
    }
    if (!disposed && generation === initGeneration) {
      console.error("[Hugo Segmenter] Initialization failed:", err);
      postToParent({
        type: "SEGMENTER_ERROR",
        message: err?.message || String(err),
      });
    }
    throw err;
  });

  return initPromise;
}

function disposeSegmenter() {
  disposed = true;
  initGeneration++;
  if (segmenter) {
    try {
      segmenter.close?.();
    } catch (_) {}
    segmenter = null;
  }
  initPromise = null;
  personIsInverted = false;
}

window.addEventListener("pagehide", disposeSegmenter);

// Start loading immediately when iframe mounts.
initSegmenter().catch(() => {});

window.addEventListener("message", async (event) => {
  if (event.origin !== ALLOWED_ORIGIN || event.source !== window.parent) return;
  const data = event.data;
  if (!data || typeof data.type !== "string") return;

  if (data.type === "DISPOSE") {
    disposeSegmenter();
    return;
  }

  if (data.type !== "SEGMENT_FRAME") return;

  const { id, bitmap } = data;
  if (typeof id !== "number" || !Number.isFinite(id) || !(bitmap instanceof ImageBitmap)) {
    try {
      bitmap?.close?.();
    } catch (_) {}
    return;
  }

  try {
    const seg = await initSegmenter();
    if (!seg || disposed) {
      try {
        bitmap.close();
      } catch (_) {}
      return;
    }

    const result = seg.segment(bitmap);
    const width = bitmap.width;
    const height = bitmap.height;
    bitmap.close();

    const masks = result?.confidenceMasks;
    if (!masks || masks.length === 0) {
      result?.close?.();
      const empty = new Uint8Array(0);
      event.source?.postMessage(
        { type: "MASK_RESULT", id, width: 0, height: 0, mask: empty },
        ALLOWED_ORIGIN,
        [empty.buffer]
      );
      return;
    }

    // If 2 masks exist ([background, person]), use index 1; otherwise index 0.
    const maskIdx = masks.length > 1 ? 1 : 0;
    const useInvert = masks.length === 1 && personIsInverted;

    const floatData = masks[maskIdx].getAsFloat32Array();
    const out = new Uint8Array(floatData.length);

    if (useInvert) {
      for (let i = 0; i < floatData.length; i++) {
        const v = 1.0 - floatData[i];
        out[i] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255) | 0;
      }
    } else {
      for (let i = 0; i < floatData.length; i++) {
        const v = floatData[i];
        out[i] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255) | 0;
      }
    }

    result.close?.();

    event.source?.postMessage(
      { type: "MASK_RESULT", id, width, height, mask: out },
      ALLOWED_ORIGIN,
      [out.buffer]
    );
  } catch (err) {
    try {
      bitmap.close();
    } catch (_) {}
    event.source?.postMessage(
      { type: "SEGMENTER_ERROR", id, message: err?.message || String(err) },
      ALLOWED_ORIGIN
    );
  }
});
