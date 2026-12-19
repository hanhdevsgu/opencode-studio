const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
const {
  AutoRotateGuard,
  ProxyRotator,
  checkPublicIp,
  getWarpStatus,
  isRateLimitLogLine,
  maskProxyUrl,
  parseProxyList,
  probeProxyTcp,
  rotateWarp,
} = require("./ipRotator");
const { OpenCodeServerManager } = require("./opencodeManager");
const {
  OPENCODE_CONFIG_DIR,
  PROFILE_ROOT,
  readAgentsMdText,
  readOpenCodeConfigText,
  readStudioSettings,
  syncActiveAgentsMd,
  writeOpenCodeConfigText,
  writeStudioSettings,
} = require("./profileManager");

let mainWindow = null;
let autoRotateTimer = null;
const logBuffer = [];
const MAX_LOGS = 400;

let settings = readStudioSettings();
syncActiveAgentsMd(Boolean(settings.agentsEnabled));

const rotator = new ProxyRotator(parseProxyList(settings.proxiesRaw).valid);
rotator.setEnabled(settings.proxyEnabled);
rotator.setMode(settings.rotationMode);

const rateLimitGuard = new AutoRotateGuard(20000);

function pushLog(line) {
  logBuffer.push(line);
  if (logBuffer.length > MAX_LOGS) {
    logBuffer.splice(0, logBuffer.length - MAX_LOGS);
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("studio:log", line);
  }
  if (settings.autoRotateOnLimit && isRateLimitLogLine(line) && rateLimitGuard.canTrigger()) {
    void handleAutoRotateOnLimit(line);
  }
}

async function performRotationByStrategy() {
  const strategy = settings.autoRotateStrategy || "warp";
  const details = [];

  if ((strategy === "proxy" || strategy === "proxy-then-warp") && settings.proxyEnabled && rotator.proxies.length > 0) {
    const next = rotator.rotate();
    broadcastProxyState();
    details.push(`proxy -> ${maskProxyUrl(next)}`);
  }

  if (strategy === "warp" || (strategy === "proxy-then-warp" && (!settings.proxyEnabled || rotator.proxies.length === 0))) {
    const res = await rotateWarp();
    details.push(`warp -> ${res.ok ? "reconnected" : res.output}`);
  }

  return details.join(" | ") || "no active rotation target";
}

async function handleAutoRotateOnLimit(triggerLine) {
  rateLimitGuard.markStart();
  try {
    pushLog(`[auto-rotate] limit detected: ${triggerLine}`);
    const summary = await performRotationByStrategy();
    pushLog(`[auto-rotate] rotated (${summary}), restarting server...`);
    await serverManager.start({
      port: settings.port,
      cliPathOverride: settings.cliPathOverride,
      proxyRotator: rotator,
    });
    const ipRes = await refreshAndBroadcastIp();
    if (ipRes.ok) pushLog(`[auto-rotate] current IP: ${ipRes.ip}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("studio:autoRotated", {
        summary,
        ip: ipRes.ip || null,
        at: new Date().toISOString(),
      });
    }
  } finally {
    rateLimitGuard.markEnd();
  }
}

const serverManager = new OpenCodeServerManager({
  onStatus: (status) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("studio:serverStatus", status);
    }
  },
  onLog: pushLog,
});

function broadcastProxyState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("studio:proxyState", rotator.getState());
  }
}

async function refreshAndBroadcastIp() {
  const res = await checkPublicIp();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("studio:ipUpdated", res);
  }
  return res;
}

function configureAutoRotateTimer() {
  if (autoRotateTimer) {
    clearInterval(autoRotateTimer);
    autoRotateTimer = null;
  }
  const sec = Number(settings.autoRotateSeconds) || 0;
  if (sec > 0) {
    autoRotateTimer = setInterval(async () => {
      if (!rateLimitGuard.canTrigger()) return;
      rateLimitGuard.markStart();
      try {
        const summary = await performRotationByStrategy();
        pushLog(`[rotator] scheduled rotation: ${summary}`);
        await serverManager.start({
          port: settings.port,
          cliPathOverride: settings.cliPathOverride,
          proxyRotator: rotator,
        });
      } finally {
        rateLimitGuard.markEnd();
      }
    }, sec * 1000);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1080,
    minHeight: 720,
    backgroundColor: "#0b0d12",
    title: "OpenCode Studio",
    icon: path.join(__dirname, "..", "renderer", "assets", "opencode-icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
}

function resolveBgVideoUrl() {
  const custom = settings.videoPathOverride;
  if (custom && fs.existsSync(custom)) {
    return pathToFileURL(custom).toString();
  }
  const defaultPath = path.join(PROFILE_ROOT, "media", "bg-video.mp4");
  if (fs.existsSync(defaultPath)) {
    return pathToFileURL(defaultPath).toString();
  }
  return "";
}

ipcMain.handle("studio:getBootstrap", async () => ({
  settings,
  proxyState: rotator.getState(),
  serverStatus: {
    status: serverManager.status,
    port: serverManager.port,
    url: `http://127.0.0.1:${serverManager.port}`,
    authUrl: serverManager.authToken
      ? `http://127.0.0.1:${serverManager.port}/#token=${encodeURIComponent(serverManager.authToken)}`
      : `http://127.0.0.1:${serverManager.port}`,
    cliPath: serverManager.cliPath,
    lastError: serverManager.lastError,
  },
  profileRoot: PROFILE_ROOT,
  configDir: OPENCODE_CONFIG_DIR,
  bgVideoUrl: resolveBgVideoUrl(),
  opencodeConfigText: readOpenCodeConfigText(),
  agentsMdText: readAgentsMdText(),
  logs: [...logBuffer],
}));

