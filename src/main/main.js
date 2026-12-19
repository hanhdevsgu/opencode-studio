const { app, BrowserWindow, dialog, ipcMain, session, shell, webContents } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { extractYouTubeVideoId, resolveYouTubeStreamUrls } = require("./youtubeHelper");
const { fetchTokenStats, IpTokenTracker } = require("./tokenStats");

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("enable-accelerated-video-decode");
app.commandLine.appendSwitch("enable-zero-copy");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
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
const { OpenCodeServerManager, resolveOpenCodeCliPath } = require("./opencodeManager");
const {
  OPENCODE_CONFIG_DIR,
  PROFILE_ROOT,
  readAgentsMdText,
  readOpenCodeConfigText,
  readStudioSettings,
  resetProfileToClean,
  syncActiveAgentsMd,
  writeOpenCodeConfigText,
  writeStudioSettings,
} = require("./profileManager");
const { WarpTunnelManager } = require("./warpTunnel");

let mainWindow = null;
let autoRotateTimer = null;
let tokenStatsTimer = null;
let cachedStartupStream = null;
const logBuffer = [];
const MAX_LOGS = 400;

let settings = readStudioSettings();
syncActiveAgentsMd(Boolean(settings.agentsEnabled));

const rotator = new ProxyRotator(parseProxyList(settings.proxiesRaw).valid);
rotator.setEnabled(settings.proxyEnabled);
rotator.setMode(settings.rotationMode);

const rateLimitGuard = new AutoRotateGuard(6000);
const ipTokenTracker = new IpTokenTracker();
const warpTunnel = new WarpTunnelManager({
  profileRoot: PROFILE_ROOT,
  socksPort: 40000,
  onLog: (line) => pushLog(line),
});

let activeBuiltInWarpUrl = "";

function pushLog(line) {
  if (isRateLimitLogLine(line) && rateLimitGuard.canTrigger()) {
    void handleAutoRotateOnLimit(line);
  }
}

async function performRotationByStrategy() {
  const strategy = settings.autoRotateStrategy || "warp";
  const details = [];

  if ((strategy === "proxy" || strategy === "proxy-then-warp") && settings.proxyEnabled && rotator.proxies.length > 0) {
    const next = rotator.rotate();
    activeBuiltInWarpUrl = "";
    broadcastProxyState();
    details.push(`proxy -> ${maskProxyUrl(next)}`);
  }

  if (strategy === "warp" || (strategy === "proxy-then-warp" && (!settings.proxyEnabled || rotator.proxies.length === 0))) {
    if (warpTunnel.isAvailable()) {
      const res = await warpTunnel.rotate();
      if (res.ok) {
        activeBuiltInWarpUrl = res.socksUrl;
        const snap = ipTokenTracker.onIpRotated();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("studio:tokenStats", snap);
        }
        details.push(`warp-1.1.1.1 -> ${res.socksUrl}`);
      } else {
        details.push(`warp-1.1.1.1 failed (${res.reason})`);
      }
    } else {
      const res = await rotateWarp();
      if (res.ok) {
        const snap = ipTokenTracker.onIpRotated();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("studio:tokenStats", snap);
        }
      }
      details.push(`warp-cli -> ${res.ok ? "reconnected" : res.output}`);
    }
  }

  return details.join(" | ") || "no active rotation target";
}

function getEffectiveProxyRotator() {
  if (settings.proxyEnabled && rotator.proxies.length > 0) {
    return rotator;
  }
  if (activeBuiltInWarpUrl) {
    return {
      buildEnv(baseEnv = process.env) {
        return {
          ...baseEnv,
          HTTP_PROXY: activeBuiltInWarpUrl,
          HTTPS_PROXY: activeBuiltInWarpUrl,
          ALL_PROXY: activeBuiltInWarpUrl,
        };
      },
    };
  }
  return rotator;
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
      proxyRotator: getEffectiveProxyRotator(),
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
          proxyRotator: getEffectiveProxyRotator(),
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
    show: false,
    backgroundColor: "#0b0d12",
    title: "OpenCode",
    icon: path.join(__dirname, "..", "renderer", "assets", "opencode-icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      backgroundThrottling: false,
    },
  });

  mainWindow.once("ready-to-show", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
    }
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
}

function resolveBgVideoUrl() {
  const custom = settings.videoPathOverride;
  if (custom && fs.existsSync(custom)) {
    return pathToFileURL(custom).toString();
  }
  return "";
}

const STREAM_CACHE_MAX_AGE_MS = 3 * 60 * 60 * 1000;

function isStreamUrlValid(url, resolvedAt) {
  try {
    const expireSec = Number(new URL(url).searchParams.get("expire") || 0);
    if (expireSec > 0) {
      return Date.now() / 1000 < expireSec - 600;
    }
  } catch {
    // Fall back to resolvedAt age check if URL parsing fails.
  }
  return Date.now() - (Number(resolvedAt) || 0) <= STREAM_CACHE_MAX_AGE_MS;
}

