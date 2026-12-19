const serverDot = document.getElementById("serverDot");
const serverStatusText = document.getElementById("serverStatusText");
const cliPathLabel = document.getElementById("cliPathLabel");
const activeProxyBadge = document.getElementById("activeProxyBadge");
const publicIpText = document.getElementById("publicIpText");

const webview = document.getElementById("opencodeWebview");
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
const txtAgentsMd = document.getElementById("txtAgentsMd");
const agentsSaveMsg = document.getElementById("agentsSaveMsg");
const chkAgentsEnabled = document.getElementById("chkAgentsEnabled");
const chkAgentsQuick = document.getElementById("chkAgentsQuick");
const agentsToggleLabel = document.getElementById("agentsToggleLabel");
const logOutput = document.getElementById("logOutput");

let currentServerUrl = "http://127.0.0.1:28900";
let loadedWebviewUrl = "";

function openModal(id) {
  document.getElementById(id).classList.remove("hidden");
}

function closeModal(id) {
  document.getElementById(id).classList.add("hidden");
}

document.getElementById("btnOpenLogs").addEventListener("click", () => openModal("modalLogs"));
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
  serverStatusText.textContent = st.status === "running" ? `:${st.port}` : st.status;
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

function renderProxyState(state) {
  if (state.enabled && state.activeProxyMasked) {
    activeProxyBadge.textContent = `Proxy ${state.activeIndex + 1}/${state.count}`;
  } else if (selAutoRotateStrategy.value === "warp") {
    activeProxyBadge.textContent = chkAutoRotateOnLimit.checked ? "WARP Auto" : "WARP";
  } else {
    activeProxyBadge.textContent = "Direct IP";
  }
}

function syncAgentsToggleUi(enabled) {
  chkAgentsEnabled.checked = Boolean(enabled);
  chkAgentsQuick.checked = Boolean(enabled);
  agentsToggleLabel.textContent = enabled ? "ON" : "OFF";
}

function appendLog(line) {
  logOutput.textContent += `${line}\n`;
  logOutput.scrollTop = logOutput.scrollHeight;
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
  renderProxyState(res.proxyState);
  rotatorSaveMsg.textContent = res.invalidProxies.length
    ? `Saved (${res.invalidProxies.length} invalid skipped)`
    : "Saved";
  return res;
}

async function applyAgentsToggle(enabled, restart = true) {
  syncAgentsToggleUi(enabled);
  const res = await window.studioApi.saveAgentsMd({
    text: txtAgentsMd.value,
    enabled,
  });
  agentsSaveMsg.textContent = res.active
    ? "AGENTS.md ON"
    : enabled
      ? "Toggle ON (empty)"
      : "AGENTS.md OFF (draft kept)";
  if (restart) {
    loadedWebviewUrl = "";
    await window.studioApi.restartServer();
  }
}

document.getElementById("btnQuickRotate").addEventListener("click", async () => {
  loadedWebviewUrl = "";
  const state = await window.studioApi.rotateProxy();
  renderProxyState(state);
});

document.getElementById("btnRotateNowModal").addEventListener("click", async () => {
  await saveRotatorSettings();
  loadedWebviewUrl = "";
  const state = await window.studioApi.rotateProxy();
  renderProxyState(state);
});

document.getElementById("btnSaveRotator").addEventListener("click", async () => {
  await saveRotatorSettings();
  loadedWebviewUrl = "";
  await window.studioApi.restartServer();
});

document.getElementById("btnCheckIp").addEventListener("click", async () => {
  publicIpText.textContent = "Public IP: Checking...";
  const res = await window.studioApi.checkPublicIp();
  publicIpText.textContent = res.ok ? `Public IP: ${res.ip}` : `IP check failed (${res.error})`;
});

document.getElementById("btnProbeProxies").addEventListener("click", async () => {
  await saveRotatorSettings();
  probeResults.innerHTML = `<div class="muted">Testing TCP latency...</div>`;
  const list = await window.studioApi.probeProxies();
  if (!list.length) {
    probeResults.innerHTML = `<div class="muted">No valid proxies in list.</div>`;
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
  warpStatusText.textContent = "Checking...";
  const res = await window.studioApi.getWarpStatus();
  warpStatusText.textContent = res.output;
});

document.getElementById("btnWarpRotate").addEventListener("click", async () => {
  warpStatusText.textContent = "Rotating WARP...";
  const res = await window.studioApi.rotateWarp();
  warpStatusText.textContent = res.output;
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
    agentsSaveMsg.textContent = `Loaded: ${picked.filePath}`;
  }
});

document.getElementById("btnPickCli").addEventListener("click", async () => {
  const picked = await window.studioApi.pickCliPath();
  if (picked) inpCliPath.value = picked;
});

document.getElementById("btnSaveAgentsAll").addEventListener("click", async () => {
  try {
    await window.studioApi.saveOpenCodeConfig(txtOpenCodeConfig.value);
    await saveRotatorSettings();
    await applyAgentsToggle(chkAgentsEnabled.checked, true);
    closeModal("modalAgents");
  } catch (err) {
    agentsSaveMsg.textContent = `Invalid JSON: ${err.message}`;
  }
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
window.studioApi.onProxyState(renderProxyState);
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
  profileDirLabel.textContent = `Config Dir: ${boot.configDir}`;

  for (const line of boot.logs || []) {
    appendLog(line);
  }
  renderProxyState(boot.proxyState);
  renderServerStatus(boot.serverStatus);
})();