ipcMain.handle("studio:startServer", async () =>
  serverManager.start({
    port: settings.port,
    cliPathOverride: settings.cliPathOverride,
    proxyRotator: rotator,
  })
);

ipcMain.handle("studio:stopServer", async () => {
  await serverManager.stop();
  return true;
});

ipcMain.handle("studio:restartServer", async () =>
  serverManager.start({
    port: settings.port,
    cliPathOverride: settings.cliPathOverride,
    proxyRotator: rotator,
  })
);

ipcMain.handle("studio:saveSettings", async (_ev, next) => {
  const parsed = parseProxyList(next.proxiesRaw || "");
  settings = writeStudioSettings({
    ...settings,
    ...next,
    port: Math.min(65535, Math.max(1024, Number(next.port) || 28900)),
    autoRotateSeconds: Math.max(0, Number(next.autoRotateSeconds) || 0),
  });
  rotator.setProxies(parsed.valid);
  rotator.setEnabled(settings.proxyEnabled);
  rotator.setMode(settings.rotationMode);
  configureAutoRotateTimer();
  broadcastProxyState();
  return {
    settings,
    proxyState: rotator.getState(),
    invalidProxies: parsed.invalid,
  };
});

ipcMain.handle("studio:rotateProxy", async () => {
  const summary = await performRotationByStrategy();
  pushLog(`[rotator] manual rotation: ${summary}`);
  await serverManager.start({
    port: settings.port,
    cliPathOverride: settings.cliPathOverride,
    proxyRotator: rotator,
  });
  const ipRes = await refreshAndBroadcastIp();
  if (ipRes.ok) pushLog(`[rotator] current IP: ${ipRes.ip}`);
  return rotator.getState();
});

ipcMain.handle("studio:probeProxies", async () => {
  const results = await Promise.all(
    rotator.proxies.map(async (proxyUrl) => ({
      proxy: maskProxyUrl(proxyUrl),
      ...(await probeProxyTcp(proxyUrl)),
    }))
  );
  return results;
});

ipcMain.handle("studio:checkPublicIp", async () => refreshAndBroadcastIp());
ipcMain.handle("studio:getWarpStatus", async () => getWarpStatus());

ipcMain.handle("studio:rotateWarp", async () => {
  const res = await rotateWarp();
  pushLog(`[warp] ${res.output}`);
  const ipRes = await refreshAndBroadcastIp();
  if (ipRes.ok) pushLog(`[warp] current IP: ${ipRes.ip}`);
  return res;
});

ipcMain.handle("studio:saveOpenCodeConfig", async (_ev, text) => {
  writeOpenCodeConfigText(text);
  pushLog("[studio] saved opencode.json");
  return true;
});

ipcMain.handle("studio:saveAgentsMd", async (_ev, payload) => {
  const text = typeof payload === "string" ? payload : payload.text;
  const enabled = typeof payload === "object" && payload !== null ? Boolean(payload.enabled) : true;
  settings = writeStudioSettings({ ...settings, agentsEnabled: enabled });
  const active = syncActiveAgentsMd(enabled, text);
  pushLog(`[studio] AGENTS.md ${active ? "enabled & saved" : "disabled (draft saved)"}`);
  return { active, enabled };
});

ipcMain.handle("studio:pickAgentsFile", async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: "Select AGENTS.md / Prompt File",
    filters: [{ name: "Markdown / Text", extensions: ["md", "txt"] }],
    properties: ["openFile"],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const filePath = res.filePaths[0];
  return {
    filePath,
    content: fs.readFileSync(filePath, "utf8"),
  };
});

ipcMain.handle("studio:openExternalUrl", async (_ev, url) => {
  await shell.openExternal(url);
  return true;
});

ipcMain.handle("studio:pickCliPath", async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: "Select opencode-cli.exe",
    filters: [{ name: "Executable", extensions: ["exe", "cmd"] }],
    properties: ["openFile"],
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

app.whenReady().then(async () => {
  createWindow();
  configureAutoRotateTimer();
  await serverManager.start({
    port: settings.port,
    cliPathOverride: settings.cliPathOverride,
    proxyRotator: rotator,
  });
  void refreshAndBroadcastIp();
});

app.on("before-quit", async (ev) => {
  if (autoRotateTimer) {
    clearInterval(autoRotateTimer);
    autoRotateTimer = null;
  }
  if (serverManager.child) {
    ev.preventDefault();
    await serverManager.stop();
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
