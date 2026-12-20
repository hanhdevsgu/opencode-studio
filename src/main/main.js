const { app, BrowserWindow, dialog, ipcMain, session, shell, webContents } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  process.on("uncaughtException", (err) => {
    const msg = err?.stack || err?.message || String(err);
    console.error("[studio] uncaughtException:", msg);
    try {
      if (typeof pushLog === "function") pushLog(`[studio] caught error: ${err?.message || msg}`);
    } catch {
      // ignore logging error
    }
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason?.stack || reason?.message || String(reason);
    console.error("[studio] unhandledRejection:", msg);
    try {
      if (typeof pushLog === "function") pushLog(`[studio] async rejection: ${reason?.message || msg}`);
    } catch {
      // ignore logging error
    }
  });
}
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
  getWarpProxyUrl,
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
const { UrnetworkManager, LocalProxyRelay, probeHttpConnect, probeOpencodeCliQuota } = require("./urnetwork");
const { PublicProxyPool, verifyProxyForOpenCode } = require("./publicProxyPool");
const { PsiphonManager } = require("./psiphonTunnel");
const { TorManager } = require("./torTunnel");
const { checkGitAutoUpdate } = require("./gitAutoUpdate");

let mainWindow = null;
let autoRotateTimer = null;
let tokenStatsTimer = null;
let cachedStartupStream = null;
let appQuitting = false;
const logBuffer = [];
const MAX_LOGS = 400;

let settings = readStudioSettings();
const startupAgentsText = readAgentsMdText();
if (startupAgentsText.trim() && !settings.agentsEnabled) {
  settings = writeStudioSettings({ ...settings, agentsEnabled: true });
}
syncActiveAgentsMd(Boolean(settings.agentsEnabled), startupAgentsText);

const rotator = new ProxyRotator(parseProxyList(settings.proxiesRaw).valid);
rotator.setEnabled(settings.proxyEnabled);
rotator.setMode(settings.rotationMode);

const rateLimitGuard = new AutoRotateGuard(1500);
const ipTokenTracker = new IpTokenTracker();
const warpTunnel = new WarpTunnelManager({
  profileRoot: PROFILE_ROOT,
  socksPort: 41890,
  httpPort: 41891,
  onLog: (line) => pushLog(line),
});
const urnetwork = new UrnetworkManager({
  profileRoot: PROFILE_ROOT,
  onLog: (line) => pushLog(line),
});
const publicProxyPool = new PublicProxyPool((line) => pushLog(line));
const psiphon = new PsiphonManager({
  dataDir: path.join(PROFILE_ROOT, "psiphon"),
  binDir: path.join(PROFILE_ROOT, "bin"),
  port: 41892,
  log: (line) => pushLog(line),
});
const torTunnel = new TorManager({
  dataDir: path.join(PROFILE_ROOT, "tor-data"),
  onLog: (line) => pushLog(line),
});
const localRelay = new LocalProxyRelay((line) => pushLog(line));

let activeBuiltInWarpUrl = "";
let activeRelayUrl = "";
let lastProxyXoayExitIp = "";
let lastProxyXoayUrl = "";

const ROTATE_LOG_PATH = path.join(PROFILE_ROOT, "rotate.log");

