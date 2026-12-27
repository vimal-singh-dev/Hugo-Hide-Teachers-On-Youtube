/**
 * Hugo (YouTube Board Revealer) — Mask Processing Utilities
 * Zero-dependency dual-environment module (browser globalThis.HugoMaskUtils + Node module.exports).
 * Implements O(W*H) separable monotonic-deque max dilation, O(W*H) separable box blur,
 * and 3-channel RGB8 mask packing [m_dilated, m_soft, m_wide] with zero per-frame allocations
 * when scratch buffers are reused.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module !== null && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.HugoMaskUtils = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  function computeDilateRadius(maskExpansion, width, isFullHide) {
    const w = Number.isFinite(width) && width > 0 ? width : 256;
    const scale = Math.max(0.5, w / 256);
    const exp = Number.isFinite(maskExpansion) && maskExpansion > 0 ? maskExpansion : 0;

    let dilateR = Math.max(0, Math.round((exp / 3) * scale));
    if (isFullHide) {
      const minFloor = Math.max(2, Math.round(2 * scale));
      if (dilateR < minFloor) {
        dilateR = minFloor;
      }
    }

    const wideR = dilateR + Math.max(3, Math.round(3 * scale));
    const blurR = 1;

    return { dilateR, wideR, blurR };
  }

  function copyBytes(src, dst, len) {
    if (src === dst) return;
    if (src.length === len && dst.length === len && typeof dst.set === "function") {
      dst.set(src);
      return;
    }
    for (let i = 0; i < len; i++) {
      dst[i] = src[i];
    }
  }

  function ensureSeparableScratch(scratch, width, height) {
    const len = width * height;
    const maxDim = width > height ? width : height;
    const target = scratch || {};
    if (!target.buf || target.buf.length < len) {
      target.buf = new Uint8Array(len);
    }
    if (!target.deque || target.deque.length < maxDim) {
      target.deque = new Int32Array(maxDim);
    }
    return target;
  }

  /**
   * True O(W*H) separable 2D max dilation using a monotonic decreasing index deque.
   * Supports src === dst safely (src -> scratch.buf -> dst) and zero allocations when scratch is pre-sized.
   */
  function dilateMaskSeparable(src, dst, width, height, radius, scratch) {
    if (width <= 0 || height <= 0) return dst;
    const len = width * height;
    const r = Number.isFinite(radius) ? Math.floor(radius) : 0;
    if (r <= 0) {
      copyBytes(src, dst, len);
      return dst;
    }

    const sc = ensureSeparableScratch(scratch, width, height);
    const tmp = sc.buf;
    const deque = sc.deque;

    // Horizontal pass: src -> tmp
    const hPreEnd = r < width ? r : width;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      let head = 0;
      let tail = 0;

      for (let k = 0; k < hPreEnd; k++) {
        const val = src[row + k];
        while (tail > head && src[row + deque[tail - 1]] <= val) {
          tail--;
        }
        deque[tail++] = k;
      }

      for (let x = 0; x < width; x++) {
        const addIdx = x + r;
        if (addIdx < width) {
          const val = src[row + addIdx];
          while (tail > head && src[row + deque[tail - 1]] <= val) {
            tail--;
          }
          deque[tail++] = addIdx;
        }
        const winStart = x - r;
        if (deque[head] < winStart) {
          head++;
        }
        tmp[row + x] = src[row + deque[head]];
      }
    }

    // Vertical pass: tmp -> dst
    const vPreEnd = r < height ? r : height;
    for (let x = 0; x < width; x++) {
      let head = 0;
      let tail = 0;

      for (let k = 0; k < vPreEnd; k++) {
        const val = tmp[k * width + x];
        while (tail > head && tmp[deque[tail - 1] * width + x] <= val) {
          tail--;
        }
        deque[tail++] = k;
      }

      for (let y = 0; y < height; y++) {
        const addIdx = y + r;
        if (addIdx < height) {
          const val = tmp[addIdx * width + x];
          while (tail > head && tmp[deque[tail - 1] * width + x] <= val) {
            tail--;
          }
          deque[tail++] = addIdx;
        }
        const winStart = y - r;
        if (deque[head] < winStart) {
          head++;
        }
        dst[y * width + x] = tmp[deque[head] * width + x];
      }
    }

    return dst;
  }

  /**
   * True O(W*H) separable 2D box blur with clamped boundary replication and rounded division.
   * Supports src === dst safely (src -> scratch.buf -> dst) and zero allocations when scratch is pre-sized.
   */
  function boxBlurSeparable(src, dst, width, height, radius, scratch) {
    if (width <= 0 || height <= 0) return dst;
    const len = width * height;
    const r = Number.isFinite(radius) ? Math.floor(radius) : 0;
    if (r <= 0) {
      copyBytes(src, dst, len);
      return dst;
    }

    const sc = ensureSeparableScratch(scratch, width, height);
    const tmp = sc.buf;
    const span = r * 2 + 1;
    const half = r; // span >> 1; exact rounding for odd span

    // Horizontal pass: src -> tmp
    for (let y = 0; y < height; y++) {
      const row = y * width;
      let sum = src[row] * (r + 1);
      for (let k = 1; k <= r; k++) {
        sum += src[row + (k < width ? k : width - 1)];
      }
      tmp[row] = ((sum + half) / span) | 0;

      for (let x = 1; x < width; x++) {
        const addIdx = x + r < width ? x + r : width - 1;
        const remIdx = x - r - 1 >= 0 ? x - r - 1 : 0;
        sum += src[row + addIdx] - src[row + remIdx];
        tmp[row + x] = ((sum + half) / span) | 0;
      }
    }

    // Vertical pass: tmp -> dst
    for (let x = 0; x < width; x++) {
      let sum = tmp[x] * (r + 1);
      for (let k = 1; k <= r; k++) {
        sum += tmp[(k < height ? k : height - 1) * width + x];
      }
      dst[x] = ((sum + half) / span) | 0;

      for (let y = 1; y < height; y++) {
        const addY = y + r < height ? y + r : height - 1;
        const remY = y - r - 1 >= 0 ? y - r - 1 : 0;
        sum += tmp[addY * width + x] - tmp[remY * width + x];
        dst[y * width + x] = ((sum + half) / span) | 0;
      }
    }

    return dst;
  }

  /**
   * Packs 3-channel RGB8 mask [m_dilated, m_soft, m_wide] into a reused Uint8Array(width * height * 3).
   * Reuses all intermediate buffers inside scratch; allocates/resizes only when (width, height) changes.
   */
  function packMaskRgb(rawMask, width, height, options, scratch) {
    const opts = options || {};
    const radii = computeDilateRadius(
      opts.maskExpansion !== undefined ? opts.maskExpansion : 0,
      width,
      Boolean(opts.isFullHide)
    );
    const effectiveWideR =
      Number.isFinite(opts.wideRadius) && opts.wideRadius >= radii.dilateR
        ? Math.floor(opts.wideRadius)
        : radii.wideR;
    const wideMinConf =
      Number.isFinite(opts.wideMinConf) && opts.wideMinConf > 0
        ? Math.min(255, Math.floor(opts.wideMinConf))
        : 0;
    const dilateMinConf =
      Number.isFinite(opts.dilateMinConf) && opts.dilateMinConf > 0
        ? Math.min(255, Math.floor(opts.dilateMinConf))
        : 0;

    const len = width * height;
    const sc = scratch || {};

    if (
      sc.width !== width ||
      sc.height !== height ||
      !sc.dilated ||
      !sc.soft ||
      !sc.wide ||
      !sc.dilateSeed ||
      !sc.wideSeed ||
      !sc.rgb
    ) {
      sc.width = width;
      sc.height = height;
      sc.dilated = new Uint8Array(len);
      sc.soft = new Uint8Array(len);
      sc.wide = new Uint8Array(len);
      sc.dilateSeed = new Uint8Array(len);
      sc.wideSeed = new Uint8Array(len);
      sc.rgb = new Uint8Array(len * 3);
      sc.work = ensureSeparableScratch(sc.work, width, height);
    } else {
      sc.work = ensureSeparableScratch(sc.work, width, height);
    }

    if (dilateMinConf > 0) {
      const dSeed = sc.dilateSeed;
      for (let i = 0; i < len; i++) {
        const v = rawMask[i];
        dSeed[i] = v >= dilateMinConf ? v : 0;
      }
      dilateMaskSeparable(dSeed, sc.dilated, width, height, radii.dilateR, sc.work);
    } else {
      dilateMaskSeparable(rawMask, sc.dilated, width, height, radii.dilateR, sc.work);
    }
    boxBlurSeparable(sc.dilated, sc.soft, width, height, radii.blurR, sc.work);

    if (wideMinConf > 0) {
      const seed = sc.wideSeed;
      for (let i = 0; i < len; i++) {
        const v = rawMask[i];
        seed[i] = v >= wideMinConf ? v : 0;
      }
      dilateMaskSeparable(seed, sc.wide, width, height, effectiveWideR, sc.work);
    } else {
      dilateMaskSeparable(rawMask, sc.wide, width, height, effectiveWideR, sc.work);
    }

    const dilated = sc.dilated;
    const soft = sc.soft;
    const wide = sc.wide;
    const rgb = sc.rgb;

    for (let i = 0, j = 0; i < len; i++, j += 3) {
      const d = dilated[i];
      const w = wide[i];
      rgb[j] = d;
      rgb[j + 1] = soft[i];
      rgb[j + 2] = w < d ? d : w;
    }

    return {
      rgb,
      width,
      height,
      radii: {
        dilateR: radii.dilateR,
        wideR: effectiveWideR,
        blurR: radii.blurR,
      },
    };
  }

  return {
    computeDilateRadius,
    dilateMaskSeparable,
    boxBlurSeparable,
    packMaskRgb,
  };
});
