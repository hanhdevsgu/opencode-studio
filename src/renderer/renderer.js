const hudPill = document.getElementById("hudPill");
const serverDot = document.getElementById("serverDot");
const cliPathLabel = document.getElementById("cliPathLabel");
const pillIpText = document.getElementById("pillIpText");
const publicIpText = document.getElementById("publicIpText");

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
const videoProgressText = document.getElementById("videoProgressText");
const webviewPlaceholder = document.getElementById("webviewPlaceholder");
const placeholderText = document.getElementById("placeholderText");

const chkAutoRotateOnLimit = document.getElementById("chkAutoRotateOnLimit");
const selAutoRotateStrategy = document.getElementById("selAutoRotateStrategy");
const chkProxyEnabled = document.getElementById("chkProxyEnabled");
const selRotationMode = document.getElementById("selRotationMode");
const inpAutoRotate = document.getElementById("inpAutoRotate");
const txtProxies = document.getElementById("txtProxies");
const rotatorSaveMsg = document.getElementById("rotatorSaveMsg");
const warpStatusText = document.getElementById("warpStatusText");
const probeResults = document.getElementById("probeResults");

const profileDirLabel = document.getElementById("profileDirLabel");
const inpPort = document.getElementById("inpPort");
const inpCliPath = document.getElementById("inpCliPath");
const txtOpenCodeConfig = document.getElementById("txtOpenCodeConfig");
const advancedSaveMsg = document.getElementById("advancedSaveMsg");
const txtAgentsMd = document.getElementById("txtAgentsMd");
const agentsSaveMsg = document.getElementById("agentsSaveMsg");
const chkAgentsEnabled = document.getElementById("chkAgentsEnabled");
const chkAgentsQuick = document.getElementById("chkAgentsQuick");
const agentsToggleLabel = document.getElementById("agentsToggleLabel");

const logOutput = document.getElementById("logOutput");
const inpLogFilter = document.getElementById("inpLogFilter");
const chkLogAutoScroll = document.getElementById("chkLogAutoScroll");

let currentServerUrl = "http://127.0.0.1:28900";
let loadedWebviewUrl = "";
let wallpaperDataUrl = "";
let hasBgVideo = false;
const allLogs = [];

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
  if (id === "modalLogs") renderLogs();
}

function closeModal(id) {
  document.getElementById(id).classList.add("hidden");
}

document.getElementById("btnOpenLogs").addEventListener("click", () => openModal("modalLogs"));
document.getElementById("btnOpenVideoModal").addEventListener("click", () => openModal("modalVideo"));
document.getElementById("btnOpenIpModal").addEventListener("click", () => openModal("modalIp"));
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

function renderServerStatus(st) {
  currentServerUrl = st.authUrl || st.url || currentServerUrl;
  cliPathLabel.textContent = st.cliPath ? `Binary: ${st.cliPath} (${st.url})` : "Resolving opencode-cli...";

  serverDot.className = "dot";
  if (st.status === "running") {
    serverDot.classList.add("running");
    webviewPlaceholder.classList.add("hidden");
    webview.classList.remove("hidden");
    if (loadedWebviewUrl !== currentServerUrl) {
      loadedWebviewUrl = currentServerUrl;
      webview.src = currentServerUrl;
    }
  } else {
    if (st.status === "starting") serverDot.classList.add("starting");
    if (st.status === "error") serverDot.classList.add("error");
    webviewPlaceholder.classList.remove("hidden");
    webview.classList.add("hidden");
    placeholderText.textContent = st.lastError
      ? `Server error: ${st.lastError}`
      : `OpenCode ${st.status}...`;
  }
}

function renderIpBadge(res) {
  const modeLabel = chkProxyEnabled.checked ? "Proxy" : "WARP";
  pillIpText.textContent = modeLabel;
  if (res && res.ok && res.ip) {
    publicIpText.textContent = `Public IP: ${res.ip}`;
  } else if (res && res.error) {
    publicIpText.textContent = `IP check failed: ${res.error}`;
  }
}

function syncAgentsToggleUi(enabled) {
  chkAgentsEnabled.checked = Boolean(enabled);
  chkAgentsQuick.checked = Boolean(enabled);
  agentsToggleLabel.textContent = enabled ? "ON" : "OFF";
}