function pushLog(line) {
  if (typeof line === "string" && line.trim()) {
    try {
      fs.appendFileSync(ROTATE_LOG_PATH, `[${new Date().toISOString()}] ${line}\n`, "utf8");
    } catch {
      // Ignore rotate log write errors.
    }
  }
  const isInternalStatus = /^\[(?:proxy|auto-rotate|gate|warp-|psiphon|urnetwork|tor|studio|rotator|proxy-pool|proxyxoay)/i.test(String(line || ""));
  if (!isInternalStatus && isRateLimitLogLine(line) && rateLimitGuard.canTrigger()) {
    void handleAutoRotateOnLimit(line);
  }
}

function parseProxyXoayField(val, proto) {
  const parts = String(val || "").split(":");
  if (parts.length < 2 || !parts[0] || !parts[1]) return "";
  const [ip, port, user, pass] = parts;
  return user
    ? `${proto}://${encodeURIComponent(user)}:${encodeURIComponent(pass || "")}@${ip}:${port}`
    : `${proto}://${ip}:${port}`;
}

async function fetchProxyXoayUpstream(apiKey) {
  const key = String(apiKey || "").trim();
  if (!key) return { ok: false, reason: "no-key" };
  try {
    const res = await fetch(`https://proxyxoay.shop/api/get.php?key=${encodeURIComponent(key)}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { ok: false, reason: `http-${res.status}` };
    const data = await res.json();
    const httpUrl = parseProxyXoayField(data?.proxyhttp, "http");
    const socksUrl = parseProxyXoayField(data?.proxysocks5, "socks5");
    const chosen = httpUrl || socksUrl;
    if (!chosen) {
      return { ok: false, reason: data?.message || `status-${data?.status}` };
    }
    return {
      ok: true,
      url: chosen,
      isp: data?.["Nha Mang"] || "",
      location: data?.["Vi Tri"] || "",
      exitIp: data?.ip || "",
      message: data?.message || "",
    };
  } catch (err) {
    return { ok: false, reason: err?.message || "fetch-failed" };
  }
}

async function verifyAndAttachUpstream(url, label, { checkCliQuota = true, skipHttpGate = false } = {}) {
  if (!url) return false;
  let gate = { ok: true, statusLine: "HTTP/1.1 200 OK" };
  if (!skipHttpGate) {
    gate = await verifyProxyForOpenCode(url, 6000);
    const isLoopback = /^http:\/\/127\.0\.0\.1:/i.test(String(url));
    const retryableReason = /connect-timeout|tls-timeout|tls-error|empty-tls|connect-error/i.test(gate.reason || "");
    if (!gate.ok && isLoopback && retryableReason && !appQuitting) {
      await new Promise((r) => setTimeout(r, 1000));
      gate = await verifyProxyForOpenCode(url, 6000);
    }
    if (!gate.ok) {
      pushLog(`[gate] rejected ${label} (${gate.reason})`);
      publicProxyPool.markBurned(url);
      return false;
    }
  }
  if (checkCliQuota) {
    const cliPath = resolveOpenCodeCliPath(settings.cliPathOverride);
    const cliRes = await probeOpencodeCliQuota(url, cliPath, 12000);
    if (!cliRes.ok) {
      pushLog(`[gate] rejected ${label} (cli:${cliRes.reason})`);
      publicProxyPool.markBurned(url);
      return false;
    }
  }
  activeBuiltInWarpUrl = url;
  localRelay.setUpstream(activeBuiltInWarpUrl);
  const snap = ipTokenTracker.onIpRotated();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("studio:tokenStats", snap);
  }
  pushLog(`[gate] verified 100% -> ${label} (${gate.statusLine || "OK"})`);
  return true;
}

async function tryCachedCleanProxies(limit = 3, details = []) {
  for (let pTry = 0; pTry < limit && publicProxyPool.cleanPool.length > 0; pTry++) {
    const candidate = await publicProxyPool.popCleanProxy({ maxBatches: 0, verifyOnPop: true });
    if (!candidate) break;
    if (await verifyAndAttachUpstream(candidate, `proxy-pool -> ${maskProxyUrl(candidate)}`, { skipHttpGate: true })) {
      await psiphon.stop();
      details.push(`proxy-pool -> ${maskProxyUrl(candidate)}`);
      return details.join(" | ");
    }
  }
  return "";
}

async function performRotationByStrategy() {
  const strategy = settings.autoRotateStrategy || "warp";
  const details = [];
  const prevUpstream = activeBuiltInWarpUrl;

  if (prevUpstream) {
    activeBuiltInWarpUrl = "";
    localRelay.setUpstream("");
  }

  if ((strategy === "proxy" || strategy === "proxy-then-warp") && settings.proxyEnabled && rotator.proxies.length > 0) {
    const startIdx = rotator.proxies.length;
    for (let i = 0; i < startIdx; i++) {
      const next = rotator.rotate();
      if (!next || (next === prevUpstream && rotator.proxies.length <= 1)) {
        continue;
      }
      if (await verifyAndAttachUpstream(next, `proxy -> ${maskProxyUrl(next)}`, { checkCliQuota: true })) {
        broadcastProxyState();
        details.push(`proxy -> ${maskProxyUrl(next)}`);
        return details.join(" | ");
      }
    }
  }

  if (strategy === "warp" || strategy === "proxy-then-warp") {
    if (prevUpstream && !prevUpstream.includes("bringyour.com")) {
      publicProxyPool.markBurned(prevUpstream);
    }

    // 0. Priority Vietnamese rotating residential proxy (proxyxoay.shop / bestproxy.vn):
    //    rotate ONCE per limit event, stay on that IP until it hits a limit.
    if (settings.proxyXoayKey) {
      let pxRes = await fetchProxyXoayUpstream(settings.proxyXoayKey);
      const waitMatch = !pxRes.ok ? String(pxRes.reason || "").match(/Con\s+(\d+)\s*s/i) : null;
      if (waitMatch && !appQuitting) {
        const waitSec = Math.min(65, Math.max(1, Number(waitMatch[1]) + 1));
        pushLog(`[proxyxoay] waiting ${waitSec}s cooldown for next IP...`);
        await new Promise((r) => setTimeout(r, waitSec * 1000));
        if (!appQuitting) {
          pxRes = await fetchProxyXoayUpstream(settings.proxyXoayKey);
        }
      }
      if (pxRes.ok && (await probeHttpConnect(pxRes.url, "opencode.ai:443", 5000))) {
        await psiphon.stop();
        lastProxyXoayUrl = pxRes.url;
        lastProxyXoayExitIp = pxRes.exitIp || "";
        activeBuiltInWarpUrl = pxRes.url;
        localRelay.setUpstream(activeBuiltInWarpUrl);
        const snap = ipTokenTracker.onIpRotated();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("studio:tokenStats", snap);
        }
        const lbl = `proxyxoay (${pxRes.isp || "vn"} ${pxRes.location || ""}) -> ${pxRes.exitIp || maskProxyUrl(pxRes.url)}`;
        pushLog(`[auto-rotate] attached ${lbl}`);
        details.push(lbl);
        return details.join(" | ");
      }
      if (!pxRes.ok) {
        pushLog(`[proxyxoay] skipped (${pxRes.reason})`);
      }
      if (lastProxyXoayUrl && (await probeHttpConnect(lastProxyXoayUrl, "opencode.ai:443", 4000))) {
        await psiphon.stop();
        activeBuiltInWarpUrl = lastProxyXoayUrl;
        localRelay.setUpstream(activeBuiltInWarpUrl);
        details.push(`proxyxoay (active) -> ${maskProxyUrl(lastProxyXoayUrl)}`);
        return details.join(" | ");
      }
    }

    // 1. Fast path: Cloudflare WARP / 1.1.1.1 isolated WireProxy tunnel (up to 2 fresh identities).
    if (warpTunnel.isAvailable()) {
      for (let wTry = 0; wTry < 2; wTry++) {
        const warpRes = await warpTunnel.rotate();
        if (warpRes.ok && warpRes.httpUrl && (await verifyAndAttachUpstream(warpRes.httpUrl, `warp-1.1.1.1 -> ${warpRes.httpUrl}`))) {
          await psiphon.stop();
          details.push(`warp-1.1.1.1 -> ${warpRes.httpUrl}`);
          return details.join(" | ");
        }
        await warpTunnel.stop();
      }
    }
    const cliRes = await rotateWarp();
    if (cliRes.installed && cliRes.ok && cliRes.proxyUrl && (await verifyAndAttachUpstream(cliRes.proxyUrl, `warp-cli -> ${cliRes.proxyUrl}`))) {
      await psiphon.stop();
      details.push(`warp-cli -> ${cliRes.proxyUrl}`);
      return details.join(" | ");
    }

    // 2. Pop already pre-warmed cached public proxies only (no blocking batch scan here).
    const cachedHit = await tryCachedCleanProxies(3, details);
    if (cachedHit) return cachedHit;

    // 3. Residential P2P path: URnetwork (try best-available once, then diverse countries).
    for (let urTry = 0; urTry < 3; urTry++) {
      const urRes = await urnetwork.rotate({ maxAttempts: 4, skipBestAvailable: urTry > 0 });
      if (!urRes.ok) {
        pushLog(`[urnetwork] fallback (${urRes.reason})`);
        break;
      }
      if (await verifyAndAttachUpstream(urRes.httpUrl, `urnetwork (${urRes.location}) -> ${maskProxyUrl(urRes.httpUrl)}`)) {
        await psiphon.stop();
        details.push(`urnetwork (${urRes.location}) -> ${maskProxyUrl(urRes.httpUrl)}`);
        return details.join(" | ");
      }
    }

    // 3b. Check newly harvested public proxies before falling back to slower tunnels.
    const lateCachedHit = await tryCachedCleanProxies(4, details);
    if (lateCachedHit) return lateCachedHit;

    // 3c. If switching away from an exhausted proxy/VPN, verify if direct host IP is clean.
    if (prevUpstream) {
      const cliPath = resolveOpenCodeCliPath(settings.cliPathOverride);
      const directRes = await probeOpencodeCliQuota("", cliPath, 8000);
      if (directRes.ok) {
        await psiphon.stop();
        activeBuiltInWarpUrl = "";
        localRelay.setUpstream("");
        const snap = ipTokenTracker.onIpRotated();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("studio:tokenStats", snap);
        }
        pushLog("[gate] verified 100% -> direct host IP");
        details.push("direct (clean host IP)");
        return details.join(" | ");
      }
      pushLog(`[gate] direct host IP rejected (${directRes.reason})`);
    }

    // 4. Psiphon tunnel (quick bounded check across clean regions).
    if (psiphon.isAvailable()) {
      for (let psTry = 0; psTry < 2; psTry++) {
        const psiRes = await psiphon.rotate({ maxAttempts: 2 });
        if (!psiRes.ok) {
          pushLog(`[psiphon] fallback (${psiRes.reason})`);
          break;
        }
        if (await verifyAndAttachUpstream(psiRes.httpUrl, `psiphon (${psiRes.region}) -> ${psiRes.exitIp}`)) {
          details.push(`psiphon (${psiRes.region}) -> ${psiRes.exitIp}`);
          return details.join(" | ");
        }
        psiphon.burnedIps.add(psiRes.exitIp);
        await psiphon.stop();
      }
    }

    // 5. Tor multi-circuit exit rotation (NEWNYM).
    if (torTunnel.isAvailable()) {
      if (prevUpstream && prevUpstream.includes("127.0.0.1:19050") && torTunnel.currentIp) {
        torTunnel.markBurned(torTunnel.currentIp);
      }
      let torAttached = false;
      for (let torTry = 0; torTry < 5; torTry++) {
        const torRes = await torTunnel.rotate({ maxAttempts: 2 });
        if (!torRes.ok) {
          pushLog(`[tor] fallback (${torRes.reason})`);
          break;
        }
        if (await verifyAndAttachUpstream(torRes.socksUrl, `tor -> ${torRes.exitIp}`)) {
          await psiphon.stop();
          details.push(`tor -> ${torRes.exitIp}`);
          torAttached = true;
          break;
        }
        torTunnel.markBurned(torRes.exitIp);
      }
      if (torAttached) return details.join(" | ");
    }

    // 6. Live scan fallback: fresh HTTP/HTTPS/SOCKS5/SOCKS4 proxies if all fast tunnels failed.
    for (let sTry = 0; sTry < 4; sTry++) {
      const scanned = await publicProxyPool.popCleanProxy({ maxBatches: sTry === 0 ? 1 : 0, verifyOnPop: true });
      if (!scanned) break;
      if (await verifyAndAttachUpstream(scanned, `proxy-pool -> ${maskProxyUrl(scanned)}`, { skipHttpGate: true })) {
        await psiphon.stop();
        details.push(`proxy-pool -> ${maskProxyUrl(scanned)}`);
        return details.join(" | ");
      }
    }
  }

  return details.join(" | ") || "no active rotation target";
}

function getEffectiveProxyRotator() {
  const effectiveUrl = activeRelayUrl || activeBuiltInWarpUrl;
  if (effectiveUrl) {
    return {
      buildEnv(baseEnv = process.env) {
        return {
          ...baseEnv,
          HTTP_PROXY: effectiveUrl,
          HTTPS_PROXY: effectiveUrl,
          http_proxy: effectiveUrl,
          https_proxy: effectiveUrl,
          NO_PROXY: "127.0.0.1,localhost",
        };
      },
    };
  }
  return rotator;
}

function readServerBasicAuthHeader() {
  try {
    const svcPath = path.join(PROFILE_ROOT, "state", "opencode", "service.json");
    const svc = JSON.parse(fs.readFileSync(svcPath, "utf8"));
    if (svc && svc.password) {
      return `Basic ${Buffer.from(`opencode:${svc.password}`).toString("base64")}`;
    }
  } catch {
    // Fallback to config service.json
  }
  try {
    const cfgPath = path.join(PROFILE_ROOT, "config", "opencode", "service.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    if (cfg && cfg.password) {
      return `Basic ${Buffer.from(`opencode:${cfg.password}`).toString("base64")}`;
    }
  } catch {
    // Ignore
  }
  return "";
}

async function continueSessionAfterRotate(triggerLine) {
  const port = Number(settings.port) || 28900;
  const auth = readServerBasicAuthHeader();
  if (!auth) return;

  const headers = { Authorization: auth, "Content-Type": "application/json" };
  let sessionId = String(triggerLine || "").match(/sessionID=(ses_[^\s"']+)/)?.[1] || "";

  if (!sessionId) {
    try {
      const sRes = await fetch(`http://127.0.0.1:${port}/api/session`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(5000),
      });
      if (sRes.ok) {
        const sJson = await sRes.json();
        sessionId = sJson?.data?.[0]?.id || "";
      }
    } catch {
      return;
    }
  }
  if (!sessionId) return;

  let lastModel = null;
  try {
    const mRes = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/message?limit=4`, {
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(4000),
    });
    if (mRes.ok) {
      const mJson = await mRes.json();
      const msgs = Array.isArray(mJson?.data) ? mJson.data : [];
      const withModel = msgs.find((m) => m?.model?.providerID && m?.model?.modelID);
      if (withModel) {
        lastModel = { providerID: withModel.model.providerID, modelID: withModel.model.modelID };
      }
    }
  } catch {
    // Keep server default if message lookup fails
  }

  try {
    const payload = lastModel ? { text: "tiep tuc", model: lastModel } : { text: "tiep tuc" };
    const pRes = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    const modelLabel = lastModel ? `${lastModel.providerID}/${lastModel.modelID}` : "current-model";
    pushLog(`[auto-rotate] auto-continued session ${sessionId} (${modelLabel}) -> HTTP ${pRes.status}`);
  } catch (err) {
    pushLog(`[auto-rotate] auto-continue failed: ${err?.message || err}`);
  }
}

async function handleAutoRotateOnLimit(triggerLine) {
  if (!rateLimitGuard.canTrigger()) return;
  rateLimitGuard.markStart();
  try {
    const isStartupCheck = String(triggerLine || "").startsWith("[startup]");
    pushLog(`[auto-rotate] limit detected: ${triggerLine}`);
    const summary = await performRotationByStrategy();
    const rotated = Boolean(summary && summary !== "no active rotation target");
    if (!rotated) {
      pushLog(`[auto-rotate] rotation did not find a clean route (${summary}); skipping auto-continue.`);
      return;
    }
    const usingRelay = Boolean(activeRelayUrl);
    if (usingRelay) {
      pushLog(`[auto-rotate] hot-switched relay (${summary}), no server restart needed.`);
    } else {
      pushLog(`[auto-rotate] rotated (${summary}), restarting server...`);
      await serverManager.start({
        port: settings.port,
        cliPathOverride: settings.cliPathOverride,
        proxyRotator: getEffectiveProxyRotator(),
        forceRestart: true,
      });
    }
    if (!usingRelay) {
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!isStartupCheck) {
      await continueSessionAfterRotate(triggerLine);
    }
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
          forceRestart: true,
        });
      } finally {
        rateLimitGuard.markEnd();
      }
    }, sec * 1000);
  }
}

function getWindowIconPath() {
  const icoPath = path.join(__dirname, "..", "renderer", "assets", "opencode-icon.ico");
  if (process.platform === "win32" && fs.existsSync(icoPath)) return icoPath;
  return path.join(__dirname, "..", "renderer", "assets", "opencode-icon.png");
}

function ensureDesktopShortcutIcon() {
  if (process.platform !== "win32") return;
  const icoPath = path.join(__dirname, "..", "renderer", "assets", "opencode-icon.ico");
  const lnkPath = path.join(os.homedir(), "Desktop", "OpenCode.lnk");
  if (!fs.existsSync(icoPath) || !fs.existsSync(lnkPath)) return;
  const { execFile } = require("node:child_process");
  const ps = [
    "$sh = New-Object -ComObject WScript.Shell;",
    `$lnk = $sh.CreateShortcut('${lnkPath.replace(/'/g, "''")}');`,
    "$cur = ($lnk.IconLocation -split ',')[0].Trim();",
    "if (-not $cur -or $cur -match 'electron\\.exe' -or -not (Test-Path $cur)) {",
    `  $lnk.IconLocation = '${icoPath.replace(/'/g, "''")},0';`,
    "  $lnk.Save();",
    "}",
  ].join(" ");
  execFile("powershell.exe", ["-NoProfile", "-Command", ps], { windowsHide: true }, () => {});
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
    icon: getWindowIconPath(),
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
    forceRestart: true,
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
    forceRestart: true,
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
  const wasActive = fs.existsSync(path.join(OPENCODE_CONFIG_DIR, "AGENTS.md"));
  settings = writeStudioSettings({ ...settings, agentsEnabled: enabled });
  const active = syncActiveAgentsMd(enabled, text);
  if (wasActive !== active) {
    await serverManager.start({
      port: settings.port,
      cliPathOverride: settings.cliPathOverride,
      proxyRotator: getEffectiveProxyRotator(),
      forceRestart: true,
    });
  } else if (serverManager.status === "running") {
    void serverManager.reloadInstructions();
  }
  pushLog(`[studio] AGENTS.md ${active ? "enabled & saved" : "disabled (draft saved)"}`);
  return { active, enabled, restarted: wasActive !== active };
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
  const baseName = path.basename(folderPath) || folderPath;
  let projectId = "";
  try {
    const port = serverManager.port || settings.port || 28900;
    const headers = {};
    if (serverManager.authToken) {
      headers.Authorization = "Basic " + Buffer.from(`opencode:${serverManager.authToken}`, "utf8").toString("base64");
    }
    const locRes = await fetch(
      `http://127.0.0.1:${port}/api/location?location%5Bdirectory%5D=${encodeURIComponent(folderPath)}`,
      { headers }
    );
    if (locRes.ok) {
      const locData = await locRes.json();
      projectId = (locData && locData.project && locData.project.id) || "";
    }
  } catch {
    // Non-fatal: UI selection still runs if server already knows the project.
  }
  return { folderPath, baseName, projectId };
});

