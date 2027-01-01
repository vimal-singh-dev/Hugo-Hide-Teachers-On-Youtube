import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const maskUtils = require("../../shared/mask-utils.js");

function naiveDilate2D(src, w, h, r) {
  const out = new Uint8Array(w * h);
  if (r <= 0) {
    out.set(src);
    return out;
  }
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w - 1, x + r);
      let maxVal = 0;
      for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          const v = src[yy * w + xx];
          if (v > maxVal) maxVal = v;
        }
      }
      out[y * w + x] = maxVal;
    }
  }
  return out;
}

function naiveBoxBlurSeparable(src, w, h, r) {
  const out = new Uint8Array(w * h);
  if (r <= 0) {
    out.set(src);
    return out;
  }
  const span = 2 * r + 1;
  const half = r;
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) {
        const xx = Math.min(w - 1, Math.max(0, x + k));
        sum += src[y * w + xx];
      }
      tmp[y * w + x] = ((sum + half) / span) | 0;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = -r; k <= r; k++) {
        const yy = Math.min(h - 1, Math.max(0, y + k));
        sum += tmp[yy * w + x];
      }
      out[y * w + x] = ((sum + half) / span) | 0;
    }
  }
  return out;
}

function makePatternMask(w, h, seed = 1337) {
  const buf = new Uint8Array(w * h);
  let s = seed >>> 0;
  for (let i = 0; i < buf.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    buf[i] = (s >>> 24) & 0xff;
  }
  return buf;
}

test("dilateMaskSeparable matches naive O(W*H*r) 2D box-max byte-for-byte across dimensions, radii, and edges", () => {
  const cases = [
    { w: 1, h: 1, r: 0 },
    { w: 1, h: 1, r: 3 },
    { w: 5, h: 4, r: 1 },
    { w: 5, h: 4, r: 2 },
    { w: 17, h: 13, r: 0 },
    { w: 17, h: 13, r: 1 },
    { w: 17, h: 13, r: 2 },
    { w: 17, h: 13, r: 3 },
    { w: 17, h: 13, r: 4 },
    { w: 17, h: 13, r: 7 },
    { w: 256, h: 144, r: 2 },
    { w: 256, h: 144, r: 5 },
  ];

  const scratch = {};
  for (const { w, h, r } of cases) {
    const src = makePatternMask(w, h, w * 31 + h * 17 + r);
    const expected = naiveDilate2D(src, w, h, r);
    const out = new Uint8Array(w * h);
    const actual = maskUtils.dilateMaskSeparable(src, out, w, h, r, scratch);
    assert.deepEqual(
      actual,
      expected,
      `Mismatch for dilateMaskSeparable(${w}x${h}, r=${r})`
    );
  }

  // Corner and edge impulse checks + in-place src === dst safety
  const w = 11;
  const h = 9;
  const impulse = new Uint8Array(w * h);
  impulse[0] = 250;
  impulse[w - 1] = 200;
  impulse[(h - 1) * w] = 180;
  impulse[h * w - 1] = 255;
  impulse[Math.floor(h / 2) * w + Math.floor(w / 2)] = 220;

  for (const r of [1, 2, 3]) {
    const expected = naiveDilate2D(impulse, w, h, r);
    const inPlace = impulse.slice();
    const actual = maskUtils.dilateMaskSeparable(inPlace, inPlace, w, h, r, scratch);
    assert.deepEqual(actual, expected, `Edge impulse / in-place mismatch for r=${r}`);
  }
});

test("boxBlurSeparable matches naive separable clamped-edge reference across edges and radii", () => {
  const cases = [
    { w: 1, h: 1, r: 1 },
    { w: 4, h: 4, r: 1 },
    { w: 19, h: 11, r: 0 },
    { w: 19, h: 11, r: 1 },
    { w: 19, h: 11, r: 2 },
    { w: 64, h: 36, r: 1 },
    { w: 256, h: 144, r: 1 },
  ];

  const scratch = {};
  for (const { w, h, r } of cases) {
    const src = makePatternMask(w, h, w * 97 + h * 13 + r);
    const expected = naiveBoxBlurSeparable(src, w, h, r);
    const out = new Uint8Array(w * h);
    const actual = maskUtils.boxBlurSeparable(src, out, w, h, r, scratch);
    assert.deepEqual(
      actual,
      expected,
      `Mismatch for boxBlurSeparable(${w}x${h}, r=${r})`
    );
  }
});