function getValidCachedStream() {
  const c = settings.cachedStream;
  if (!c || !c.videoUrl || c.videoId !== settings.youtubeVideoId) return null;
  if (!isStreamUrlValid(c.videoUrl, c.resolvedAt)) return null;
  return { videoUrl: c.videoUrl, audioUrl: c.audioUrl || null };
}

ipcMain.handle("studio:getBootstrap", async () => {
  const bgVideoUrl = resolveBgVideoUrl();
  const youtubeVideoId = settings.youtubeVideoId || "";
  const streamUrls = !bgVideoUrl && youtubeVideoId ? (cachedStartupStream || getValidCachedStream()) : null;
  return {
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
    bgVideoUrl,
    youtubeVideoId,
    streamUrls,
    opencodeConfigText: readOpenCodeConfigText(),
    agentsMdText: readAgentsMdText(),
  };
});

async function resolveAndSendStartupStream() {
  if (resolveBgVideoUrl() || !settings.youtubeVideoId || settings.videoEnabled === false) {
    return;
  }
  if (getValidCachedStream()) {
    return;
  }
  const ytUrl = settings.lastYoutubeUrl || `https://www.youtube.com/watch?v=${settings.youtubeVideoId}`;
  const resolved = await resolveYouTubeStreamUrls(ytUrl);
  if (resolved.ok) {
    cachedStartupStream = { videoUrl: resolved.videoUrl, audioUrl: resolved.audioUrl };
    settings = writeStudioSettings({
      ...settings,
      cachedStream: {
        videoId: settings.youtubeVideoId,
        videoUrl: resolved.videoUrl,
        audioUrl: resolved.audioUrl || "",
        resolvedAt: Date.now(),
      },
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("studio:streamReady", {
        videoId: settings.youtubeVideoId,
        streamUrls: cachedStartupStream,
        resumeSec: 0,
      });
    }
  }
}

ipcMain.handle("studio:startServer", async () =>
  serverManager.start({
    port: settings.port,
    cliPathOverride: settings.cliPathOverride,
    proxyRotator: getEffectiveProxyRotator(),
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
    proxyRotator: getEffectiveProxyRotator(),
  })
);

ipcMain.on("studio:saveVideoTimeSync", (ev, videoTime) => {
  const t = Math.max(0, Math.floor(Number(videoTime) || 0));
  if (t > 0) {
    settings = writeStudioSettings({ ...settings, videoTime: t });
  }
  ev.returnValue = true;
});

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
    proxyRotator: getEffectiveProxyRotator(),
  });
  const ipRes = await refreshAndBroadcastIp();
  if (ipRes.ok) pushLog(`[rotator] current IP: ${ipRes.ip}`);
  return rotator.getState();
});

ipcMain.handle("studio:triggerAutoRotate", async (_ev, reason) => {
  if (!rateLimitGuard.canTrigger()) {
    return { triggered: false };
  }
  await handleAutoRotateOnLimit(String(reason || "ui-rate-limit"));
  return { triggered: true };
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

ipcMain.handle("studio:pickVideoFile", async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: "Select Background Video",
    filters: [{ name: "Video", extensions: ["mp4", "webm", "mkv"] }],
    properties: ["openFile"],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const filePath = res.filePaths[0];
  settings = writeStudioSettings({
    ...settings,
    videoPathOverride: filePath,
    youtubeVideoId: "",
    videoTime: 0,
    videoEnabled: true,
  });
  return {
    filePath,
    bgVideoUrl: pathToFileURL(filePath).toString(),
  };
});

ipcMain.handle("studio:pickProjectFolder", async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: "Open project",
    properties: ["openDirectory"],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const folderPath = res.filePaths[0];
  const encoded = Buffer.from(folderPath, "utf8").toString("base64url");
  return { folderPath, encoded };
});

ipcMain.handle("studio:applyPickedFolderToWebview", async (_ev, payload) => {
  const wc = webContents.fromId(Number(payload && payload.webContentsId));
  if (!wc || wc.isDestroyed()) return false;
  const folderPath = String((payload && payload.folderPath) || "").trim();
  if (!folderPath) {
    wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    return false;
  }
  const ix = Number(payload && payload.ix) || 300;
  const iy = Number(payload && payload.iy) || 110;
  wc.focus();
  wc.sendInputEvent({ type: "mouseDown", x: ix, y: iy, button: "left", clickCount: 1 });
  wc.sendInputEvent({ type: "mouseUp", x: ix, y: iy, button: "left", clickCount: 1 });
  await new Promise((r) => setTimeout(r, 120));
  wc.sendInputEvent({ type: "keyDown", keyCode: "a", modifiers: ["control"] });
  wc.sendInputEvent({ type: "keyUp", keyCode: "a", modifiers: ["control"] });
  await new Promise((r) => setTimeout(r, 60));
  await wc.insertText(folderPath);
  await new Promise((r) => setTimeout(r, 300));
  wc.sendInputEvent({ type: "keyDown", keyCode: "Return" });
  wc.sendInputEvent({ type: "keyUp", keyCode: "Return" });
  await new Promise((r) => setTimeout(r, 550));
  const selPos = await wc
    .executeJavaScript(`
      (() => {
        const dlg = document.getElementById("directory-picker") || document.querySelector("[role='dialog']");
        if (!dlg) return null;
        const sel = [...dlg.querySelectorAll("button")].find((b) => b.textContent && b.textContent.trim() === "Select folder");
        if (!sel) return null;
        const s = sel.getBoundingClientRect();
        return { sx: Math.round(s.left + s.width / 2), sy: Math.round(s.top + s.height / 2) };
      })()
    `)
    .catch(() => null);
  if (!selPos || !selPos.sx || !selPos.sy) return false;
  wc.sendInputEvent({ type: "mouseDown", x: selPos.sx, y: selPos.sy, button: "left", clickCount: 1 });
  wc.sendInputEvent({ type: "mouseUp", x: selPos.sx, y: selPos.sy, button: "left", clickCount: 1 });
  return true;
});

