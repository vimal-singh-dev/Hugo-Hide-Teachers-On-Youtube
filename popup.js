const DEFAULT_SETTINGS = {
  enabled: false,
  teacherOpacity: 0,
  maskExpansion: 6,
  boardUpdateSpeed: 0.35,
  autoSceneReset: true,
};

const toggleEnabled = document.getElementById("toggleEnabled");
const teacherOpacity = document.getElementById("teacherOpacity");
const opacityValue = document.getElementById("opacityValue");
const maskExpansion = document.getElementById("maskExpansion");
const expansionValue = document.getElementById("expansionValue");
const boardUpdateSpeed = document.getElementById("boardUpdateSpeed");
const speedValue = document.getElementById("speedValue");
const autoSceneReset = document.getElementById("autoSceneReset");
const resetBoardBtn = document.getElementById("resetBoardBtn");
const statusBar = document.getElementById("statusBar");
const statusText = document.getElementById("statusText");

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
}

function savePartial(patch) {
  chrome.storage.local.set(patch);
}

function setStatusUI(state, text) {
  statusBar.className = "status-bar";
  if (state === "ACTIVE") statusBar.classList.add("active");
  else if (state === "LOADING") statusBar.classList.add("loading");
  else if (state === "ERROR" || state === "CORS_BLOCKED") statusBar.classList.add("error");
  statusText.textContent = text;
}

async function queryActiveTabStatus() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url || !tab.url.startsWith("https://www.youtube.com/")) {
      setStatusUI("IDLE", "Open a YouTube video to use BoardView");
      return;
    }
    chrome.tabs.sendMessage(tab.id, { type: "GET_STATUS" }, (res) => {
      if (chrome.runtime.lastError || !res) {
        setStatusUI("IDLE", "Reload the YouTube tab if just installed");
        return;
      }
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
    });
  } catch {
    setStatusUI("IDLE", "Ready");
  }
}

chrome.storage.local.get(DEFAULT_SETTINGS, (stored) => {
  renderSettings({ ...DEFAULT_SETTINGS, ...stored });
  queryActiveTabStatus();
});

toggleEnabled.addEventListener("change", () => {
  savePartial({ enabled: toggleEnabled.checked });
  setTimeout(queryActiveTabStatus, 180);
});

teacherOpacity.addEventListener("input", () => {
  const val = Number(teacherOpacity.value);
  opacityValue.textContent = `${val}%`;
  savePartial({ teacherOpacity: val });
});

document.querySelectorAll(".preset-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const val = Number(btn.dataset.opacity);
    teacherOpacity.value = val;
    opacityValue.textContent = `${val}%`;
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

resetBoardBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    chrome.tabs.sendMessage(tab.id, { type: "RESET_BOARD" });
  }
});
