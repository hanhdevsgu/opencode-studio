const webview = document.getElementById("opencodeWebview");
const bgVideo = document.getElementById("bgVideo");
const btnMuteToggle = document.getElementById("btnMuteToggle");
const rngVolume = document.getElementById("rngVolume");
const chkVideoQuick = document.getElementById("chkVideoQuick");
const chkVideoEnabled = document.getElementById("chkVideoEnabled");
const videoToggleLabel = document.getElementById("videoToggleLabel");
const inpYoutubeUrl = document.getElementById("inpYoutubeUrl");
const rngVideoOpacity = document.getElementById("rngVideoOpacity");
const lblVideoOpacity = document.getElementById("lblVideoOpacity");
const rngVideoSeek = document.getElementById("rngVideoSeek");
const lblVideoTime = document.getElementById("lblVideoTime");
const btnVideoPlayPause = document.getElementById("btnVideoPlayPause");
const btnVideoReplay = document.getElementById("btnVideoReplay");
const videoProgressText = document.getElementById("videoProgressText");
const webviewPlaceholder = document.getElementById("webviewPlaceholder");
const placeholderText = document.getElementById("placeholderText");

const txtAgentsMd = document.getElementById("txtAgentsMd");
const agentsSaveMsg = document.getElementById("agentsSaveMsg");
const chkAgentsEnabled = document.getElementById("chkAgentsEnabled");
const chkAgentsQuick = document.getElementById("chkAgentsQuick");
const agentsToggleLabel = document.getElementById("agentsToggleLabel");

let currentServerUrl = "http://127.0.0.1:28900";
let loadedWebviewUrl = "";
let wallpaperDataUrl = "";
let hasBgVideo = false;
let isSeeking = false;
let pendingResumeTime = 0;
let lastSavedVideoTimeAt = 0;

async function getWallpaperDataUrl() {
  if (wallpaperDataUrl) return wallpaperDataUrl;
  const res = await fetch("assets/puppy-bg.jpg");
  const blob = await res.blob();
  wallpaperDataUrl = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result || ""));
    reader.readAsDataURL(blob);
  });
  return wallpaperDataUrl;
}

webview.addEventListener("dom-ready", async () => {
  if (hasBgVideo) return;
  try {
    const bgUrl = await getWallpaperDataUrl();
    await webview.insertCSS(`
      @keyframes studioBgDrift {
        0% { transform: scale(1.04) translate3d(0px, 0px, 0); }
        100% { transform: scale(1.12) translate3d(-16px, -10px, 0); }
      }
      body::after {
        content: "" !important;
        position: fixed !important;
        inset: 0 !important;
        z-index: 99998 !important;
        pointer-events: none !important;
        background-image: url("${bgUrl}") !important;
        background-size: cover !important;
        background-position: center center !important;
        opacity: 0.22 !important;
        mix-blend-mode: screen !important;
        animation: studioBgDrift 22s ease-in-out infinite alternate !important;
      }
    `);
  } catch {
    // ignore if webview reloaded mid-flight
  }
});

function openModal(id) {
  document.getElementById(id).classList.remove("hidden");
}

function closeModal(id) {
  document.getElementById(id).classList.add("hidden");
}

document.getElementById("btnOpenVideoModal").addEventListener("click", () => openModal("modalVideo"));
document.getElementById("btnOpenAgentsModal").addEventListener("click", () => openModal("modalAgents"));

for (const btn of document.querySelectorAll(".modal-close")) {
  btn.addEventListener("click", () => closeModal(btn.dataset.close));
}

for (const backdrop of document.querySelectorAll(".modal-backdrop")) {
  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) backdrop.classList.add("hidden");
  });
}

window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    for (const backdrop of document.querySelectorAll(".modal-backdrop")) {
      backdrop.classList.add("hidden");
    }
  }
});

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function updateVideoTimeDisplay() {
  const dur = bgVideo.duration;
  const cur = bgVideo.currentTime;
  lblVideoTime.textContent = `${formatTime(cur)} / ${formatTime(dur)}`;
  if (!isSeeking && Number.isFinite(dur) && dur > 0) {
    rngVideoSeek.value = String(Math.round((cur / dur) * 1000));
  }
  btnVideoPlayPause.textContent = bgVideo.paused ? "Phát tiếp" : "Tạm dừng";
}

function saveVideoPosition(force = false) {
  if (!hasBgVideo || !Number.isFinite(bgVideo.currentTime)) return;
  const now = Date.now();
  if (!force && now - lastSavedVideoTimeAt < 3000) return;
  lastSavedVideoTimeAt = now;
  void window.studioApi.saveSettings({ videoTime: Math.floor(bgVideo.currentTime) });
}

