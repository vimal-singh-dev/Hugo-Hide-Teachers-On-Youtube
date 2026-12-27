import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lectureUtils = require("../../shared/lecture-utils.js");

test("extractVideoId handles /watch, /live, /shorts, youtu.be, and rejects invalid URLs", () => {
  assert.equal(
    lectureUtils.extractVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    "dQw4w9WgXcQ"
  );
  assert.equal(
    lectureUtils.extractVideoId("https://www.youtube.com/watch?list=PL123&v=abc_DEF-12&t=42s"),
    "abc_DEF-12"
  );
  assert.equal(
    lectureUtils.extractVideoId("https://www.youtube.com/live/live12345?feature=share"),
    "live12345"
  );
  assert.equal(
    lectureUtils.extractVideoId("https://www.youtube.com/shorts/short98765"),
    "short98765"
  );
  assert.equal(
    lectureUtils.extractVideoId("https://youtu.be/ytShortId1?t=15"),
    "ytShortId1"
  );

  // Invalid or non-video URLs
  assert.equal(lectureUtils.extractVideoId(""), null);
  assert.equal(lectureUtils.extractVideoId(null), null);
  assert.equal(lectureUtils.extractVideoId("not-a-url"), null);
  assert.equal(lectureUtils.extractVideoId("https://www.youtube.com/"), null);
  assert.equal(lectureUtils.extractVideoId("https://www.youtube.com/results?search_query=math"), null);
  assert.equal(lectureUtils.extractVideoId("https://example.com/watch?v=abc123"), null);
});

test("formatTimestamp formats seconds cleanly including edge cases", () => {
  assert.equal(lectureUtils.formatTimestamp(0), "00:00");
  assert.equal(lectureUtils.formatTimestamp(59), "00:59");
  assert.equal(lectureUtils.formatTimestamp(65), "01:05");
  assert.equal(lectureUtils.formatTimestamp(3661), "01:01:01");
  assert.equal(lectureUtils.formatTimestamp(59.9), "00:59");

  // Negative, NaN, Infinity clamp safely to 00:00
  assert.equal(lectureUtils.formatTimestamp(-10), "00:00");
  assert.equal(lectureUtils.formatTimestamp(Number.NaN), "00:00");
  assert.equal(lectureUtils.formatTimestamp(Number.POSITIVE_INFINITY), "00:00");
});

test("createNoteItem enforces types, timestamp normalization, and 1000-char cap", () => {
  const longText = "x".repeat(1500);
  const note = lectureUtils.createNoteItem({
    timestamp: 125.8,
    type: "note",
    text: `  ${longText}  `,
  });

  assert.equal(typeof note.id, "string");
  assert.ok(note.id.length > 0);
  assert.equal(note.timestamp, 125.8);
  assert.equal(note.type, "note");
  assert.equal(note.text.length, 1000);
  assert.equal(typeof note.createdAt, "number");

  const bm = lectureUtils.createNoteItem({
    timestamp: -4,
    type: "bookmark",
    text: "",
  });
  assert.equal(bm.timestamp, 0);
  assert.equal(bm.type, "bookmark");
});

test("upsertVideoNotes sorts by timestamp, enforces 100-item cap and 50-video LRU cap", () => {
  let store = {};

  // Insert items out of timestamp order
  store = lectureUtils.upsertVideoNotes(store, {
    videoId: "vidA",
    title: "Linear Algebra",
    url: "https://www.youtube.com/watch?v=vidA",
    updatedAt: 1000,
    item: lectureUtils.createNoteItem({ timestamp: 120, type: "note", text: "Eigenvalues" }),
  });
  store = lectureUtils.upsertVideoNotes(store, {
    videoId: "vidA",
    title: "Linear Algebra",
    url: "https://www.youtube.com/watch?v=vidA",
    updatedAt: 2000,
    item: lectureUtils.createNoteItem({ timestamp: 30, type: "bookmark", text: "Intro" }),
  });

  assert.deepEqual(
    store.vidA.items.map((i) => i.timestamp),
    [30, 120]
  );

  // 100-item cap per video
  for (let i = 0; i < 120; i++) {
    store = lectureUtils.upsertVideoNotes(store, {
      videoId: "vidCap",
      title: "Cap Test",
      url: "https://www.youtube.com/watch?v=vidCap",
      updatedAt: 3000 + i,
      item: lectureUtils.createNoteItem({
        timestamp: i * 5,
        type: "note",
        text: `Note ${i}`,
        createdAt: 3000 + i,
      }),
    });
  }
  assert.equal(store.vidCap.items.length, 100);

  // 50-video LRU cap
  let lruStore = {};
  for (let i = 0; i < 55; i++) {
    lruStore = lectureUtils.upsertVideoNotes(lruStore, {
      videoId: `v${i}`,
      title: `Video ${i}`,
      url: `https://www.youtube.com/watch?v=v${i}`,
      updatedAt: 10000 + i,
      item: lectureUtils.createNoteItem({ timestamp: 10, type: "note", text: `n${i}` }),
    });
  }
  const keys = Object.keys(lruStore);
  assert.equal(keys.length, 50);
  for (let i = 0; i < 5; i++) {
    assert.equal(lruStore[`v${i}`], undefined, `Oldest video v${i} should be evicted`);
  }
  assert.ok(lruStore.v54, "Most recent video v54 must remain");
});

