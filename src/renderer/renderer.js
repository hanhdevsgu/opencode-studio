const navButtons = document.querySelectorAll(".nav-btn");
const tabPanels = document.querySelectorAll(".tab-panel");

const serverDot = document.getElementById("serverDot");
const serverStatusText = document.getElementById("serverStatusText");
const serverUrlText = document.getElementById("serverUrlText");
const cliPathLabel = document.getElementById("cliPathLabel");
const activeProxyText = document.getElementById("activeProxyText");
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
const configSaveMsg = document.getElementById("configSaveMsg");
const txtAgentsMd = document.getElementById("txtAgentsMd");
const agentsSaveMsg = document.getElementById("agentsSaveMsg");
const chkAgentsEnabled = document.getElementById("chkAgentsEnabled");
const agentsToggleLabel = document.getElementById("agentsToggleLabel");
const chkSidebarAgents = document.getElementById("chkSidebarAgents");
const sidebarAgentsLabel = document.getElementById("sidebarAgentsLabel");
const logOutput = document.getElementById("logOutput");

let currentServerUrl = "http://127.0.0.1:28900";
let loadedWebviewUrl = "";

for (const btn of navButtons) {
  btn.addEventListener("click", () => {
    const target = btn.dataset.tab;
    navButtons.forEach((b) => b.classList.toggle("active", b === btn));
    tabPanels.forEach((p) => p.classList.toggle("active", p.id === `tab-${target}`));
  });
}

function renderServerStatus(st) {
  currentServerUrl = st.url || currentServerUrl;
  serverStatusText.textContent = st.status.toUpperCase();
  serverUrlText.textContent = currentServerUrl;
  cliPathLabel.textContent = st.cliPath ? `Binary: ${st.cliPath}` : "Resolving opencode-cli...";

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
      : `Server state: ${st.status}...`;
  }
}

function renderProxyState(state) {
  if (state.enabled && state.activeProxyMasked) {
    activeProxyText.textContent = `${state.activeProxyMasked} (${state.activeIndex + 1}/${state.count})`;
  } else if (state.enabled && state.count === 0) {
    activeProxyText.textContent = "Enabled (No valid proxies)";
  } else {
    activeProxyText.textContent = "Direct (No Proxy)";
  }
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

function syncAgentsToggleUi(enabled) {
  chkAgentsEnabled.checked = Boolean(enabled);
  chkSidebarAgents.checked = Boolean(enabled);
  const label = enabled ? "ON" : "OFF";
  agentsToggleLabel.textContent = label;
  sidebarAgentsLabel.textContent = label;
}

async function applyAgentsToggle(enabled, restart = true) {
  syncAgentsToggleUi(enabled);
  const res = await window.studioApi.saveAgentsMd({
    text: txtAgentsMd.value,
    enabled,
  });
  agentsSaveMsg.textContent = res.active
    ? "AGENTS.md enabled"
    : enabled
      ? "Toggle ON (box is empty)"
      : "AGENTS.md disabled (draft kept)";
  if (restart) {
    loadedWebviewUrl = "";
    await window.studioApi.restartServer();
  }
}

document.getElementById("btnQuickRotate").addEventListener("click", async () => {
  const state = await window.studioApi.rotateProxy();
  renderProxyState(state);
});

document.getElementById("btnRotateNow").addEventListener("click", async () => {
  await saveRotatorSettings();
  const state = await window.studioApi.rotateProxy();
  renderProxyState(state);
});

document.getElementById("btnRestartServer").addEventListener("click", async () => {
  loadedWebviewUrl = "";
  await window.studioApi.restartServer();
});

document.getElementById("btnReloadWebview").addEventListener("click", () => {
  if (webview.src) webview.reload();
});

document.getElementById("btnOpenBrowser").addEventListener("click", () => {
  window.studioApi.openExternalUrl(currentServerUrl);
});

document.getElementById("btnSaveRotator").addEventListener("click", async () => {
  await saveRotatorSettings();
  loadedWebviewUrl = "";
  await window.studioApi.restartServer();
});

document.getElementById("btnCheckIp").addEventListener("click", async () => {
  publicIpText.textContent = "IP: Checking...";
  const res = await window.studioApi.checkPublicIp();
  publicIpText.textContent = res.ok ? `IP: ${res.ip}` : `IP check failed (${res.error})`;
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

document.getElementById("btnPickCli").addEventListener("click", async () => {
  const picked = await window.studioApi.pickCliPath();
  if (picked) inpCliPath.value = picked;
});

document.getElementById("btnSaveConfig").addEventListener("click", async () => {
  try {
    await window.studioApi.saveOpenCodeConfig(txtOpenCodeConfig.value);
    configSaveMsg.textContent = "Saved opencode.json";
  } catch (err) {
    configSaveMsg.textContent = `Invalid JSON: ${err.message}`;
  }
});

chkAgentsEnabled.addEventListener("change", () => {
  void applyAgentsToggle(chkAgentsEnabled.checked, true);
});

chkSidebarAgents.addEventListener("change", () => {
  void applyAgentsToggle(chkSidebarAgents.checked, true);
});

document.getElementById("btnLoadAgentsFile").addEventListener("click", async () => {
  const picked = await window.studioApi.pickAgentsFile();
  if (picked) {
    txtAgentsMd.value = picked.content;
    await applyAgentsToggle(true, true);
    agentsSaveMsg.textContent = `Loaded & enabled: ${picked.filePath}`;
  }
});

document.getElementById("btnSaveAgents").addEventListener("click", async () => {
  await applyAgentsToggle(chkAgentsEnabled.checked, true);
});

document.getElementById("btnSaveAndRestart").addEventListener("click", async () => {
  try {
    await window.studioApi.saveOpenCodeConfig(txtOpenCodeConfig.value);
    await window.studioApi.saveAgentsMd({
      text: txtAgentsMd.value,
      enabled: chkAgentsEnabled.checked,
    });
    await saveRotatorSettings();
    loadedWebviewUrl = "";
    await window.studioApi.restartServer();
    configSaveMsg.textContent = "Saved & restarted";
  } catch (err) {
    configSaveMsg.textContent = `Error: ${err.message}`;
  }
});

document.getElementById("btnClearLogs").addEventListener("click", () => {
  logOutput.textContent = "";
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