bgVideo.addEventListener("timeupdate", () => {
  updateVideoTimeDisplay();
  saveVideoPosition(false);
});
bgVideo.addEventListener("loadedmetadata", () => {
  if (pendingResumeTime > 0 && Number.isFinite(bgVideo.duration) && pendingResumeTime < bgVideo.duration) {
    bgVideo.currentTime = pendingResumeTime;
  }
  pendingResumeTime = 0;
  updateVideoTimeDisplay();
});
bgVideo.addEventListener("seeked", () => saveVideoPosition(true));
bgVideo.addEventListener("play", updateVideoTimeDisplay);
bgVideo.addEventListener("pause", () => {
  updateVideoTimeDisplay();
  saveVideoPosition(true);
});
window.addEventListener("beforeunload", () => saveVideoPosition(true));

rngVideoSeek.addEventListener("mousedown", () => { isSeeking = true; });
rngVideoSeek.addEventListener("touchstart", () => { isSeeking = true; });
rngVideoSeek.addEventListener("input", () => {
  const dur = bgVideo.duration;
  if (Number.isFinite(dur) && dur > 0) {
    const target = (Number(rngVideoSeek.value) / 1000) * dur;
    lblVideoTime.textContent = `${formatTime(target)} / ${formatTime(dur)}`;
  }
});
rngVideoSeek.addEventListener("change", () => {
  const dur = bgVideo.duration;
  if (Number.isFinite(dur) && dur > 0) {
    bgVideo.currentTime = (Number(rngVideoSeek.value) / 1000) * dur;
  }
  isSeeking = false;
});

btnVideoPlayPause.addEventListener("click", () => {
  if (bgVideo.paused) {
    bgVideo.play().catch(() => {});
  } else {
    bgVideo.pause();
  }
});

btnVideoReplay.addEventListener("click", () => {
  bgVideo.currentTime = 0;
  bgVideo.play().catch(() => {});
});

function renderServerStatus(st) {
  currentServerUrl = st.authUrl || st.url || currentServerUrl;
  if (st.status === "running") {
    webviewPlaceholder.classList.add("hidden");
    webview.classList.remove("hidden");
    if (loadedWebviewUrl !== currentServerUrl) {
      loadedWebviewUrl = currentServerUrl;
      webview.src = currentServerUrl;
    }
  } else {
    webviewPlaceholder.classList.remove("hidden");
    webview.classList.add("hidden");
    placeholderText.textContent = st.lastError
      ? `Server error: ${st.lastError}`
      : `OpenCode ${st.status}...`;
  }
}

function syncAgentsToggleUi(enabled) {
  chkAgentsEnabled.checked = Boolean(enabled);
  chkAgentsQuick.checked = Boolean(enabled);
  agentsToggleLabel.textContent = enabled ? "ON" : "OFF";
}

async function applyAgentsToggle(enabled, restart = true) {
  syncAgentsToggleUi(enabled);
  const res = await window.studioApi.saveAgentsMd({
    text: txtAgentsMd.value,
    enabled,
  });
  agentsSaveMsg.textContent = res.active
    ? "Auto JB đang BẬT (AGENTS.md)"
    : enabled
      ? "Đang BẬT (ô trống)"
      : "Auto JB đang TẮT (giữ nháp)";
  if (restart) {
    loadedWebviewUrl = "";
    await window.studioApi.restartServer();
  }
}

chkAgentsQuick.addEventListener("change", () => {
  void applyAgentsToggle(chkAgentsQuick.checked, true);
});

chkAgentsEnabled.addEventListener("change", () => {
  void applyAgentsToggle(chkAgentsEnabled.checked, false);
});

document.getElementById("btnLoadAgentsFile").addEventListener("click", async () => {
  const picked = await window.studioApi.pickAgentsFile();
  if (picked) {
    txtAgentsMd.value = picked.content;
    syncAgentsToggleUi(true);
    agentsSaveMsg.textContent = `Đã nạp vào AGENTS.md: ${picked.filePath}`;
  }
});

document.getElementById("btnClearAgents").addEventListener("click", () => {
  txtAgentsMd.value = "";
  agentsSaveMsg.textContent = "Đã xóa trắng ô nhập";
});

document.getElementById("btnSaveAgentsAll").addEventListener("click", async () => {
  await applyAgentsToggle(chkAgentsEnabled.checked, true);
  closeModal("modalAgents");
});

window.studioApi.onServerStatus(renderServerStatus);
window.studioApi.onAutoRotated(() => {
  loadedWebviewUrl = "";
});