ipcMain.handle("studio:setYoutubeVideo", async (_ev, rawUrl) => {
  const url = String(rawUrl || "").trim();
  const videoId = extractYouTubeVideoId(url);
  if (!videoId) {
    throw new Error("Link YouTube không hợp lệ");
  }

  settings = writeStudioSettings({
    ...settings,
    videoPathOverride: "",
    youtubeVideoId: videoId,
    videoTime: 0,
    videoEnabled: true,
    lastYoutubeUrl: url,
  });

  const resolved = await resolveYouTubeStreamUrls(`https://www.youtube.com/watch?v=${videoId}`);
  if (resolved.ok) {
    settings = writeStudioSettings({
      ...settings,
      cachedStream: {
        videoId,
        videoUrl: resolved.videoUrl,
        audioUrl: resolved.audioUrl || "",
        resolvedAt: Date.now(),
      },
    });
  }
  return {
    videoId,
    streamUrls: resolved.ok ? { videoUrl: resolved.videoUrl, audioUrl: resolved.audioUrl } : null,
  };
});

ipcMain.handle("studio:refreshYoutubeStream", async () => {
  cachedStartupStream = null;
  if (!settings.youtubeVideoId) return null;
  const ytUrl = settings.lastYoutubeUrl || `https://www.youtube.com/watch?v=${settings.youtubeVideoId}`;
  const resolved = await resolveYouTubeStreamUrls(ytUrl);
  if (!resolved.ok) return null;
  cachedStartupStream = { videoUrl: resolved.videoUrl, audioUrl: resolved.audioUrl };
  settings = writeStudioSettings({
    ...settings,
    cachedStream: {
      videoId: settings.youtubeVideoId,
      videoUrl: resolved.videoUrl,
      audioUrl: resolved.audioUrl || "",
      resolvedAt: Date.now(),
    },
  });
  return {
    videoId: settings.youtubeVideoId,
    streamUrls: cachedStartupStream,
  };
});

let tokenStatsInFlight = false;

async function refreshAndBroadcastTokenStats() {
  if (tokenStatsInFlight) return ipTokenTracker.getSnapshot();
  tokenStatsInFlight = true;
  try {
    const cliPath = serverManager.cliPath || resolveOpenCodeCliPath(settings.cliPathOverride);
    const stats = await fetchTokenStats(cliPath);
    const snap = ipTokenTracker.update(stats);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("studio:tokenStats", snap);
    }
    return snap;
  } finally {
    tokenStatsInFlight = false;
  }
}

ipcMain.handle("studio:getTokenStats", async () => refreshAndBroadcastTokenStats());

ipcMain.handle("studio:resetApp", async () => {
  cachedStartupStream = null;
  settings = resetProfileToClean();
  ipTokenTracker.trackedIps = 1;
  ipTokenTracker.baseline = { ...ipTokenTracker.latestAllTime };
  await serverManager.start({
    port: settings.port,
    cliPathOverride: settings.cliPathOverride,
    proxyRotator: getEffectiveProxyRotator(),
  });
  const snap = await refreshAndBroadcastTokenStats();
  return { settings, tokenStats: snap };
});

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["https://www.youtube.com/*", "https://www.youtube-nocookie.com/*"] },
    (details, callback) => {
      details.requestHeaders.Referer = "https://www.youtube.com/";
      callback({ requestHeaders: details.requestHeaders });
    }
  );

  createWindow();
  configureAutoRotateTimer();
  void resolveAndSendStartupStream();
  await serverManager.start({
    port: settings.port,
    cliPathOverride: settings.cliPathOverride,
    proxyRotator: getEffectiveProxyRotator(),
  });
  setTimeout(() => {
    void refreshAndBroadcastIp();
    void refreshAndBroadcastTokenStats();
  }, 3000);
  tokenStatsTimer = setInterval(() => {
    void refreshAndBroadcastTokenStats();
  }, 30000);
});

app.on("before-quit", async (ev) => {
  if (autoRotateTimer) {
    clearInterval(autoRotateTimer);
    autoRotateTimer = null;
  }
  if (tokenStatsTimer) {
    clearInterval(tokenStatsTimer);
    tokenStatsTimer = null;
  }
  if (serverManager.child || warpTunnel.child) {
    ev.preventDefault();
    await serverManager.stop();
    await warpTunnel.stop();
    app.quit();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