test("computeDilateRadius enforces full-hide minimum floor even when maskExpansion is 0", () => {
  const fullHideZero = maskUtils.computeDilateRadius(0, 256, true);
  assert.ok(fullHideZero.dilateR >= 2, `Expected full-hide dilateR >= 2, got ${fullHideZero.dilateR}`);
  assert.ok(fullHideZero.wideR > fullHideZero.dilateR, "wideR must exceed dilateR");
  assert.equal(fullHideZero.blurR, 1);

  const fullHideLow = maskUtils.computeDilateRadius(1, 256, true);
  assert.ok(fullHideLow.dilateR >= 2);

  const ghostZero = maskUtils.computeDilateRadius(0, 256, false);
  assert.equal(ghostZero.dilateR, 0, "Non-full-hide with maskExpansion=0 should allow dilateR=0");
  assert.ok(ghostZero.wideR >= 3);

  const fullHideLarge = maskUtils.computeDilateRadius(18, 256, true);
  assert.ok(fullHideLarge.dilateR >= fullHideZero.dilateR);

  const fullHide512 = maskUtils.computeDilateRadius(0, 512, true);
  assert.ok(fullHide512.dilateR >= fullHideZero.dilateR);
});

test("packMaskRgb returns Uint8Array(w*h*3) with [m_dilated, m_soft, m_wide] and reuses buffer on same dims", () => {
  const w = 32;
  const h = 18;
  const raw = new Uint8Array(w * h);
  for (let y = 5; y < 13; y++) {
    for (let x = 10; x < 20; x++) {
      raw[y * w + x] = 240;
    }
  }

  const scratch = {};
  const res1 = maskUtils.packMaskRgb(raw, w, h, { maskExpansion: 2, isFullHide: true }, scratch);
  assert.ok(res1.rgb instanceof Uint8Array);
  assert.equal(res1.rgb.length, w * h * 3);
  assert.equal(res1.width, w);
  assert.equal(res1.height, h);

  for (let i = 0; i < w * h; i++) {
    const mDilated = res1.rgb[i * 3];
    const mSoft = res1.rgb[i * 3 + 1];
    const mWide = res1.rgb[i * 3 + 2];
    assert.ok(
      mWide >= mDilated,
      `Expected m_wide (${mWide}) >= m_dilated (${mDilated}) at pixel ${i}`
    );
    assert.ok(mSoft >= 0 && mSoft <= 255);
  }

  const centerIdx = (9 * w + 15) * 3;
  assert.equal(res1.rgb[centerIdx], 240);
  assert.equal(res1.rgb[centerIdx + 2], 240);

  const cornerIdx = 0;
  assert.equal(res1.rgb[cornerIdx], 0);
  assert.equal(res1.rgb[cornerIdx + 1], 0);
  assert.equal(res1.rgb[cornerIdx + 2], 0);

  // Repeated call with identical dimensions must reuse the exact same rgb buffer
  const raw2 = makePatternMask(w, h, 999);
  const res2 = maskUtils.packMaskRgb(raw2, w, h, { maskExpansion: 6, isFullHide: true }, scratch);
  assert.strictEqual(res2.rgb, res1.rgb, "Expected packMaskRgb to reuse the same Uint8Array instance");
  assert.strictEqual(res2.rgb.buffer, res1.rgb.buffer, "Expected packMaskRgb to reuse the same ArrayBuffer");

  // Dimension change allocates appropriately sized buffer
  const w2 = 40;
  const h2 = 22;
  const res3 = maskUtils.packMaskRgb(
    makePatternMask(w2, h2, 7),
    w2,
    h2,
    { maskExpansion: 6, isFullHide: true },
    scratch
  );
  assert.ok(res3.rgb instanceof Uint8Array);
  assert.equal(res3.rgb.length, w2 * h2 * 3);
});