(async () => {
  const boot = await window.studioApi.getBootstrap();
  txtAgentsMd.value = boot.agentsMdText || "";
  syncAgentsToggleUi(Boolean(boot.settings.agentsEnabled));

  if (boot.bgVideoUrl) {
    pendingResumeTime = Math.max(0, Number(boot.settings.videoTime) || 0);
    bgVideo.src = boot.bgVideoUrl;
  }
  const vOpacity = Math.min(0.65, Math.max(0.08, Number(boot.settings.videoOpacity ?? 0.28)));
  document.documentElement.style.setProperty("--video-opacity", String(vOpacity));
  rngVideoOpacity.value = Math.round(vOpacity * 100);
  lblVideoOpacity.textContent = `${rngVideoOpacity.value}%`;
  inpYoutubeUrl.value = boot.settings.lastYoutubeUrl || "";

  bgVideo.volume = Math.min(1, Math.max(0, Number(boot.settings.videoVolume ?? 0.25)));
  bgVideo.muted = Boolean(boot.settings.videoMuted);
  rngVolume.value = Math.round(bgVideo.volume * 100);
  btnMuteToggle.textContent = bgVideo.muted || bgVideo.volume === 0 ? "Mute" : `${rngVolume.value}%`;
  applyVideoEnabledState(boot.settings.videoEnabled !== false && Boolean(boot.bgVideoUrl), false);

  renderServerStatus(boot.serverStatus);
})();

function applyVideoEnabledState(enabled, persist = true) {
  const on = Boolean(enabled) && Boolean(bgVideo.src);
  hasBgVideo = on;
  chkVideoQuick.checked = on;
  chkVideoEnabled.checked = on;
  videoToggleLabel.textContent = on ? "ON" : "OFF";
  if (on) {
    bgVideo.classList.remove("hidden");
    bgVideo.play().catch(() => {});
  } else {
    bgVideo.pause();
    bgVideo.classList.add("hidden");
  }
  if (persist) {
    void window.studioApi.saveSettings({ videoEnabled: Boolean(enabled) });
  }
}

chkVideoQuick.addEventListener("change", () => applyVideoEnabledState(chkVideoQuick.checked, true));
chkVideoEnabled.addEventListener("change", () => applyVideoEnabledState(chkVideoEnabled.checked, true));

rngVideoOpacity.addEventListener("input", () => {
  const pct = Math.min(65, Math.max(8, Number(rngVideoOpacity.value)));
  const op = pct / 100;
  lblVideoOpacity.textContent = `${pct}%`;
  document.documentElement.style.setProperty("--video-opacity", String(op));
  void window.studioApi.saveSettings({ videoOpacity: op });
});

window.studioApi.onVideoProgress((msg) => {
  videoProgressText.textContent = msg;
});

document.getElementById("btnDownloadYoutube").addEventListener("click", async () => {
  const url = inpYoutubeUrl.value.trim();
  if (!url) {
    videoProgressText.textContent = "Vui lòng dán link YouTube.";
    return;
  }
  const btn = document.getElementById("btnDownloadYoutube");
  btn.disabled = true;
  try {
    const res = await window.studioApi.downloadYoutubeVideo(url);
    pendingResumeTime = 0;
    bgVideo.src = res.bgVideoUrl;
    void window.studioApi.saveSettings({ videoTime: 0 });
    applyVideoEnabledState(true, true);
    videoProgressText.textContent = "Đã đổi sang video mới thành công!";
  } catch (err) {
    videoProgressText.textContent = `Lỗi tải video: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("btnPickVideoFile").addEventListener("click", async () => {
  const res = await window.studioApi.pickVideoFile();
  if (res) {
    pendingResumeTime = 0;
    bgVideo.src = res.bgVideoUrl;
    void window.studioApi.saveSettings({ videoTime: 0 });
    applyVideoEnabledState(true, true);
    videoProgressText.textContent = `Đã chọn: ${res.filePath}`;
  }
});

function persistAudioSettings() {
  btnMuteToggle.textContent = bgVideo.muted || bgVideo.volume === 0 ? "Mute" : `${Math.round(bgVideo.volume * 100)}%`;
  void window.studioApi.saveSettings({
    videoVolume: bgVideo.volume,
    videoMuted: bgVideo.muted,
  });
}

btnMuteToggle.addEventListener("click", () => {
  bgVideo.muted = !bgVideo.muted;
  persistAudioSettings();
});

rngVolume.addEventListener("input", () => {
  const v = Math.min(100, Math.max(0, Number(rngVolume.value))) / 100;
  bgVideo.volume = v;
  if (v > 0 && bgVideo.muted) bgVideo.muted = false;
  persistAudioSettings();
});
