(() => {
  "use strict";

  const DEFAULT_SETTINGS = {
    enabled: false,
    teacherOpacity: 0,
    maskExpansion: 6,
    boardUpdateSpeed: 0.35,
    autoSceneReset: true,
    smartVisibility: true,
    autoPaceEnabled: false,
    autoPaceFastRate: 1.75,
    aiProvider: "gemini",
    aiApiKey: "",
  };

  const utils = globalThis.HugoLectureUtils;

  const toggleEnabled = document.getElementById("toggleEnabled");
  const teacherOpacity = document.getElementById("teacherOpacity");
  const opacityValue = document.getElementById("opacityValue");
  const maskExpansion = document.getElementById("maskExpansion");
  const expansionValue = document.getElementById("expansionValue");
  const boardUpdateSpeed = document.getElementById("boardUpdateSpeed");
  const speedValue = document.getElementById("speedValue");
  const autoSceneReset = document.getElementById("autoSceneReset");
  const smartVisibility = document.getElementById("smartVisibility");
  const autoPaceEnabled = document.getElementById("autoPaceEnabled");
  const autoPaceFastRate = document.getElementById("autoPaceFastRate");
  const resetBoardBtn = document.getElementById("resetBoardBtn");
  const statusBar = document.getElementById("statusBar");
  const statusText = document.getElementById("statusText");

  const tabControlsBtn = document.getElementById("tabControlsBtn");
  const tabNotesBtn = document.getElementById("tabNotesBtn");
  const tabTimelineBtn = document.getElementById("tabTimelineBtn");
  const controlsTab = document.getElementById("controlsTab");
  const notesTab = document.getElementById("notesTab");
  const timelineTab = document.getElementById("timelineTab");

  const captureBoardBtn = document.getElementById("captureBoardBtn");
  const copyBoardBtn = document.getElementById("copyBoardBtn");
  const boxExplainBtn = document.getElementById("boxExplainBtn");
  const zoomOutBtn = document.getElementById("zoomOutBtn");
  const zoomInBtn = document.getElementById("zoomInBtn");
  const zoomResetBtn = document.getElementById("zoomResetBtn");
  const zoomValue = document.getElementById("zoomValue");
  const peekBtn = document.getElementById("peekBtn");
  const controlsFeedback = document.getElementById("controlsFeedback");

  const notesVideoTitle = document.getElementById("notesVideoTitle");
  const notesLiveTime = document.getElementById("notesLiveTime");
  const noteInput = document.getElementById("noteInput");
  const addNoteBtn = document.getElementById("addNoteBtn");
  const quickBookmarkBtn = document.getElementById("quickBookmarkBtn");
  const notesEmpty = document.getElementById("notesEmpty");
  const notesList = document.getElementById("notesList");
  const exportMdBtn = document.getElementById("exportMdBtn");
  const copyMdBtn = document.getElementById("copyMdBtn");
  const notesFeedback = document.getElementById("notesFeedback");

  const captureTimelineBtn = document.getElementById("captureTimelineBtn");
  const clearTimelineBtn = document.getElementById("clearTimelineBtn");
  const timelineEmpty = document.getElementById("timelineEmpty");
  const timelineGrid = document.getElementById("timelineGrid");
  const aiProviderSelect = document.getElementById("aiProviderSelect");
  const aiApiKeyInput = document.getElementById("aiApiKeyInput");
  const saveAiKeyBtn = document.getElementById("saveAiKeyBtn");
  const clearAiKeyBtn = document.getElementById("clearAiKeyBtn");
  const timelineFeedback = document.getElementById("timelineFeedback");
  const SAFE_IMAGE_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

  let currentZoom = 1.0;
  let currentIsPeeking = false;
  let currentVideoInfo = {
    ok: false,
    videoId: null,
    title: "YouTube Lecture",
    url: "",
    currentTime: 0,
  };
  let notesStore = {};
  let activeTabName = "controls";
  let liveTimer = null;

  function setFeedback(el, text, kind = "") {
    if (!el) return;
    el.textContent = text;
    el.className = kind ? `feedback-line ${kind}` : "feedback-line";
  }

  function renderSettings(s) {
    toggleEnabled.checked = Boolean(s.enabled);
    teacherOpacity.value = s.teacherOpacity;
    opacityValue.textContent = `${s.teacherOpacity}%`;
    maskExpansion.value = s.maskExpansion;
    expansionValue.textContent = `${s.maskExpansion} px`;
    const speedPct = Math.round(s.boardUpdateSpeed * 100);
    boardUpdateSpeed.value = speedPct;
    speedValue.textContent = `${speedPct}%`;
    autoSceneReset.checked = Boolean(s.autoSceneReset);
    if (smartVisibility) smartVisibility.checked = s.smartVisibility !== false;
    if (autoPaceEnabled) autoPaceEnabled.checked = Boolean(s.autoPaceEnabled);
    if (autoPaceFastRate) autoPaceFastRate.value = String(s.autoPaceFastRate || 1.75);
    if (aiProviderSelect) aiProviderSelect.value = s.aiProvider || "gemini";
    if (aiApiKeyInput) {
      aiApiKeyInput.value = "";
      aiApiKeyInput.placeholder = s.aiApiKey
        ? "Key saved (paste new key to replace)"
        : "Paste API key (stored locally)";
    }
  }

  function renderZoomAndPeek(zoom, peeking) {
    currentZoom = utils ? utils.clampZoom(zoom) : Math.max(1.0, Math.min(3.0, Number(zoom) || 1.0));
    currentIsPeeking = Boolean(peeking);
    const label = Number.isInteger(currentZoom) ? `${currentZoom}.0x` : `${currentZoom}x`;
    zoomValue.textContent = label;
    peekBtn.classList.toggle("active", currentIsPeeking);
    peekBtn.textContent = currentIsPeeking ? "Unpeek" : "Peek";
  }

  function savePartial(patch) {
    chrome.storage.local.set(patch, () => {
      void chrome.runtime.lastError;
    });
  }

  function setStatusUI(state, text) {
    statusBar.className = "status-bar";
    if (state === "ACTIVE") statusBar.classList.add("active");
    else if (state === "LOADING") statusBar.classList.add("loading");
    else if (state === "ERROR" || state === "CORS_BLOCKED") statusBar.classList.add("error");
    statusText.textContent = text;
  }

  async function getActiveYouTubeTab() {
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab && activeTab.url && activeTab.url.startsWith("https://www.youtube.com/")) {
        return activeTab;
      }
      const ytTabs = await chrome.tabs.query({ url: "https://www.youtube.com/*" });
      if (ytTabs && ytTabs.length > 0) {
        const videoTab = ytTabs.find((t) => utils && utils.extractVideoId(t.url));
        return videoTab || ytTabs[0];
      }
      return activeTab || null;
    } catch {
      return null;
    }
  }

  function sendTabMessage(tabId, message) {
    return new Promise((resolve) => {
      if (!tabId) {
        resolve({ ok: false, error: "No active YouTube tab." });
        return;
      }
      chrome.tabs.sendMessage(tabId, message, (res) => {
        const err = chrome.runtime.lastError;
        if (err) {
          resolve({ ok: false, error: err.message });
          return;
        }
        resolve(res || { ok: false, error: "No response from YouTube tab." });
      });
    });
  }

  async function queryActiveTabStatus() {
    const tab = await getActiveYouTubeTab();
    if (!tab || !tab.url || !tab.url.startsWith("https://www.youtube.com/")) {
      setStatusUI("IDLE", "Open a YouTube video to use Hugo");
      renderZoomAndPeek(1.0, false);
      return;
    }

    const res = await sendTabMessage(tab.id, { type: "GET_STATUS" });
    if (!res || res.error) {
      setStatusUI("IDLE", "Reload the YouTube tab if just installed");
      return;
    }

    renderZoomAndPeek(res.zoom ?? 1.0, Boolean(res.isPeeking));

    if (!res.hasVideo) {
      setStatusUI("IDLE", "Navigate to a YouTube video");
    } else if (res.status === "ACTIVE") {
      setStatusUI("ACTIVE", "Active — hiding teacher");
    } else if (res.status === "LOADING") {
      setStatusUI("LOADING", res.message || "Loading AI model...");
    } else if (res.status === "CORS_BLOCKED" || res.status === "ERROR") {
      setStatusUI("ERROR", res.message || "Error");
    } else {
      setStatusUI("IDLE", "Paused (toggle ON to hide teacher)");
    }
  }

  function dataUrlToBlob(dataUrl) {
    if (typeof dataUrl !== "string" || !SAFE_IMAGE_DATA_URL_RE.test(dataUrl)) {
      throw new Error("Invalid image payload.");
    }
    const parts = dataUrl.split(",");
    const mimeMatch = parts[0].match(/^data:(image\/(?:png|jpeg|webp));base64$/);
    const mime = mimeMatch ? mimeMatch[1] : "image/png";
    const bin = atob(parts[1]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function refreshVideoInfo() {
    const tab = await getActiveYouTubeTab();
    if (!tab || !tab.url || !tab.url.startsWith("https://www.youtube.com/")) {
      currentVideoInfo = {
        ok: false,
        videoId: null,
        title: "Open a YouTube video",
        url: "",
        currentTime: 0,
      };
      renderNotesPanel();
      return currentVideoInfo;
    }

    const res = await sendTabMessage(tab.id, { type: "GET_VIDEO_INFO" });
    if (res && !res.error && res.videoId) {
      currentVideoInfo = res;
    } else {
      const fallbackId = utils ? utils.extractVideoId(tab.url) : null;
      currentVideoInfo = {
        ok: Boolean(fallbackId),
        videoId: fallbackId,
        title: tab.title ? tab.title.replace(/\s*-\s*YouTube\s*$/i, "").trim() : "YouTube Lecture",
        url: tab.url,
        currentTime: 0,
      };
    }

    renderNotesPanel();
    return currentVideoInfo;
  }

  function renderNotesPanel() {
    const tsLabel = utils ? utils.formatTimestamp(currentVideoInfo.currentTime) : "00:00";
    notesVideoTitle.textContent = currentVideoInfo.title || "No YouTube video detected";
    notesLiveTime.textContent = tsLabel;

    const vid = currentVideoInfo.videoId;
    const entry = vid ? notesStore[vid] : null;
    const items = entry && Array.isArray(entry.items) ? entry.items : [];

    notesList.replaceChildren();
    notesEmpty.style.display = items.length === 0 ? "block" : "none";

    for (const item of items) {
      const row = document.createElement("div");
      row.className = "note-item";
      row.dataset.id = item.id;
      row.dataset.timestamp = String(item.timestamp);

      const seekBtn = document.createElement("button");
      seekBtn.type = "button";
      seekBtn.className = "note-seek-btn";
      seekBtn.dataset.action = "seek";
      seekBtn.title = `Jump to ${utils ? utils.formatTimestamp(item.timestamp) : "00:00"}`;

      const tsSpan = document.createElement("span");
      tsSpan.className = "note-ts";
      tsSpan.textContent = `[${utils ? utils.formatTimestamp(item.timestamp) : "00:00"}]`;

      const kindSpan = document.createElement("span");
      kindSpan.className = `note-kind ${item.type === "bookmark" ? "bookmark" : "note"}`;
      kindSpan.textContent = item.type === "bookmark" ? "Bookmark" : "Note";

      const textSpan = document.createElement("span");
      textSpan.className = "note-text";
      textSpan.textContent = item.text || (item.type === "bookmark" ? "Bookmarked" : "");

      seekBtn.appendChild(tsSpan);
      seekBtn.appendChild(kindSpan);
      seekBtn.appendChild(textSpan);

      seekBtn.addEventListener("click", async () => {
        const tab = await getActiveYouTubeTab();
        if (!tab?.id) return;
        const seekRes = await sendTabMessage(tab.id, { type: "SEEK_TO", time: item.timestamp });
        if (seekRes?.ok) {
          currentVideoInfo.currentTime = seekRes.currentTime;
          notesLiveTime.textContent = utils.formatTimestamp(seekRes.currentTime);
        } else if (seekRes?.error) {
          setFeedback(notesFeedback, seekRes.error, "err");
        }
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "note-delete-btn";
      delBtn.dataset.action = "delete-note";
      delBtn.setAttribute("aria-label", "Delete item");
      delBtn.textContent = "×";
      delBtn.addEventListener("click", () => {
        if (!vid || !utils) return;
        const updated = utils.deleteNoteItem(notesStore, vid, item.id);
        notesStore = updated;
        chrome.storage.local.set({ lectureNotesByVideo: updated }, () => {
          if (chrome.runtime.lastError) {
            setFeedback(notesFeedback, chrome.runtime.lastError.message, "err");
            return;
          }
          renderNotesPanel();
        });
      });

      row.appendChild(seekBtn);
      row.appendChild(delBtn);
      notesList.appendChild(row);
    }
  }

  function renderTimelineGrid(entries) {
    if (!timelineGrid || !timelineEmpty) return;
    timelineGrid.replaceChildren();
    if (!Array.isArray(entries) || entries.length === 0) {
      timelineEmpty.hidden = false;
      return;
    }
    timelineEmpty.hidden = true;
    for (const item of entries) {
      if (typeof item.dataUrl !== "string" || !SAFE_IMAGE_DATA_URL_RE.test(item.dataUrl)) {
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "timeline-card";
      btn.title = `Jump to ${item.label}`;

      const img = document.createElement("img");
      img.src = item.dataUrl;
      img.alt = `Board at ${item.label}`;

      const badge = document.createElement("span");
      badge.className = "timeline-badge";
      badge.textContent = item.label;

      btn.append(img, badge);
      btn.addEventListener("click", async () => {
        const tab = await getActiveYouTubeTab();
        await sendTabMessage(tab?.id, { type: "SEEK_TO", time: item.time });
        setFeedback(timelineFeedback, `Jumped to ${item.label}`, "ok");
      });
      timelineGrid.appendChild(btn);
    }
  }

  async function refreshTimelinePanel() {
    const tab = await getActiveYouTubeTab();
    const res = await sendTabMessage(tab?.id, { type: "GET_BOARD_TIMELINE" });
    renderTimelineGrid(res?.entries || []);
  }

  function switchTab(tabName) {
    activeTabName =
      tabName === "notes" ? "notes" : tabName === "timeline" ? "timeline" : "controls";
    const isControls = activeTabName === "controls";
    const isNotes = activeTabName === "notes";
    const isTimeline = activeTabName === "timeline";

    tabControlsBtn.classList.toggle("active", isControls);
    tabControlsBtn.setAttribute("aria-selected", String(isControls));
    tabNotesBtn.classList.toggle("active", isNotes);
    tabNotesBtn.setAttribute("aria-selected", String(isNotes));
    if (tabTimelineBtn) {
      tabTimelineBtn.classList.toggle("active", isTimeline);
      tabTimelineBtn.setAttribute("aria-selected", String(isTimeline));
    }

    controlsTab.hidden = !isControls;
    notesTab.hidden = !isNotes;
    if (timelineTab) timelineTab.hidden = !isTimeline;

    clearInterval(liveTimer);
    liveTimer = null;
    if (isNotes) {
      refreshVideoInfo();
      liveTimer = setInterval(refreshVideoInfo, 1000);
    } else if (isTimeline) {
      refreshTimelinePanel();
    }
  }

  // --- Initialization ---

  chrome.storage.local.get(
    { ...DEFAULT_SETTINGS, lectureNotesByVideo: {} },
    (stored) => {
      if (chrome.runtime.lastError) return;
      notesStore = stored.lectureNotesByVideo || {};
      renderSettings({ ...DEFAULT_SETTINGS, ...stored });
      queryActiveTabStatus();
      refreshVideoInfo();
    }
  );

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.lectureNotesByVideo) {
      notesStore = changes.lectureNotesByVideo.newValue || {};
      renderNotesPanel();
    }
    if (changes.enabled) {
      toggleEnabled.checked = Boolean(changes.enabled.newValue);
    }
    if (changes.teacherOpacity) {
      const val = Number(changes.teacherOpacity.newValue) || 0;
      teacherOpacity.value = val;
      opacityValue.textContent = `${val}%`;
      renderZoomAndPeek(currentZoom, false);
    }
  });

  // --- Tab events ---

  tabControlsBtn.addEventListener("click", () => switchTab("controls"));
  tabNotesBtn.addEventListener("click", () => switchTab("notes"));
  if (tabTimelineBtn) {
    tabTimelineBtn.addEventListener("click", () => switchTab("timeline"));
  }

  // --- Controls tab listeners ---

  toggleEnabled.addEventListener("change", () => {
    savePartial({ enabled: toggleEnabled.checked });
    if (!toggleEnabled.checked) {
      renderZoomAndPeek(1.0, false);
    }
    setTimeout(queryActiveTabStatus, 180);
  });

  teacherOpacity.addEventListener("input", () => {
    const val = Number(teacherOpacity.value);
    opacityValue.textContent = `${val}%`;
    renderZoomAndPeek(currentZoom, false);
    savePartial({ teacherOpacity: val });
  });

  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = Number(btn.dataset.opacity);
      teacherOpacity.value = val;
      opacityValue.textContent = `${val}%`;
      renderZoomAndPeek(currentZoom, false);
      savePartial({ teacherOpacity: val });
    });
  });

  maskExpansion.addEventListener("input", () => {
    const val = Number(maskExpansion.value);
    expansionValue.textContent = `${val} px`;
    savePartial({ maskExpansion: val });
  });

  boardUpdateSpeed.addEventListener("input", () => {
    const pct = Number(boardUpdateSpeed.value);
    speedValue.textContent = `${pct}%`;
    savePartial({ boardUpdateSpeed: pct / 100 });
  });

  autoSceneReset.addEventListener("change", () => {
    savePartial({ autoSceneReset: autoSceneReset.checked });
  });

  if (smartVisibility) {
    smartVisibility.addEventListener("change", () => {
      savePartial({ smartVisibility: smartVisibility.checked });
    });
  }

  captureBoardBtn.addEventListener("click", async () => {
    setFeedback(controlsFeedback, "Capturing clean board...");
    const tab = await getActiveYouTubeTab();
    const res = await sendTabMessage(tab?.id, { type: "CAPTURE_BOARD" });
    if (!res?.ok) {
      setFeedback(controlsFeedback, res?.error || "Snapshot failed.", "err");
      return;
    }
    const blob = dataUrlToBlob(res.dataUrl);
    triggerBlobDownload(blob, res.filename);
    setFeedback(controlsFeedback, `Saved ${res.filename}`, "ok");
  });

  copyBoardBtn.addEventListener("click", async () => {
    setFeedback(controlsFeedback, "Copying clean board...");
    const tab = await getActiveYouTubeTab();
    const res = await sendTabMessage(tab?.id, { type: "CAPTURE_BOARD" });
    if (!res?.ok) {
      setFeedback(controlsFeedback, res?.error || "Copy failed.", "err");
      return;
    }
    try {
      const blob = dataUrlToBlob(res.dataUrl);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setFeedback(controlsFeedback, "Clean board image copied", "ok");
    } catch (err) {
      setFeedback(controlsFeedback, err?.message || "Clipboard copy unavailable", "err");
    }
  });

  if (autoPaceEnabled) {
    autoPaceEnabled.addEventListener("change", () => {
      savePartial({ autoPaceEnabled: autoPaceEnabled.checked });
    });
  }

  if (autoPaceFastRate) {
    autoPaceFastRate.addEventListener("change", () => {
      savePartial({ autoPaceFastRate: Number(autoPaceFastRate.value) || 1.75 });
    });
  }

  if (boxExplainBtn) {
    boxExplainBtn.addEventListener("click", async () => {
      const tab = await getActiveYouTubeTab();
      const res = await sendTabMessage(tab?.id, { type: "START_BOX_EXPLAIN" });
      if (!res?.ok) {
        setFeedback(controlsFeedback, res?.error || "Enable Hugo first.", "err");
        return;
      }
      window.close();
    });
  }

  if (captureTimelineBtn) {
    captureTimelineBtn.addEventListener("click", async () => {
      const tab = await getActiveYouTubeTab();
      const res = await sendTabMessage(tab?.id, { type: "CAPTURE_TIMELINE_SNAPSHOT" });
      if (!res?.ok) {
        setFeedback(timelineFeedback, res?.error || "Capture failed.", "err");
        return;
      }
      if (res.entries) renderTimelineGrid(res.entries);
      else refreshTimelinePanel();
      setFeedback(timelineFeedback, "Board state captured", "ok");
    });
  }

  if (clearTimelineBtn) {
    clearTimelineBtn.addEventListener("click", async () => {
      const tab = await getActiveYouTubeTab();
      await sendTabMessage(tab?.id, { type: "CLEAR_BOARD_TIMELINE" });
      renderTimelineGrid([]);
      setFeedback(timelineFeedback, "Timeline cleared", "ok");
    });
  }

  if (saveAiKeyBtn) {
    saveAiKeyBtn.addEventListener("click", () => {
      const entered = (aiApiKeyInput?.value || "").trim();
      if (entered && /[\r\n\x00-\x1f]/.test(entered)) {
        setFeedback(timelineFeedback, "Invalid characters in API key.", "err");
        return;
      }
      const patch = { aiProvider: aiProviderSelect?.value || "gemini" };
      if (entered) {
        patch.aiApiKey = entered;
      }
      savePartial(patch);
      if (entered && aiApiKeyInput) {
        aiApiKeyInput.value = "";
        aiApiKeyInput.placeholder = "Key saved (paste new key to replace)";
      }
      setFeedback(timelineFeedback, entered ? "AI Tutor key saved locally" : "AI provider updated", "ok");
    });
  }

  if (clearAiKeyBtn) {
    clearAiKeyBtn.addEventListener("click", () => {
      savePartial({ aiApiKey: "" });
      if (aiApiKeyInput) {
        aiApiKeyInput.value = "";
        aiApiKeyInput.placeholder = "Paste API key (stored locally)";
      }
      setFeedback(timelineFeedback, "Stored AI Tutor key cleared", "ok");
    });
  }

  async function applyZoomDelta(nextZoom, reset = false) {
    const tab = await getActiveYouTubeTab();
    const targetZoom = reset ? 1.0 : utils.clampZoom(nextZoom);
    const res = await sendTabMessage(tab?.id, {
      type: "SET_ZOOM",
      zoom: targetZoom,
      reset,
    });
    if (!res?.ok) {
      setFeedback(controlsFeedback, res?.error || "Enable Hugo to zoom.", "err");
      return;
    }
    renderZoomAndPeek(res.zoom, currentIsPeeking);
    setFeedback(controlsFeedback, `Zoom ${zoomValue.textContent}`, "ok");
  }

  zoomOutBtn.addEventListener("click", () => applyZoomDelta(currentZoom - 0.25));
  zoomInBtn.addEventListener("click", () => applyZoomDelta(currentZoom + 0.25));
  zoomResetBtn.addEventListener("click", () => applyZoomDelta(1.0, true));

  peekBtn.addEventListener("click", async () => {
    const tab = await getActiveYouTubeTab();
    const res = await sendTabMessage(tab?.id, { type: "TOGGLE_PEEK" });
    if (!res?.ok) {
      setFeedback(controlsFeedback, res?.error || "Enable Hugo to peek.", "err");
      return;
    }
    renderZoomAndPeek(currentZoom, res.isPeeking);
    setFeedback(controlsFeedback, res.isPeeking ? "Peeking teacher" : "Hiding teacher", "ok");
  });

  resetBoardBtn.addEventListener("click", async () => {
    const tab = await getActiveYouTubeTab();
    const res = await sendTabMessage(tab?.id, { type: "RESET_BOARD" });
    if (res?.ok) {
      setFeedback(controlsFeedback, "Board memory reset", "ok");
    } else if (res?.error) {
      setFeedback(controlsFeedback, res.error, "err");
    }
  });

  // --- Notes tab listeners ---

  async function saveStudyItem(type) {
    if (!utils) return;
    await refreshVideoInfo();
    if (!currentVideoInfo.videoId) {
      setFeedback(notesFeedback, "Open a YouTube video first.", "err");
      return;
    }
    const rawText = noteInput.value.trim();
    if (type === "note" && !rawText) {
      setFeedback(notesFeedback, "Enter note text before adding.", "err");
      return;
    }

    const item = utils.createNoteItem({
      timestamp: currentVideoInfo.currentTime,
      type,
      text: type === "bookmark" ? rawText : rawText,
    });
    const updated = utils.upsertVideoNotes(notesStore, {
      videoId: currentVideoInfo.videoId,
      title: currentVideoInfo.title,
      url: currentVideoInfo.url,
      item,
    });
    notesStore = updated;

    chrome.storage.local.set({ lectureNotesByVideo: updated }, () => {
      if (chrome.runtime.lastError) {
        setFeedback(notesFeedback, chrome.runtime.lastError.message, "err");
        return;
      }
      if (type === "note" || rawText) {
        noteInput.value = "";
      }
      renderNotesPanel();
      const ts = utils.formatTimestamp(item.timestamp);
      setFeedback(
        notesFeedback,
        type === "bookmark" ? `Bookmarked at ${ts}` : `Added note at ${ts}`,
        "ok"
      );
    });
  }

  addNoteBtn.addEventListener("click", () => saveStudyItem("note"));
  quickBookmarkBtn.addEventListener("click", () => saveStudyItem("bookmark"));

  exportMdBtn.addEventListener("click", () => {
    if (!utils) return;
    const vid = currentVideoInfo.videoId;
    const entry = vid ? notesStore[vid] : null;
    if (!entry || !Array.isArray(entry.items) || entry.items.length === 0) {
      setFeedback(notesFeedback, "No notes to export for this video.", "err");
      return;
    }
    const md = utils.exportNotesMarkdown(entry);
    const safeName = utils.sanitizeFilenamePart(entry.title || vid, "lecture");
    const filename = `hugo-notes-${safeName}.md`;
    triggerBlobDownload(new Blob([md], { type: "text/markdown;charset=utf-8" }), filename);
    setFeedback(notesFeedback, `Exported ${filename}`, "ok");
  });

  copyMdBtn.addEventListener("click", async () => {
    if (!utils) return;
    const vid = currentVideoInfo.videoId;
    const entry = vid ? notesStore[vid] : null;
    if (!entry || !Array.isArray(entry.items) || entry.items.length === 0) {
      setFeedback(notesFeedback, "No notes to copy for this video.", "err");
      return;
    }
    const md = utils.exportNotesMarkdown(entry);
    try {
      await navigator.clipboard.writeText(md);
      setFeedback(notesFeedback, "Markdown copied to clipboard", "ok");
    } catch (err) {
      setFeedback(notesFeedback, err?.message || "Clipboard copy unavailable", "err");
    }
  });
})();