function classifyLogLine(line) {
  if (/error|fail|403|429|FreeTierError/i.test(line)) return "is-error";
  if (/\[auto-rotate\]|\[warp\]|\[rotator\]/i.test(line)) return "is-rotate";
  if (/\[studio\]|\[ui\]/i.test(line)) return "is-studio";
  return "";
}

function renderLogs() {
  const filter = inpLogFilter.value.trim().toLowerCase();
  const visible = filter
    ? allLogs.filter((line) => line.toLowerCase().includes(filter))
    : allLogs;

  logOutput.innerHTML = "";
  const frag = document.createDocumentFragment();
  for (const line of visible) {
    const div = document.createElement("div");
    div.className = `log-line ${classifyLogLine(line)}`.trim();
    div.textContent = line;
    frag.appendChild(div);
  }
  logOutput.appendChild(frag);
  if (chkLogAutoScroll.checked) {
    logOutput.scrollTop = logOutput.scrollHeight;
  }
}

function appendLog(line) {
  allLogs.push(line);
  if (allLogs.length > 500) {
    allLogs.splice(0, allLogs.length - 500);
  }
  if (!document.getElementById("modalLogs").classList.contains("hidden")) {
    renderLogs();
  }
}

async function saveRotatorSettings() {
  const res = await window.studioApi.saveSettings({
    autoRotateOnLimit: chkAutoRotateOnLimit.checked,
    autoRotateStrategy: selAutoRotateStrategy.value,
    proxyEnabled: chkProxyEnabled.checked,
    rotationMode: selRotationMode.value,
    autoRotateSeconds: Number(inpAutoRotate.value) || 0,
    proxiesRaw: txtProxies.value,
    port: Number(inpPort.value) || 28900,
    cliPathOverride: inpCliPath.value.trim(),
  });
  rotatorSaveMsg.textContent = res.invalidProxies.length
    ? `Đã lưu (bỏ qua ${res.invalidProxies.length} proxy lỗi)`
    : "Đã lưu";
  return res;
}

async function applyAgentsToggle(enabled, restart = true) {
  syncAgentsToggleUi(enabled);
  const res = await window.studioApi.saveAgentsMd({
    text: txtAgentsMd.value,
    enabled,
  });
  agentsSaveMsg.textContent = res.active
    ? "AGENTS.md đang BẬT"
    : enabled
      ? "Đang BẬT (ô trống)"
      : "AGENTS.md đang TẮT (giữ nháp)";
  if (restart) {
    loadedWebviewUrl = "";
    await window.studioApi.restartServer();
  }
}

async function triggerManualRotate() {
  hudPill.classList.add("rotating");
  pillIpText.textContent = "...";
  try {
    loadedWebviewUrl = "";
    await window.studioApi.rotateProxy();
  } finally {
    hudPill.classList.remove("rotating");
    pillIpText.textContent = chkProxyEnabled.checked ? "Proxy" : "WARP";
  }
}

document.getElementById("btnQuickRotate").addEventListener("click", triggerManualRotate);

document.getElementById("btnRotateNowModal").addEventListener("click", async () => {
  await saveRotatorSettings();
  await triggerManualRotate();
});

document.getElementById("btnSaveRotator").addEventListener("click", async () => {
  await saveRotatorSettings();
  loadedWebviewUrl = "";
  await window.studioApi.restartServer();
});

document.getElementById("btnCheckIp").addEventListener("click", async () => {
  pillIpText.textContent = "IP: Checking...";
  const res = await window.studioApi.checkPublicIp();
  renderIpBadge(res);
});

document.getElementById("btnProbeProxies").addEventListener("click", async () => {
  await saveRotatorSettings();
  probeResults.innerHTML = `<div class="muted">Đang kiểm tra độ trễ TCP...</div>`;
  const list = await window.studioApi.probeProxies();
  if (!list.length) {
    probeResults.innerHTML = `<div class="muted">Chưa có proxy hợp lệ nào.</div>`;
    return;
  }
  probeResults.innerHTML = list
    .map(
      (item) => `
      <div class="probe-item">
        <span>${item.proxy}</span>
        <span class="${item.ok ? "ok-text" : "err-text"}">${
          item.ok ? `${item.latencyMs} ms` : item.error
        }</span>
      </div>`
    )
    .join("");
});