ipcMain.handle("studio:dismissWebviewOverlay", async (_ev, webContentsId) => {
  const wc = webContents.fromId(Number(webContentsId));
  if (!wc || wc.isDestroyed()) return false;
  wc.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
  wc.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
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
  activeBuiltInWarpUrl = "";
  await urnetwork.stop();
  await warpTunnel.stop();
  settings = resetProfileToClean();
  ipTokenTracker.trackedIps = 1;
  ipTokenTracker.baseline = { ...ipTokenTracker.latestAllTime };
  await serverManager.start({
    port: settings.port,
    cliPathOverride: settings.cliPathOverride,
    proxyRotator: getEffectiveProxyRotator(),
    forceRestart: true,
  });
  const snap = await refreshAndBroadcastTokenStats();
  return { settings, tokenStats: snap };
});

app.on("second-instance", () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return;
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["https://www.youtube.com/*", "https://www.youtube-nocookie.com/*"] },
    (details, callback) => {
      details.requestHeaders.Referer = "https://www.youtube.com/";
      callback({ requestHeaders: details.requestHeaders });
    }
  );

  const serverBootPromise = (async () => {
    await warpTunnel.stop();
    activeBuiltInWarpUrl = "";
    activeRelayUrl = await localRelay.start(41898).catch(() => localRelay.start(0));
    localRelay.setUpstream("");
    if (settings.proxyEnabled && rotator.proxies.length > 0) {
      const firstProxy = rotator.getActiveProxy();
      if (firstProxy) {
        activeBuiltInWarpUrl = firstProxy;
        localRelay.setUpstream(firstProxy);
        pushLog(`[proxy] startup attached -> ${maskProxyUrl(firstProxy)}`);
        void (async () => {
          const cliPath = resolveOpenCodeCliPath(settings.cliPathOverride);
          const gate = await verifyProxyForOpenCode(firstProxy, 5000);
          const cliRes = gate.ok ? await probeOpencodeCliQuota(firstProxy, cliPath, 10000) : { ok: false, reason: gate.reason };
          if (!cliRes.ok && !appQuitting && activeBuiltInWarpUrl === firstProxy && settings.autoRotateOnLimit && rateLimitGuard.canTrigger()) {
            pushLog(`[proxy] startup proxy quota/health check failed (${cliRes.reason}) -> rotating to clean route...`);
            void handleAutoRotateOnLimit(`[startup] proxy-${cliRes.reason}`);
          }
        })();
      }
    } else if (settings.proxyXoayKey) {
      void (async () => {
        const initPx = await fetchProxyXoayUpstream(settings.proxyXoayKey);
        if (initPx.ok && (await probeHttpConnect(initPx.url, "opencode.ai:443", 5000))) {
          lastProxyXoayUrl = initPx.url;
          lastProxyXoayExitIp = initPx.exitIp || "";
          activeBuiltInWarpUrl = initPx.url;
          localRelay.setUpstream(activeBuiltInWarpUrl);
          pushLog(`[proxyxoay] startup attached (${initPx.isp || "vn"} ${initPx.location || ""}) -> ${initPx.exitIp || maskProxyUrl(initPx.url)}`);
        } else {
          pushLog(`[proxyxoay] startup skipped (${initPx.reason || "connect-failed"})`);
        }
      })();
    }
    return serverManager.start({
      port: settings.port,
      cliPathOverride: settings.cliPathOverride,
      proxyRotator: getEffectiveProxyRotator(),
    });
  })();
  createWindow();
  ensureDesktopShortcutIcon();
  configureAutoRotateTimer();
  void resolveAndSendStartupStream();
  await serverBootPromise;
  if (!settings.proxyXoayKey) {
    publicProxyPool.startBackgroundHarvester(4);
  }
  if (!process.env.OPENCODE_SKIP_AUTO_UPDATE) {
    void checkGitAutoUpdate(app.getAppPath(), (line) => pushLog(line))
      .then((upd) => {
        if (upd && upd.updated && !appQuitting) {
          app.relaunch({ env: { ...process.env, OPENCODE_SKIP_AUTO_UPDATE: "1" } });
          app.exit(0);
        }
      })
      .catch(() => {});
  }
  setTimeout(() => {
    void refreshAndBroadcastIp();
    void refreshAndBroadcastTokenStats();
  }, 3000);
  tokenStatsTimer = setInterval(() => {
    void refreshAndBroadcastTokenStats();
  }, 30000);
});

app.on("before-quit", () => {
  appQuitting = true;
  publicProxyPool.stopBackgroundHarvester();
  if (autoRotateTimer) {
    clearInterval(autoRotateTimer);
    autoRotateTimer = null;
  }
  if (tokenStatsTimer) {
    clearInterval(tokenStatsTimer);
    tokenStatsTimer = null;
  }
  localRelay.stop();
  void torTunnel.stop();
  void psiphon.stop();
  void urnetwork.stop();
  warpTunnel.detachForQuit();
  serverManager.detachForQuit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