test("packMaskRgb honors dilateMinConf and wideMinConf confidence thresholds", () => {
  const w = 24;
  const h = 16;
  const raw = new Uint8Array(w * h);

  // Low-confidence fringe pixel (50 < dilateMinConf=64) should be suppressed from m_dilated
  raw[3 * w + 4] = 50;
  // Mid-confidence pixel (100 >= dilateMinConf=64, < wideMinConf=140) should dilate into m_dilated
  // but NOT expand via wideMinConf-filtered wideSeed (remains >= m_dilated only via clamp)
  raw[8 * w + 10] = 100;
  // High-confidence person core (220 >= wideMinConf=140) should dilate across wideRadius into m_wide
  raw[8 * w + 18] = 220;

  const scratch = {};
  const res = maskUtils.packMaskRgb(
    raw,
    w,
    h,
    {
      maskExpansion: 6,
      isFullHide: true,
      dilateMinConf: 64,
      wideMinConf: 140,
      wideRadius: 4,
    },
    scratch
  );

  // At low-confidence pixel (4, 3): suppressed in m_dilated and m_wide
  const lowIdx = (3 * w + 4) * 3;
  assert.equal(res.rgb[lowIdx], 0, "Expected conf < dilateMinConf to be suppressed in m_dilated");
  assert.equal(res.rgb[lowIdx + 2], 0, "Expected conf < wideMinConf to be suppressed in m_wide");

  // Neighbor of mid-confidence pixel (10, 8) -> (11, 8) should receive dilation from conf=100
  const midNeighborIdx = (8 * w + 11) * 3;
  assert.equal(res.rgb[midNeighborIdx], 100, "Expected conf >= dilateMinConf to dilate in m_dilated");
  // Farther pixel (10, 12) distance 4 from (10, 8): outside dilateR=2 and suppressed in wideSeed (<140)
  const midFarIdx = (12 * w + 10) * 3;
  assert.equal(res.rgb[midFarIdx], 0);
  assert.equal(res.rgb[midFarIdx + 2], 0, "Expected conf < wideMinConf not to expand wideRadius");

  // Pixel distance 4 from high-confidence core (18, 8) -> (18, 12) MUST be covered by m_wide
  const highWideIdx = (12 * w + 18) * 3;
  assert.equal(res.rgb[highWideIdx], 0, "Outside dilateR=2");
  assert.equal(res.rgb[highWideIdx + 2], 220, "Expected conf >= wideMinConf to dilate to wideRadius");
});

test("despeckleMask removes isolated 1px speckles while preserving connected person regions", () => {
  const w = 12;
  const h = 10;
  const src = new Uint8Array(w * h);

  // Isolated 1px speckle
  src[2 * w + 2] = 200;

  // Connected 2x2 block (person core)
  src[6 * w + 6] = 220;
  src[6 * w + 7] = 220;
  src[7 * w + 6] = 220;
  src[7 * w + 7] = 220;

  const out = new Uint8Array(w * h);
  maskUtils.despeckleMask(src, out, w, h, 42);

  assert.equal(out[2 * w + 2], 0, "Isolated speckle should be zeroed");
  assert.equal(out[6 * w + 6], 220, "Connected region should remain intact");
  assert.equal(out[7 * w + 7], 220, "Connected region should remain intact");
});

test("smoothMaskTemporal applies fast attack on large jumps and gentle release on drops", () => {
  const prev = new Uint8Array([200, 100, 10]);
  const cur = new Uint8Array([100, 140, 220]);
  const out = new Uint8Array(3);

  maskUtils.smoothMaskTemporal(cur, prev, out, 3, {
    attack: 0.7,
    release: 0.4,
    snapDelta: 90,
  });

  // Drop 200 -> 100: 200 + (-100)*0.4 = 160
  assert.equal(out[0], 160);
  // Moderate rise 100 -> 140: 100 + 40*0.7 = 128
  assert.equal(out[1], 128);
  // Large jump 10 -> 220 (>= snapDelta 90): snaps to 220
  assert.equal(out[2], 220);
});

