/**
 * Hugo (YouTube Board Revealer) — Student Lecture & View Utilities
 * Zero-dependency dual-environment module (browser globalThis.HugoLectureUtils + Node module.exports).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module !== null && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.HugoLectureUtils = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : self, function () {
  "use strict";

  const MAX_NOTE_LENGTH = 1000;
  const DEFAULT_MAX_VIDEOS = 50;
  const DEFAULT_MAX_ITEMS_PER_VIDEO = 100;
  const MIN_ZOOM = 1.0;
  const MAX_ZOOM = 3.0;
  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

  function extractVideoId(url) {
    if (typeof url !== "string") return null;
    const trimmed = url.trim();
    if (!trimmed) return null;

    let parsed;
    try {
      parsed = trimmed.startsWith("/")
        ? new URL(trimmed, "https://www.youtube.com")
        : new URL(trimmed);
    } catch {
      return null;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    const isYoutuBe = host === "youtu.be" || host.endsWith(".youtu.be");
    const isYouTube = host === "youtube.com" || host.endsWith(".youtube.com");
    if (!isYoutuBe && !isYouTube) {
      return null;
    }

    let id = null;
    if (isYoutuBe) {
      const seg = parsed.pathname.replace(/^\/+/, "").split("/")[0];
      id = seg || null;
    } else {
      const path = parsed.pathname;
      if (path === "/watch" || path.startsWith("/watch/")) {
        id = parsed.searchParams.get("v");
      } else if (path.startsWith("/live/")) {
        id = path.slice("/live/".length).split("/")[0] || null;
      } else if (path.startsWith("/shorts/")) {
        id = path.slice("/shorts/".length).split("/")[0] || null;
      } else {
        return null;
      }
    }

    if (typeof id !== "string") return null;
    const cleanId = id.trim();
    return VIDEO_ID_RE.test(cleanId) ? cleanId : null;
  }

  function formatTimestamp(seconds) {
    const n = typeof seconds === "number" ? seconds : Number(seconds);
    const total = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;

    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;

    const mm = String(minutes).padStart(2, "0");
    const ss = String(secs).padStart(2, "0");
    if (hours > 0) {
      const hh = String(hours).padStart(2, "0");
      return `${hh}:${mm}:${ss}`;
    }
    return `${mm}:${ss}`;
  }

  function sanitizeFilenamePart(str, fallback = "lecture") {
    const fb = typeof fallback === "string" && fallback.trim() ? fallback.trim() : "lecture";
    if (typeof str !== "string") return fb;
    const cleaned = str
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
      .replace(/\s+/g, "-")
      .replace(/[^A-Za-z0-9._-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^[._-]+|[._-]+$/g, "")
      .slice(0, 80)
      .replace(/^[._-]+|[._-]+$/g, "");
    return cleaned || fb;
  }

  function generateNoteId(createdAt) {
    const ts = Number.isFinite(createdAt) ? Math.floor(createdAt) : Date.now();
    const rand = Math.random().toString(36).slice(2, 8);
    return `${ts.toString(36)}-${rand}`;
  }

  function createNoteItem(opts = {}) {
    const {
      timestamp = 0,
      type = "note",
      text = "",
      createdAt = Date.now(),
      id,
    } = opts || {};

    const validType = type === "bookmark" ? "bookmark" : "note";
    const tsNum = typeof timestamp === "number" ? timestamp : Number(timestamp);
    const clampedTimestamp = Number.isFinite(tsNum) && tsNum > 0 ? tsNum : 0;
    const createdNum = typeof createdAt === "number" ? createdAt : Number(createdAt);
    const validCreatedAt = Number.isFinite(createdNum) ? createdNum : Date.now();
    const cleanText =
      typeof text === "string" ? text.trim().slice(0, MAX_NOTE_LENGTH) : "";
    const validId =
      typeof id === "string" && id.trim() ? id.trim() : generateNoteId(validCreatedAt);

    return {
      id: validId,
      timestamp: clampedTimestamp,
      type: validType,
      text: cleanText,
      createdAt: validCreatedAt,
    };
  }

  function sortItemsAsc(items) {
    return items.slice().sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return String(a.id).localeCompare(String(b.id));
    });
  }

  function sanitizeStoredItem(raw) {
    return createNoteItem({
      id: raw && raw.id,
      timestamp: raw && raw.timestamp,
      type: raw && raw.type,
      text: raw && raw.text,
      createdAt: raw && raw.createdAt,
    });
  }

  function upsertVideoNotes(store, params) {
    const {
      videoId,
      title,
      url,
      item,
      updatedAt,
      maxVideos = DEFAULT_MAX_VIDEOS,
      maxItemsPerVideo = DEFAULT_MAX_ITEMS_PER_VIDEO,
    } = params || {};

    const nextStore = {};
    if (store && typeof store === "object") {
      for (const key of Object.keys(store)) {
        const entry = store[key];
        if (!entry || typeof entry !== "object") continue;
        nextStore[key] = {
          title: typeof entry.title === "string" ? entry.title : "YouTube Lecture",
          url: typeof entry.url === "string" ? entry.url : "",
          updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
          items: Array.isArray(entry.items) ? entry.items.map(sanitizeStoredItem) : [],
        };
      }
    }

    if (typeof videoId !== "string" || !videoId.trim()) {
      return nextStore;
    }
    const cleanVideoId = videoId.trim();
    const validItem = createNoteItem(item);
    const prev = nextStore[cleanVideoId];

    let items = prev ? prev.items.slice() : [];
    const existingIdx = items.findIndex((it) => it.id === validItem.id);
    if (existingIdx >= 0) {
      items[existingIdx] = validItem;
    } else {
      items.push(validItem);
    }

    const capItems =
      Number.isFinite(maxItemsPerVideo) && maxItemsPerVideo > 0
        ? Math.floor(maxItemsPerVideo)
        : DEFAULT_MAX_ITEMS_PER_VIDEO;

    if (items.length > capItems) {
      // Keep the most recently created items up to capItems, then sort by timestamp
      items = items
        .slice()
        .sort((a, b) => {
          if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
          return b.timestamp - a.timestamp;
        })
        .slice(0, capItems);
    }

    items = sortItemsAsc(items);

    const resolvedTitle =
      typeof title === "string" && title.trim()
        ? title.trim().slice(0, 200)
        : prev && prev.title
          ? prev.title
          : "YouTube Lecture";

    const resolvedUrl =
      typeof url === "string" && url.trim()
        ? url.trim().slice(0, 500)
        : prev && prev.url
          ? prev.url
          : "";

    const resolvedUpdatedAt = Number.isFinite(Number(updatedAt))
      ? Number(updatedAt)
      : Date.now();

    nextStore[cleanVideoId] = {
      title: resolvedTitle,
      url: resolvedUrl,
      updatedAt: resolvedUpdatedAt,
      items,
    };

    const capVideos =
      Number.isFinite(maxVideos) && maxVideos > 0
        ? Math.floor(maxVideos)
        : DEFAULT_MAX_VIDEOS;

    const keys = Object.keys(nextStore);
    if (keys.length > capVideos) {
      keys.sort((a, b) => {
        const ua = nextStore[a].updatedAt || 0;
        const ub = nextStore[b].updatedAt || 0;
        if (ub !== ua) return ub - ua;
        if (a === cleanVideoId) return -1;
        if (b === cleanVideoId) return 1;
        return 0;
      });
      const keep = new Set(keys.slice(0, capVideos));
      for (const k of Object.keys(nextStore)) {
        if (!keep.has(k)) {
          delete nextStore[k];
        }
      }
    }

    return nextStore;
  }

  function deleteNoteItem(store, videoId, itemId) {
    const nextStore = {};
    if (store && typeof store === "object") {
      for (const key of Object.keys(store)) {
        const entry = store[key];
        if (!entry || typeof entry !== "object") continue;
        nextStore[key] = {
          title: typeof entry.title === "string" ? entry.title : "YouTube Lecture",
          url: typeof entry.url === "string" ? entry.url : "",
          updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
          items: Array.isArray(entry.items) ? entry.items.map(sanitizeStoredItem) : [],
        };
      }
    }

    if (typeof videoId !== "string" || !nextStore[videoId]) {
      return nextStore;
    }

    const filtered = nextStore[videoId].items.filter((it) => it.id !== itemId);
    if (filtered.length === 0) {
      delete nextStore[videoId];
    } else {
      nextStore[videoId].items = filtered;
      nextStore[videoId].updatedAt = Date.now();
    }

    return nextStore;
  }

  function exportNotesMarkdown(videoEntry) {
    if (!videoEntry || typeof videoEntry !== "object") {
      return "";
    }

    const title =
      typeof videoEntry.title === "string" && videoEntry.title.trim()
        ? videoEntry.title.trim()
        : "YouTube Lecture";
    const url =
      typeof videoEntry.url === "string" && videoEntry.url.trim()
        ? videoEntry.url.trim()
        : "";
    const exportedDate = new Date().toISOString().slice(0, 10);

    const lines = [`# ${title}`, ""];
    if (url) {
      lines.push(`- **URL:** ${url}`);
    }
    lines.push(`- **Exported:** ${exportedDate}`, "");

    const items = Array.isArray(videoEntry.items)
      ? sortItemsAsc(videoEntry.items.map(sanitizeStoredItem))
      : [];

    if (items.length > 0) {
      lines.push("## Notes & Bookmarks", "");
      for (const item of items) {
        const ts = formatTimestamp(item.timestamp);
        const label = item.type === "bookmark" ? "Bookmark" : "Note";
        const body = item.text || (item.type === "bookmark" ? "Bookmarked" : "");
        lines.push(body ? `- [${ts}] (**${label}**) ${body}` : `- [${ts}] (**${label}**)`);
      }
      lines.push("");
    }

    return lines.join("\n");
  }

  function clampZoom(zoom) {
    const z = typeof zoom === "number" ? zoom : Number(zoom);
    if (!Number.isFinite(z)) return MIN_ZOOM;
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
    return Math.round(clamped * 100) / 100;
  }

  function clampPan(panX, panY, zoom) {
    const z = clampZoom(zoom);
    const maxOffset = Math.max(0, 0.5 - 0.5 / z);
    const rawX = typeof panX === "number" ? panX : Number(panX);
    const rawY = typeof panY === "number" ? panY : Number(panY);
    const x = Number.isFinite(rawX) ? Math.max(-maxOffset, Math.min(maxOffset, rawX)) : 0;
    const y = Number.isFinite(rawY) ? Math.max(-maxOffset, Math.min(maxOffset, rawY)) : 0;
    return {
      panX: x === 0 ? 0 : x,
      panY: y === 0 ? 0 : y,
    };
  }

  return {
    extractVideoId,
    formatTimestamp,
    sanitizeFilenamePart,
    createNoteItem,
    upsertVideoNotes,
    deleteNoteItem,
    exportNotesMarkdown,
    clampZoom,
    clampPan,
  };
});