document.getElementById("btnWarpStatus").addEventListener("click", async () => {
  warpStatusText.textContent = "Đang kiểm tra...";
  const res = await window.studioApi.getWarpStatus();
  warpStatusText.textContent = res.output;
});

document.getElementById("btnWarpRotate").addEventListener("click", async () => {
  hudPill.classList.add("rotating");
  warpStatusText.textContent = "Đang xoay WARP...";
  try {
    const res = await window.studioApi.rotateWarp();
    warpStatusText.textContent = res.output;
  } finally {
    hudPill.classList.remove("rotating");
  }
});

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
    agentsSaveMsg.textContent = `Đã nạp: ${picked.filePath}`;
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

document.getElementById("btnPickCli").addEventListener("click", async () => {
  const picked = await window.studioApi.pickCliPath();
  if (picked) inpCliPath.value = picked;
});

document.getElementById("btnSaveAdvanced").addEventListener("click", async () => {
  try {
    await window.studioApi.saveOpenCodeConfig(txtOpenCodeConfig.value);
    await saveRotatorSettings();
    loadedWebviewUrl = "";
    await window.studioApi.restartServer();
    advancedSaveMsg.textContent = "Đã lưu & restart";
  } catch (err) {
    advancedSaveMsg.textContent = `Lỗi JSON: ${err.message}`;
  }
});

inpLogFilter.addEventListener("input", renderLogs);

document.getElementById("btnCopyLogs").addEventListener("click", async () => {
  await navigator.clipboard.writeText(allLogs.join("\n"));
});

document.getElementById("btnClearLogs").addEventListener("click", () => {
  allLogs.length = 0;
  renderLogs();
});

document.getElementById("btnReloadWebview").addEventListener("click", () => {
  if (webview.src) webview.reload();
});

document.getElementById("btnRestartServer").addEventListener("click", async () => {
  loadedWebviewUrl = "";
  await window.studioApi.restartServer();
});

document.getElementById("btnOpenBrowser").addEventListener("click", () => {
  window.studioApi.openExternalUrl(currentServerUrl);
});

window.studioApi.onServerStatus(renderServerStatus);
window.studioApi.onIpUpdated(renderIpBadge);
window.studioApi.onAutoRotated((info) => {
  loadedWebviewUrl = "";
  appendLog(`[ui] auto-rotated (${info.summary})`);
});
window.studioApi.onLog(appendLog);

(async () => {
  const boot = await window.studioApi.getBootstrap();
  chkAutoRotateOnLimit.checked = boot.settings.autoRotateOnLimit !== false;
  selAutoRotateStrategy.value = boot.settings.autoRotateStrategy || "warp";
  chkProxyEnabled.checked = Boolean(boot.settings.proxyEnabled);
  selRotationMode.value = boot.settings.rotationMode || "round-robin";
  inpAutoRotate.value = boot.settings.autoRotateSeconds || 0;
  txtProxies.value = boot.settings.proxiesRaw || "";
  inpPort.value = boot.settings.port || 28900;
  inpCliPath.value = boot.settings.cliPathOverride || "";
  txtOpenCodeConfig.value = boot.opencodeConfigText || "";
  txtAgentsMd.value = boot.agentsMdText || "";
  syncAgentsToggleUi(Boolean(boot.settings.agentsEnabled));
  profileDirLabel.textContent = boot.configDir;

  for (const line of boot.logs || []) {
    allLogs.push(line);
  }
  if (boot.bgVideoUrl) {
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
  renderIpBadge(null);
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
    bgVideo.src = res.bgVideoUrl;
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
    bgVideo.src = res.bgVideoUrl;
    applyVideoEnabledState(true, true);
    videoProgressText.textContent = `Đã chọn: ${res.filePath}`;
  }
});

function persistAudioSettings() {
  btnMuteToggle.textContent = bgVideo.muted || bgVideo.volume === 0 ? "Muted" : `Vol ${Math.round(bgVideo.volume * 100)}%`;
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