test("deleteNoteItem removes only the matching item", () => {
  const item1 = lectureUtils.createNoteItem({ id: "a1", timestamp: 10, type: "note", text: "First" });
  const item2 = lectureUtils.createNoteItem({ id: "a2", timestamp: 20, type: "bookmark", text: "Second" });
  let store = {};
  store = lectureUtils.upsertVideoNotes(store, {
    videoId: "vid1",
    title: "Calculus",
    url: "https://www.youtube.com/watch?v=vid1",
    updatedAt: 100,
    item: item1,
  });
  store = lectureUtils.upsertVideoNotes(store, {
    videoId: "vid1",
    title: "Calculus",
    url: "https://www.youtube.com/watch?v=vid1",
    updatedAt: 200,
    item: item2,
  });

  store = lectureUtils.deleteNoteItem(store, "vid1", item1.id);
  assert.equal(store.vid1.items.length, 1);
  assert.equal(store.vid1.items[0].id, item2.id);

  // Deleting the last item removes the video entry cleanly
  store = lectureUtils.deleteNoteItem(store, "vid1", item2.id);
  assert.equal(store.vid1, undefined);
});

test("exportNotesMarkdown produces readable Markdown with timestamps and URL", () => {
  const md = lectureUtils.exportNotesMarkdown({
    videoId: "vid1",
    title: "MIT 18.06 Lecture 1",
    url: "https://www.youtube.com/watch?v=vid1",
    items: [
      { id: "1", timestamp: 65, type: "bookmark", text: "Row picture" },
      { id: "2", timestamp: 3661, type: "note", text: "Column space definition" },
    ],
  });

  assert.equal(typeof md, "string");
  assert.ok(md.includes("MIT 18.06 Lecture 1"));
  assert.ok(md.includes("https://www.youtube.com/watch?v=vid1"));
  assert.ok(md.includes("01:05"));
  assert.ok(md.includes("01:01:01"));
  assert.ok(md.includes("Row picture"));
  assert.ok(md.includes("Column space definition"));
});

test("sanitizeFilenamePart strips unsafe characters and limits length", () => {
  const cleaned = lectureUtils.sanitizeFilenamePart('MIT 18.06: <Intro> / "Part 1"?*\\');
  assert.ok(!/[<>:"/\\|?*]/.test(cleaned));
  assert.ok(cleaned.length > 0 && cleaned.length <= 80);
  assert.equal(typeof lectureUtils.sanitizeFilenamePart(""), "string");
  assert.ok(lectureUtils.sanitizeFilenamePart("").length > 0);
});

test("clampZoom and clampPan enforce valid ranges", () => {
  assert.equal(lectureUtils.clampZoom(0.2), 1.0);
  assert.equal(lectureUtils.clampZoom(1.5), 1.5);
  assert.equal(lectureUtils.clampZoom(10.0), 3.0);
  assert.equal(lectureUtils.clampZoom(Number.NaN), 1.0);

  // At zoom 1.0, pan must clamp to (0, 0)
  assert.deepEqual(lectureUtils.clampPan(0.4, -0.4, 1.0), { panX: 0, panY: 0 });

  // At zoom 2.0, max half-span pan is 0.25 (0.5 - 0.5/zoom)
  const p = lectureUtils.clampPan(5.0, -5.0, 2.0);
  assert.ok(p.panX > 0 && p.panX <= 0.25 + 1e-9);
  assert.ok(p.panY < 0 && p.panY >= -0.25 - 1e-9);
});
