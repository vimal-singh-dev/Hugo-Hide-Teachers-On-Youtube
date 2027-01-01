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
   * Suppresses isolated 1-pixel false-positive speckles (4-neighbor support check)
   * before dilation so noisy MediaPipe pixels do not expand into flickering blocks.
   */
  function despeckleMask(src, dst, width, height, minSupportConf, scratch) {
    if (width <= 0 || height <= 0) return dst;
    const len = width * height;
    if (width < 3 || height < 3) {
      copyBytes(src, dst, len);
      return dst;
    }

    const supportThresh = Number.isFinite(minSupportConf) ? minSupportConf : 40;
    const sc = ensureSeparableScratch(scratch, width, height);
    const tmp = src === dst ? sc.buf : src;
    if (src === dst) {
      copyBytes(src, tmp, len);
    }

    // Copy border rows/cols as-is, filter interior
    for (let x = 0; x < width; x++) {
      dst[x] = tmp[x];
      dst[(height - 1) * width + x] = tmp[(height - 1) * width + x];
    }

    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      dst[row] = tmp[row];
      dst[row + width - 1] = tmp[row + width - 1];
      for (let x = 1; x < width - 1; x++) {
        const idx = row + x;
        const v = tmp[idx];
        if (v === 0) {
          dst[idx] = 0;
          continue;
        }
        let neighbors = 0;
        if (tmp[idx - 1] >= supportThresh) neighbors++;
        if (tmp[idx + 1] >= supportThresh) neighbors++;
        if (tmp[idx - width] >= supportThresh) neighbors++;
        if (tmp[idx + width] >= supportThresh) neighbors++;
        if (neighbors >= 2) {
          dst[idx] = v;
        } else if (neighbors === 1) {
          dst[idx] = v >> 1;
        } else {
          dst[idx] = 0;
        }
      }
    }

    return dst;
  }

  /**
   * Asymmetric temporal EMA smoothing across mask frames:
   * fast attack when person confidence rises (prevents motion leaks),
   * gentle release when confidence drops (eliminates edge shimmer/flicker).
   */
  function smoothMaskTemporal(cur, prev, dst, len, options) {
    if (!cur || !dst || len <= 0) return dst;
    if (!prev || prev.length !== len) {
      copyBytes(cur, dst, len);
      return dst;
    }

    const opts = options || {};
    const attack = Number.isFinite(opts.attack) ? opts.attack : 0.78;
    const release = Number.isFinite(opts.release) ? opts.release : 0.72;
    const snapDelta = Number.isFinite(opts.snapDelta) ? opts.snapDelta : 80;

    for (let i = 0; i < len; i++) {
      const c = cur[i];
      const p = prev[i];
      const diff = c - p;
      if (diff >= snapDelta) {
        dst[i] = c;
      } else if (diff >= 0) {
        dst[i] = Math.round(p + diff * attack);
      } else if (c < 25 && p < 70) {
        // Snap low-confidence tails to zero so uncovered board updates promptly
        dst[i] = c;
      } else {
        dst[i] = Math.round(p + diff * release);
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
    const effectiveBlurR =
      Number.isFinite(opts.blurRadius) && opts.blurRadius >= 0
        ? Math.floor(opts.blurRadius)
        : radii.blurR;
    const smoothPasses =
      Number.isFinite(opts.smoothPasses) && opts.smoothPasses >= 1
        ? Math.min(3, Math.floor(opts.smoothPasses))
        : 1;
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
      !sc.cleanRaw ||
      !sc.dilated ||
      !sc.soft ||
      !sc.wide ||
      !sc.dilateSeed ||
      !sc.wideSeed ||
      !sc.rgb
    ) {
      sc.width = width;
      sc.height = height;
      sc.cleanRaw = new Uint8Array(len);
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

    let sourceMask = rawMask;
    if (opts.despeckle) {
      despeckleMask(rawMask, sc.cleanRaw, width, height, opts.despeckleSupportConf, sc.work);
      sourceMask = sc.cleanRaw;
    }

    if (dilateMinConf > 0) {
      const dSeed = sc.dilateSeed;
      for (let i = 0; i < len; i++) {
        const v = sourceMask[i];
        dSeed[i] = v >= dilateMinConf ? v : 0;
      }
      dilateMaskSeparable(dSeed, sc.dilated, width, height, radii.dilateR, sc.work);
    } else {
      dilateMaskSeparable(sourceMask, sc.dilated, width, height, radii.dilateR, sc.work);
    }
    boxBlurSeparable(sc.dilated, sc.soft, width, height, effectiveBlurR, sc.work);
    for (let p = 1; p < smoothPasses; p++) {
      boxBlurSeparable(sc.soft, sc.soft, width, height, effectiveBlurR, sc.work);
    }

    if (wideMinConf > 0) {
      const seed = sc.wideSeed;
      for (let i = 0; i < len; i++) {
        const v = sourceMask[i];
        seed[i] = v >= wideMinConf ? v : 0;
      }
      dilateMaskSeparable(seed, sc.wide, width, height, effectiveWideR, sc.work);
    } else {
      dilateMaskSeparable(sourceMask, sc.wide, width, height, effectiveWideR, sc.work);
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
        blurR: effectiveBlurR,
      },
    };
  }

  function createSmartVisibilityState(gridW = 96, gridH = 54) {
    const w = Math.max(1, Math.floor(gridW));
    const h = Math.max(1, Math.floor(gridH));
    const len = w * h;
    return {
      gridW: w,
      gridH: h,
      boardSeen: new Uint8Array(len),
      boardRefLuma: new Uint8Array(len),
      prevMaskGrid: new Uint8Array(len),
      hasPrevMask: false,
      lastActivityMs: 0,
      teacherVisible: true,
      reason: "board_occluded",
      unseenRatio: 1,
      writingPixels: 0,
      motionRatio: 0,
    };
  }

  function resetSmartVisibilityState(state) {
    if (!state) return;
    state.boardSeen.fill(0);
    state.boardRefLuma.fill(0);
    state.prevMaskGrid.fill(0);
    state.hasPrevMask = false;
    state.lastActivityMs = 0;
    state.teacherVisible = true;
    state.reason = "board_occluded";
    state.unseenRatio = 1;
    state.writingPixels = 0;
    state.motionRatio = 0;
  }

  /**
   * Evaluate whether the teacher should be shown or hidden based on:
   * 1. Whether the board/slide behind the teacher has been completely observed (boardSeen).
   * 2. Whether new writing is appearing on the board or the teacher is gesturing/explaining.
   * Zero per-frame allocations.
   */
  function updateSmartVisibilityState(
    state,
    rawMask,
    maskW,
    maskH,
    lumaFrame,
    frameW,
    frameH,
    nowMs = 0,
    opts = {}
  ) {
    if (!state || !rawMask || maskW <= 0 || maskH <= 0) {
      return state;
    }

    const gridW = state.gridW;
    const gridH = state.gridH;
    const gridLen = gridW * gridH;
    const hasLuma = Boolean(lumaFrame && frameW > 0 && frameH > 0);

    const teacherThresh = Number.isFinite(opts.teacherThresh) ? opts.teacherThresh : 64;
    const bgThresh = Number.isFinite(opts.bgThresh) ? opts.bgThresh : 30;
    const unseenRatioThresh = Number.isFinite(opts.unseenRatioThresh) ? opts.unseenRatioThresh : 0.02;
    const writeLumaThresh = Number.isFinite(opts.writeLumaThresh) ? opts.writeLumaThresh : 24;
    const minWritingPixels = Number.isFinite(opts.minWritingPixels)
      ? opts.minWritingPixels
      : Math.max(5, Math.round(gridLen * 0.0012));
    const motionDeltaThresh = Number.isFinite(opts.motionDeltaThresh) ? opts.motionDeltaThresh : 96;
    const minMotionPixels = Number.isFinite(opts.minMotionPixels)
      ? opts.minMotionPixels
      : Math.max(8, Math.round(gridLen * 0.0018));
    const motionRatioThresh = Number.isFinite(opts.motionRatioThresh) ? opts.motionRatioThresh : 0.06;
    const settleMs = Number.isFinite(opts.settleMs) ? opts.settleMs : 600;

    const boardSeen = state.boardSeen;
    const boardRefLuma = state.boardRefLuma;
    const prevMaskGrid = state.prevMaskGrid;
    const hasPrevMask = state.hasPrevMask;

    let teacherPixels = 0;
    let unseenTeacherPixels = 0;
    let writingPixels = 0;
    let motionPixels = 0;

    for (let gy = 0; gy < gridH; gy++) {
      const my = ((gy * maskH) / gridH) | 0;
      const mRow = my * maskW;
      const ly = hasLuma ? ((gy * frameH) / gridH) | 0 : 0;
      const lRow = ly * frameW;
      const gRow = gy * gridW;

      for (let gx = 0; gx < gridW; gx++) {
        const gIdx = gRow + gx;
        const mx = ((gx * maskW) / gridW) | 0;
        const m = rawMask[mRow + mx];

        if (hasPrevMask) {
          const md = m - prevMaskGrid[gIdx];
          if (md >= motionDeltaThresh || md <= -motionDeltaThresh) {
            motionPixels++;
          }
        }
        prevMaskGrid[gIdx] = m;

        if (m < bgThresh) {
          const luma = hasLuma ? lumaFrame[lRow + (((gx * frameW) / gridW) | 0)] : 0;
          if (boardSeen[gIdx] === 0) {
            boardSeen[gIdx] = 1;
            if (hasLuma) {
              boardRefLuma[gIdx] = luma;
            }
          } else if (hasLuma) {
            const ref = boardRefLuma[gIdx];
            const diff = luma > ref ? luma - ref : ref - luma;
            if (diff >= writeLumaThresh) {
              writingPixels++;
            }
            // Smoothly absorb new board content into reference luma
            boardRefLuma[gIdx] = Math.round(ref * 0.65 + luma * 0.35);
          }
        } else if (m >= teacherThresh) {
          teacherPixels++;
          if (boardSeen[gIdx] === 0) {
            unseenTeacherPixels++;
          }
        }
      }
    }

    state.hasPrevMask = true;

    const unseenRatio = teacherPixels > 0 ? unseenTeacherPixels / teacherPixels : 0;
    const motionRatio = teacherPixels > 0 ? motionPixels / Math.max(24, teacherPixels) : 0;
    const isOccluded = teacherPixels > 0 && unseenRatio > unseenRatioThresh;
    const isWriting = writingPixels >= minWritingPixels;
    const isExplaining =
      teacherPixels > 0 && motionPixels >= minMotionPixels && motionRatio > motionRatioThresh;

    if (isWriting || isExplaining) {
      state.lastActivityMs = nowMs;
    }

    const activityActive =
      state.lastActivityMs > 0 && nowMs - state.lastActivityMs < settleMs;

    state.unseenRatio = unseenRatio;
    state.writingPixels = writingPixels;
    state.motionRatio = motionRatio;

    if (isOccluded) {
      state.teacherVisible = true;
      state.reason = "board_occluded";
    } else if (activityActive && (teacherPixels > 0 || isWriting)) {
      state.teacherVisible = true;
      state.reason = "writing_or_explaining";
    } else {
      state.teacherVisible = false;
      state.reason = "board_visible";
    }

    return state;
  }

  return {
    computeDilateRadius,
    dilateMaskSeparable,
    boxBlurSeparable,
    despeckleMask,
    smoothMaskTemporal,
    packMaskRgb,
    createSmartVisibilityState,
    resetSmartVisibilityState,
    updateSmartVisibilityState,
  };
});
