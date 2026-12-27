import { FilesetResolver, ImageSegmenter } from "./lib/mediapipe/vision_bundle.mjs";

const ALLOWED_ORIGIN = "https://www.youtube.com";

let segmenter = null;
let personIsInverted = false;
let initPromise = null;
let disposed = false;

function createSegmenter(vision, modelPath, delegate) {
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
  initPromise = (async () => {
    const wasmPath = chrome.runtime.getURL("lib/mediapipe/wasm");
    const modelPath = chrome.runtime.getURL("lib/models/selfie_segmenter.tflite");

    const vision = await FilesetResolver.forVisionTasks(wasmPath);
    if (disposed) return null;

    let created = null;
    try {
      created = await createSegmenter(vision, modelPath, "GPU");
    } catch (gpuErr) {
      console.warn("[Hugo Segmenter] GPU delegate unavailable, falling back to CPU:", gpuErr);
      created = await createSegmenter(vision, modelPath, "CPU");
    }

    if (disposed) {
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

    window.parent.postMessage({ type: "SEGMENTER_READY" }, ALLOWED_ORIGIN);
    return segmenter;
  })().catch((err) => {
    initPromise = null;
    segmenter = null;
    if (!disposed) {
      console.error("[Hugo Segmenter] Initialization failed:", err);
      window.parent.postMessage(
        { type: "SEGMENTER_ERROR", message: err?.message || String(err) },
        ALLOWED_ORIGIN
      );
    }
    throw err;
  });

  return initPromise;
}

function disposeSegmenter() {
  disposed = true;
  if (segmenter) {
    try {
      segmenter.close?.();
    } catch (_) {}
    segmenter = null;
  }
  initPromise = null;
  personIsInverted = false;
}

// Start loading immediately when iframe mounts.
initSegmenter().catch(() => {});

window.addEventListener("message", async (event) => {
  if (event.origin !== ALLOWED_ORIGIN) return;
  const data = event.data;
  if (!data || typeof data.type !== "string") return;

  if (data.type === "DISPOSE") {
    disposeSegmenter();
    return;
  }

  if (data.type !== "SEGMENT_FRAME") return;

  const { id, bitmap } = data;
  if (!bitmap) return;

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