test("smartVisibility shows teacher while board behind them is unseen and hides once seen", () => {
  const gw = 24;
  const gh = 16;
  const state = maskUtils.createSmartVisibilityState(gw, gh);
  const luma = new Uint8Array(gw * gh).fill(240);

  // Frame 1: Teacher stands on left (x in [2..8], y in [2..14])
  const maskLeft = new Uint8Array(gw * gh);
  for (let y = 2; y < 14; y++) {
    for (let x = 2; x < 8; x++) {
      maskLeft[y * gw + x] = 220;
    }
  }
  maskUtils.updateSmartVisibilityState(state, maskLeft, gw, gh, luma, gw, gh, 100);
  assert.equal(state.teacherVisible, true);
  assert.equal(state.reason, "board_occluded");

  // Frame 2: Teacher moves to right (x in [14..20], y in [2..14]), which was already seen in Frame 1
  const maskRight = new Uint8Array(gw * gh);
  for (let y = 2; y < 14; y++) {
    for (let x = 14; x < 20; x++) {
      maskRight[y * gw + x] = 220;
    }
  }
  maskUtils.updateSmartVisibilityState(state, maskRight, gw, gh, luma, gw, gh, 200);
  // Motion triggers brief explaining/moving window
  assert.equal(state.teacherVisible, true);
  assert.equal(state.reason, "writing_or_explaining");

  // Frame 3: Teacher stays still on right side past settleMs (200 + 700 = 900)
  maskUtils.updateSmartVisibilityState(state, maskRight, gw, gh, luma, gw, gh, 900);
  assert.equal(state.teacherVisible, false);
  assert.equal(state.reason, "board_visible");
});

test("smartVisibility re-appears on writing/explaining and disappears after moving/settling, and resets on slide cut", () => {
  const gw = 24;
  const gh = 16;
  const state = maskUtils.createSmartVisibilityState(gw, gh);
  const luma = new Uint8Array(gw * gh).fill(240);

  // Teacher on right side after right side was already seen
  const emptyMask = new Uint8Array(gw * gh);
  maskUtils.updateSmartVisibilityState(state, emptyMask, gw, gh, luma, gw, gh, 100);
  assert.equal(state.teacherVisible, false);

  const maskRight = new Uint8Array(gw * gh);
  for (let y = 2; y < 14; y++) {
    for (let x = 14; x < 20; x++) {
      maskRight[y * gw + x] = 220;
    }
  }
  // Teacher enters already-seen area and settles
  maskUtils.updateSmartVisibilityState(state, maskRight, gw, gh, luma, gw, gh, 200);
  maskUtils.updateSmartVisibilityState(state, maskRight, gw, gh, luma, gw, gh, 900);
  assert.equal(state.teacherVisible, false);

  // Teacher writes dark marker strokes on the left board (luma drops 240 -> 30)
  const lumaWritten = new Uint8Array(luma);
  for (let x = 4; x < 12; x++) {
    lumaWritten[6 * gw + x] = 30;
  }
  maskUtils.updateSmartVisibilityState(state, maskRight, gw, gh, lumaWritten, gw, gh, 1000);
  assert.equal(state.teacherVisible, true);
  assert.equal(state.reason, "writing_or_explaining");

  // Teacher stops writing and new content settles into reference luma + settleMs
  for (let t = 1200; t <= 2800; t += 200) {
    maskUtils.updateSmartVisibilityState(state, maskRight, gw, gh, lumaWritten, gw, gh, t);
  }
  assert.equal(state.teacherVisible, false);
  assert.equal(state.reason, "board_visible");

  // Slide change resets boardSeen -> teacher standing in front of new slide is shown
  maskUtils.resetSmartVisibilityState(state);
  maskUtils.updateSmartVisibilityState(state, maskRight, gw, gh, lumaWritten, gw, gh, 2900);
  assert.equal(state.teacherVisible, true);
  assert.equal(state.reason, "board_occluded");

  // Slide change with no teacher -> all content visible -> hidden
  maskUtils.resetSmartVisibilityState(state);
  maskUtils.updateSmartVisibilityState(state, emptyMask, gw, gh, lumaWritten, gw, gh, 3000);
  assert.equal(state.teacherVisible, false);
  assert.equal(state.reason, "board_visible");
});
