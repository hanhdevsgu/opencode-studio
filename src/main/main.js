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
  loadRouteHealth,
  maskProxyUrl,
  mergeStudioSettings,
  parseProxyList,
  probeProxyTcp,
  rotateWarp,
  saveRouteHealth,
} = require("./ipRotator");
const { OpenCodeServerManager, buildServerAuthUrl, resolveOpenCodeCliPath } = require("./opencodeManager");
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
const { PublicProxyPool, verifyProxyForOpenCode, autoDetectProxyList } = require("./publicProxyPool");
const { PsiphonManager } = require("./psiphonTunnel");
const { TorManager } = require("./torTunnel");
const { checkGitAutoUpdate } = require("./gitAutoUpdate");
const { getSessionProgressState } = require("./sessionHandoff");
const { SessionRecoveryCoordinator } = require("./sessionRecovery");
const { bumpEgressEpoch } = require("./egressPlugin");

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

const rateLimitGuard = new AutoRotateGuard(800);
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
let standbyProxy = null;
let standbyPrewarmPromise = null;
let activeUrnetworkJwt = "";
let activeUrnetworkClientId = "";
let activeUrnetworkLocationId = "";
let warpConsecutiveFails = 0;
const ROUTE_HEALTH_PATH = path.join(PROFILE_ROOT, "route-health.json");
const OPENCODE_DB_PATH = path.join(PROFILE_ROOT, "data", "opencode", "opencode.db");
const EGRESS_EPOCH_PATH = path.join(PROFILE_ROOT, "egress-epoch");
const PROXY_BURN_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_IMMEDIATE_CLEAN_IP_RETRIES = 24;

const initialRouteHealth = loadRouteHealth(ROUTE_HEALTH_PATH);
let warpCooldownUntil = initialRouteHealth.warpCooldownUntil;
let lastRotationCompletedAt = 0;
let lastRotationVerifiedClean = false;
let retryRotateTimer = null;
let standbyRefreshTimer = null;
let sessionRecovery = null;

const sessionImmediateLimitMap = new Map();
const proxyBurnedUntilMap = initialRouteHealth.burnedProxies;

function persistRouteHealth() {
  saveRouteHealth(ROUTE_HEALTH_PATH, proxyBurnedUntilMap, warpCooldownUntil);
}

function isQuotaRefusalLine(line) {
  return /FreeTierError|FreeUsageLimitError|QuotaExceeded|Free usage limit|used today's free messages/i.test(String(line || ""));
}

function extractSessionIdFromLog(line) {
  return String(line || "").match(/sessionID=(ses_[^\s"']+)/)?.[1] || "";
}

const ROTATE_LOG_PATH = path.join(PROFILE_ROOT, "rotate.log");

function parseLogTimestampMs(line) {
  const m = String(line || "").match(/timestamp=([^\s]+)/);
  if (!m) return 0;
  const t = Date.parse(m[1]);
  return Number.isFinite(t) ? t : 0;
}

function pushLog(line) {
  if (typeof line === "string" && line.trim()) {
    try {
      fs.appendFileSync(ROTATE_LOG_PATH, `[${new Date().toISOString()}] ${line}\n`, "utf8");
    } catch {
      // Ignore rotate log write errors.
    }
  }
  const isInternalStatus = /^\[(?:proxy|auto-rotate|gate|warp-|psiphon|urnetwork|tor|studio|rotator|proxy-pool|proxyxoay|standby|recovery)/i.test(String(line || ""));
  if (!isInternalStatus && isRateLimitLogLine(line) && settings.autoRotateOnLimit !== false) {
    const logSid = extractSessionIdFromLog(line);
    if (logSid && sessionRecovery) {
      if (sessionRecovery.isSessionBlocked(logSid, false)) {
        return;
      }
      sessionRecovery.pendingInsert(logSid);
      if (rateLimitGuard.inFlight) {
        return;
      }
    }
    const logTs = parseLogTimestampMs(line);
    if (logTs > 0 && lastRotationCompletedAt > 0 && logTs < lastRotationCompletedAt - 400) {
      return;
    }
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

async function attachVerifiedRoute(url, label, { statusLine = "HTTP/1.1 200 OK", allowDirect = false } = {}) {
  localRelay.setAllowDirect(allowDirect);
  activeBuiltInWarpUrl = url;
  localRelay.setUpstream(activeBuiltInWarpUrl);
  const nextEpoch = bumpEgressEpoch(EGRESS_EPOCH_PATH);
  const snap = ipTokenTracker.onIpRotated();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("studio:tokenStats", snap);
  }
  pushLog(`[gate] verified 100% -> ${label} (${statusLine}) [epoch=${nextEpoch}]`);
  return true;
}

async function verifyAndAttachUpstream(url, label, { checkCliQuota = true, skipHttpGate = false } = {}) {
  if (!url) return false;
  let gate = { ok: true, statusLine: "HTTP/1.1 200 OK" };
  if (!skipHttpGate) {
    gate = await verifyProxyForOpenCode(url, 5500);
    const isLoopback = /^http:\/\/127\.0\.0\.1:/i.test(String(url));
    const retryableReason = /connect-timeout|tls-timeout|tls-error|empty-tls|connect-error/i.test(gate.reason || "");
    if (!gate.ok && isLoopback && retryableReason && !appQuitting) {
      await new Promise((r) => setTimeout(r, 800));
      gate = await verifyProxyForOpenCode(url, 5500);
    }
    if (!gate.ok) {
      pushLog(`[gate] rejected ${label} (${gate.reason})`);
      publicProxyPool.markBurned(url);
      return false;
    }
  }
  if (checkCliQuota) {
    const cliPath = resolveOpenCodeCliPath(settings.cliPathOverride);
    const cliRes = await probeOpencodeCliQuota(url, cliPath, 20000);
    if (!cliRes.ok) {
      pushLog(`[gate] rejected ${label} (cli:${cliRes.reason})`);
      if (/429-limit/i.test(cliRes.reason || "")) {
        publicProxyPool.markBurned(url);
      }
      return false;
    }
  }
  return attachVerifiedRoute(url, label, { statusLine: gate.statusLine || "HTTP/1.1 200 OK", allowDirect: false });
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

/** Pre-warm 1 quota-verified standby URnetwork node on a separate guest account for instant limit failover. */
async function prewarmStandbyProxy() {
  if (appQuitting || settings.proxyXoayKey || settings.autoRotateOnLimit === false) return null;
  if (standbyProxy && Date.now() - standbyProxy.verifiedAt < 3 * 60 * 1000) {
    return standbyProxy;
  }
  if (standbyPrewarmPromise) return standbyPrewarmPromise;

  standbyPrewarmPromise = (async () => {
    try {
      await urnetwork.ensureAccountPool(3);
      const accounts = urnetwork.readState().accounts;
      if (accounts.length <= 1 && activeUrnetworkJwt) {
        return null;
      }
      const cliPath = resolveOpenCodeCliPath(settings.cliPathOverride);
      const res = await urnetwork.rotate({
        maxAttempts: 6,
        cliPath,
        skipBestAvailable: false,
        verifyCliQuota: true,
        excludeAccounts: activeUrnetworkJwt ? [activeUrnetworkJwt] : [],
        excludeLocationIds: standbyProxy?.locationId ? [standbyProxy.locationId] : [],
        commitActive: false,
      });
      if (!res.ok || !res.httpUrl || appQuitting) return null;
      standbyProxy = {
        url: res.httpUrl,
        label: `urnetwork (${res.location}) -> ${maskProxyUrl(res.httpUrl)}`,
        source: "urnetwork",
        jwt: res.jwt,
        clientId: res.clientId,
        locationId: res.locationId,
        verifiedAt: Date.now(),
      };
      pushLog(`[standby] ready -> ${standbyProxy.label}`);
      return standbyProxy;
    } catch {
      return null;
    } finally {
      standbyPrewarmPromise = null;
    }
  })();
  return standbyPrewarmPromise;
}

async function tryPopStandbyProxy(details) {
  if (!standbyProxy) return "";
  const cand = standbyProxy;
  standbyProxy = null;
  const freshEnough = Date.now() - cand.verifiedAt < 4 * 60 * 1000;
  if (freshEnough && (await probeHttpConnect(cand.url, "opencode.ai:443", 2200))) {
    await psiphon.stop();
    activeUrnetworkJwt = cand.jwt;
    activeUrnetworkClientId = cand.clientId;
    activeUrnetworkLocationId = cand.locationId || "";
    await attachVerifiedRoute(cand.url, `${cand.label} [standby]`, { statusLine: "HTTP/1.1 200 OK", allowDirect: false });
    lastRotationVerifiedClean = true;
    details.push(`${cand.label} [standby]`);
    return details.join(" | ");
  }
  void urnetwork.releaseClient(cand.jwt, cand.clientId);
  return "";
}

let activeRotationPromise = null;

async function performRotationByStrategy() {
  if (activeRotationPromise) {
    return activeRotationPromise;
  }
  activeRotationPromise = performRotationByStrategyInner();
  try {
    return await activeRotationPromise;
  } finally {
    activeRotationPromise = null;
  }
}

async function performRotationByStrategyInner() {
  const strategy = settings.autoRotateStrategy || "warp";
  const details = [];
  const prevUpstream = activeBuiltInWarpUrl;

  lastRotationVerifiedClean = false;
  localRelay.setRotating(true);

  if (prevUpstream) {
    activeBuiltInWarpUrl = "";
    localRelay.setUpstream("");
  }
  if (activeUrnetworkJwt && activeUrnetworkClientId) {
    const oldJwt = activeUrnetworkJwt;
    const oldCid = activeUrnetworkClientId;
    activeUrnetworkJwt = "";
    activeUrnetworkClientId = "";
    activeUrnetworkLocationId = "";
    void urnetwork.releaseClient(oldJwt, oldCid);
  }

  try {
    if ((strategy === "proxy" || strategy === "proxy-then-warp") && settings.proxyEnabled && rotator.proxies.length > 0) {
      const tried = new Set(prevUpstream ? [prevUpstream] : []);
      const orderedCandidates = [];
      const nowMs = Date.now();
      for (let i = 0; i < rotator.proxies.length; i++) {
        const next = rotator.rotate();
        if (next && !tried.has(next) && nowMs >= (proxyBurnedUntilMap.get(next) || 0)) {
          tried.add(next);
          orderedCandidates.push(next);
        }
      }
      for (const fallback of rotator.proxies) {
        if (fallback && !tried.has(fallback) && nowMs >= (proxyBurnedUntilMap.get(fallback) || 0)) {
          tried.add(fallback);
          orderedCandidates.push(fallback);
        }
      }
      for (const candidate of orderedCandidates) {
        if (await verifyAndAttachUpstream(candidate, `proxy -> ${maskProxyUrl(candidate)}`, { checkCliQuota: true })) {
          proxyBurnedUntilMap.delete(candidate);
          persistRouteHealth();
          rotator.index = Math.max(0, rotator.proxies.indexOf(candidate));
          broadcastProxyState();
          lastRotationVerifiedClean = true;
          details.push(`proxy -> ${maskProxyUrl(candidate)}`);
          return details.join(" | ");
        }
        const failCooldown = publicProxyPool.isBurned(candidate) ? PROXY_BURN_COOLDOWN_MS : 30 * 1000;
        proxyBurnedUntilMap.set(candidate, Date.now() + failCooldown);
        persistRouteHealth();
      }
    }

    if (strategy === "warp" || strategy === "proxy-then-warp") {
      if (prevUpstream && !prevUpstream.includes("bringyour.com")) {
        publicProxyPool.markBurned(prevUpstream);
      }

      // 0. Priority Vietnamese rotating residential proxy (proxyxoay.shop / bestproxy.vn).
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
          const lbl = `proxyxoay (${pxRes.isp || "vn"} ${pxRes.location || ""}) -> ${pxRes.exitIp || maskProxyUrl(pxRes.url)}`;
          await attachVerifiedRoute(pxRes.url, lbl, { statusLine: "HTTP/1.1 200 OK", allowDirect: false });
          lastRotationVerifiedClean = true;
          details.push(lbl);
          return details.join(" | ");
        }
        if (!pxRes.ok) {
          pushLog(`[proxyxoay] skipped (${pxRes.reason})`);
        }
        if (lastProxyXoayUrl && (await probeHttpConnect(lastProxyXoayUrl, "opencode.ai:443", 4000))) {
          await psiphon.stop();
          const lbl = `proxyxoay (active) -> ${maskProxyUrl(lastProxyXoayUrl)}`;
          await attachVerifiedRoute(lastProxyXoayUrl, lbl, { statusLine: "HTTP/1.1 200 OK", allowDirect: false });
          details.push(lbl);
          return details.join(" | ");
        }
      }

      // 1. Instant failover: pop pre-warmed standby URnetwork route if still fresh & alive.
      const standbyHitFirst = await tryPopStandbyProxy(details);
      if (standbyHitFirst) {
        return standbyHitFirst;
      }

      // 2. Quick WARP attempt only when WARP is not in cooldown after consecutive failures.
      if (warpTunnel.isAvailable() && Date.now() >= warpCooldownUntil) {
        const warpRes = await warpTunnel.rotate();
        if (warpRes.ok && warpRes.httpUrl && (await verifyAndAttachUpstream(warpRes.httpUrl, `warp-1.1.1.1 -> ${warpRes.httpUrl}`))) {
          warpConsecutiveFails = 0;
          warpCooldownUntil = 0;
          persistRouteHealth();
          await psiphon.stop();
          lastRotationVerifiedClean = true;
          details.push(`warp-1.1.1.1 -> ${warpRes.httpUrl}`);
          return details.join(" | ");
        }
        await warpTunnel.stop();
        warpConsecutiveFails += 1;
        if (warpConsecutiveFails >= 2) {
          warpCooldownUntil = Date.now() + 30 * 60 * 1000;
          persistRouteHealth();
          pushLog("[warp-1.1.1.1] paused 30m after consecutive failures; prioritizing residential P2P");
        }
      }

      // Re-check standby in case background prewarm finished while WARP timed out.
      const standbyHitLate = await tryPopStandbyProxy(details);
      if (standbyHitLate) {
        return standbyHitLate;
      }

      // 3. Primary unlimited path: URnetwork multi-country search with inline quota verification.
      const cliPath = resolveOpenCodeCliPath(settings.cliPathOverride);
      const urRes = await urnetwork.rotate({
        maxAttempts: 18,
        cliPath,
        skipBestAvailable: false,
        verifyCliQuota: true,
        excludeAccounts: standbyProxy?.jwt ? [standbyProxy.jwt] : [],
        commitActive: true,
      });
      if (urRes.ok && urRes.httpUrl) {
        await psiphon.stop();
        activeUrnetworkJwt = urRes.jwt || "";
        activeUrnetworkClientId = urRes.clientId || "";
        activeUrnetworkLocationId = urRes.locationId || "";
        const lbl = `urnetwork (${urRes.location}) -> ${maskProxyUrl(urRes.httpUrl)}`;
        await attachVerifiedRoute(urRes.httpUrl, lbl, { statusLine: "HTTP/1.1 200 OK", allowDirect: false });
        lastRotationVerifiedClean = Boolean(urRes.cliVerified);
        setTimeout(() => void prewarmStandbyProxy(), 600);
        details.push(lbl);
        return details.join(" | ");
      }
      pushLog(`[urnetwork] fallback (${urRes.reason})`);

      // 4. Cached pre-warmed public proxies.
      const cachedHit = await tryCachedCleanProxies(3, details);
      if (cachedHit) {
        lastRotationVerifiedClean = true;
        return cachedHit;
      }

      // 5. Fallback to warp-cli daemon if installed and not in cooldown.
      if (Date.now() >= warpCooldownUntil) {
        const cliRes = await rotateWarp();
        if (cliRes.installed && cliRes.ok && cliRes.proxyUrl && (await verifyAndAttachUpstream(cliRes.proxyUrl, `warp-cli -> ${cliRes.proxyUrl}`))) {
          await psiphon.stop();
          lastRotationVerifiedClean = true;
          details.push(`warp-cli -> ${cliRes.proxyUrl}`);
          return details.join(" | ");
        }
      }

      // 6. Check if direct host IP has reset and is clean.
      if (prevUpstream) {
        const directRes = await probeOpencodeCliQuota("", cliPath, 8000);
        if (directRes.ok) {
          await psiphon.stop();
          localRelay.setAllowDirect(true);
          activeBuiltInWarpUrl = "";
          localRelay.setUpstream("");
          const snap = ipTokenTracker.onIpRotated();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("studio:tokenStats", snap);
          }
          lastRotationVerifiedClean = true;
          pushLog("[gate] verified 100% -> direct host IP");
          details.push("direct (clean host IP)");
          return details.join(" | ");
        }
        localRelay.setAllowDirect(false);
        pushLog(`[gate] direct host IP rejected (${directRes.reason})`);
      }

      // 7. Psiphon tunnel.
      if (psiphon.isAvailable()) {
        for (let psTry = 0; psTry < 2; psTry++) {
          const psiRes = await psiphon.rotate({ maxAttempts: 2 });
          if (!psiRes.ok) {
            pushLog(`[psiphon] fallback (${psiRes.reason})`);
            break;
          }
          if (await verifyAndAttachUpstream(psiRes.httpUrl, `psiphon (${psiRes.region}) -> ${psiRes.exitIp}`)) {
            lastRotationVerifiedClean = true;
            details.push(`psiphon (${psiRes.region}) -> ${psiRes.exitIp}`);
            return details.join(" | ");
          }
          psiphon.burnedIps.add(psiRes.exitIp);
          await psiphon.stop();
        }
      }

      // 8. Tor multi-circuit exit rotation (NEWNYM).
      if (torTunnel.isAvailable()) {
        if (prevUpstream && prevUpstream.includes("127.0.0.1:19050") && torTunnel.currentIp) {
          torTunnel.markBurned(torTunnel.currentIp);
        }
        let torAttached = false;
        for (let torTry = 0; torTry < 4; torTry++) {
          const torRes = await torTunnel.rotate({ maxAttempts: 2 });
          if (!torRes.ok) {
            pushLog(`[tor] fallback (${torRes.reason})`);
            break;
          }
          if (await verifyAndAttachUpstream(torRes.socksUrl, `tor -> ${torRes.exitIp}`)) {
            await psiphon.stop();
            lastRotationVerifiedClean = true;
            details.push(`tor -> ${torRes.exitIp}`);
            torAttached = true;
            break;
          }
          torTunnel.markBurned(torRes.exitIp);
        }
        if (torAttached) return details.join(" | ");
      }

      // 9. Live scan fallback: fresh HTTP/HTTPS/SOCKS5/SOCKS4 proxies.
      for (let sTry = 0; sTry < 4; sTry++) {
        const scanned = await publicProxyPool.popCleanProxy({ maxBatches: sTry === 0 ? 1 : 0, verifyOnPop: true });
        if (!scanned) break;
        if (await verifyAndAttachUpstream(scanned, `proxy-pool -> ${maskProxyUrl(scanned)}`, { skipHttpGate: true })) {
          await psiphon.stop();
          lastRotationVerifiedClean = true;
          details.push(`proxy-pool -> ${maskProxyUrl(scanned)}`);
          return details.join(" | ");
        }
      }
    }

    return details.join(" | ") || "no active rotation target";
  } finally {
    localRelay.setRotating(false);
  }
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
  if (serverManager.authToken) {
    return `Basic ${Buffer.from(`opencode:${serverManager.authToken}`).toString("base64")}`;
  }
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

async function resolveTargetSessionAndModel(triggerLine, port, auth) {
  let sessionId = String(triggerLine || "").match(/sessionID=(ses_[^\s"']+)/)?.[1] || "";
  let sessionObj = null;
  if (!sessionId) {
    try {
      const sRes = await fetch(`http://127.0.0.1:${port}/api/session?limit=1`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(4000),
      });
      if (sRes.ok) {
        const sJson = await sRes.json();
        sessionObj = sJson?.data?.[0] || null;
        sessionId = sessionObj?.id || "";
      }
    } catch {
      return { sessionId: "", sessionObj: null, modelLabel: "current-model" };
    }
  }
  if (!sessionId) return { sessionId: "", sessionObj: null, modelLabel: "current-model" };

  if (!sessionObj) {
    try {
      const sRes = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(4000),
      });
      if (sRes.ok) {
        const sJson = await sRes.json();
        sessionObj = sJson?.data || null;
      }
    } catch {
      // ignore
    }
  }

  let model = sessionObj?.model || null;
  if (!model) {
    try {
      const mRes = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/message?limit=8`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(4000),
      });
      if (mRes.ok) {
        const mJson = await mRes.json();
        const msgs = Array.isArray(mJson?.items) ? mJson.items : Array.isArray(mJson?.data) ? mJson.data : [];
        const withModel = msgs.find((m) => m?.model?.providerID && (m?.model?.id || m?.model?.modelID));
        if (withModel) model = withModel.model;
      }
    } catch {
      // ignore
    }
  }
  const modelId = model ? (model.id || model.modelID || "") : "";
  const modelLabel = model?.providerID && modelId ? `${model.providerID}/${modelId}` : "current-model";
  return { sessionId, sessionObj, model, modelLabel };
}

async function continueSessionAfterRotate(triggerLine, explicitSessionId = "") {
  const port = Number(settings.port) || 28900;
  const auth = readServerBasicAuthHeader();
  if (!auth) return { sessionId: "", ok: false };

  let sessionId = String(explicitSessionId || "").trim();
  let sessionObj = null;
  let modelLabel = "current";
  if (!sessionId) {
    const resolved = await resolveTargetSessionAndModel(triggerLine, port, auth);
    sessionId = resolved.sessionId;
    sessionObj = resolved.sessionObj;
    modelLabel = resolved.modelLabel;
  }
  if (!sessionId) return { sessionId: "", ok: false };

  if (!sessionRecovery) {
    const headers = { Authorization: auth, "Content-Type": "application/json" };
    try {
      const pRes = await fetch(`http://127.0.0.1:${port}/api/session/${encodeURIComponent(sessionId)}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "tiep tuc" }),
        signal: AbortSignal.timeout(8000),
      });
      pushLog(`[auto-rotate] auto-continued session ${sessionId} (${modelLabel}) -> HTTP ${pRes.status}`);
      return { sessionId, sessionObj, ok: pRes.ok };
    } catch (err) {
      pushLog(`[auto-rotate] auto-continue failed: ${err?.message || err}`);
      return { sessionId, sessionObj, ok: false };
    }
  }

  const res = await sessionRecovery.resumeSession(sessionId);
  if (res.ok) {
    pushLog(`[auto-rotate] auto-continued session ${sessionId} (${modelLabel}) via ${res.mode} -> HTTP ${res.status}`);
    return { sessionId, sessionObj, ok: true };
  }
  pushLog(`[auto-rotate] auto-continue failed on ${sessionId}: ${res.reason || "unknown"}`);
  return { sessionId, sessionObj, ok: false };
}

function getSessionCapEntry(sessionId) {
  if (!sessionId) return null;
  const progressBefore = getSessionProgressState(OPENCODE_DB_PATH, sessionId);
  const limitEntry = sessionImmediateLimitMap.get(sessionId) || {
    lastNonErrorId: progressBefore?.latestNonErrorAssistantId || "",
    consecutiveVerifiedCaps: 0,
    lastAttemptAt: 0,
  };
  const curNonErr = progressBefore?.latestNonErrorAssistantId || "";
  if (curNonErr && curNonErr !== limitEntry.lastNonErrorId) {
    limitEntry.lastNonErrorId = curNonErr;
    limitEntry.consecutiveVerifiedCaps = 0;
  }
  if (limitEntry.lastAttemptAt && Date.now() - limitEntry.lastAttemptAt > 90 * 1000) {
    limitEntry.consecutiveVerifiedCaps = 0;
  }
  sessionImmediateLimitMap.set(sessionId, limitEntry);
  return { limitEntry, progressBefore };
}

async function drainPendingSessionsAfterRotate(triggerLine, incomingSid, isStartupCheck, quotaRefusal) {
  if (isStartupCheck) return;
  const pendingIds = sessionRecovery ? sessionRecovery.pendingTakeAll() : [];
  if (incomingSid && !pendingIds.includes(incomingSid)) {
    pendingIds.push(incomingSid);
  }
  const activeNow = sessionRecovery ? await sessionRecovery.fetchActiveSessionIds() : [];
  for (const sid of pendingIds) {
    if (!sid) continue;
    if (activeNow.includes(sid)) {
      pushLog(`[auto-rotate] session ${sid} already active on new IP; skipping duplicate resume.`);
      continue;
    }
    const capState = quotaRefusal ? getSessionCapEntry(sid) : null;
    if (
      quotaRefusal &&
      capState &&
      capState.limitEntry.consecutiveVerifiedCaps >= MAX_IMMEDIATE_CLEAN_IP_RETRIES
    ) {
      pushLog(
        `[auto-rotate] session ${sid} hit quota across ${capState.limitEntry.consecutiveVerifiedCaps} consecutive clean IPs with no progress (upstream session cap or context limit); paused auto-retry while staying in ${sid}.`
      );
      continue;
    }
    const contRes = await continueSessionAfterRotate(triggerLine, sid);
    if (!contRes.ok) {
      if (sessionRecovery) sessionRecovery.pendingInsert(sid);
      continue;
    }
    if (quotaRefusal && lastRotationVerifiedClean) {
      const st = sessionImmediateLimitMap.get(sid) || {
        lastNonErrorId: capState?.progressBefore?.latestNonErrorAssistantId || "",
        consecutiveVerifiedCaps: 0,
        lastAttemptAt: 0,
      };
      st.consecutiveVerifiedCaps += 1;
      st.lastAttemptAt = Date.now();
      sessionImmediateLimitMap.set(sid, st);
    }
  }
}

let pendingLimitTrigger = null;

async function handleAutoRotateOnLimit(triggerLine) {
  if (!rateLimitGuard.canTrigger()) {
    const lineStr = String(triggerLine || "");
    if (lineStr && !lineStr.includes("pending-queue-drain")) {
      pendingLimitTrigger = { line: lineStr, ts: Date.now() };
    }
    return;
  }
  pendingLimitTrigger = null;
  rateLimitGuard.markStart();
  if (retryRotateTimer) {
    clearTimeout(retryRotateTimer);
    retryRotateTimer = null;
  }
  let hasDeferredPending = false;
  try {
    const isStartupCheck = String(triggerLine || "").startsWith("[startup]");
    const quotaRefusal = isQuotaRefusalLine(triggerLine);
    pushLog(`[auto-rotate] limit detected: ${triggerLine}`);

    const port = Number(settings.port) || 28900;
    const auth = readServerBasicAuthHeader();
    let incomingSid = extractSessionIdFromLog(triggerLine);
    if (!incomingSid && !isStartupCheck && auth) {
      const resolved = await resolveTargetSessionAndModel(triggerLine, port, auth);
      incomingSid = resolved.sessionId;
    }
    if (!isStartupCheck && incomingSid && sessionRecovery) {
      sessionRecovery.pendingInsert(incomingSid);
    }

    const capCheck = incomingSid && !isStartupCheck && quotaRefusal
      ? getSessionCapEntry(incomingSid)
      : null;
    if (
      capCheck &&
      capCheck.limitEntry.consecutiveVerifiedCaps >= MAX_IMMEDIATE_CLEAN_IP_RETRIES &&
      (!sessionRecovery || sessionRecovery.pendingSize() <= 1)
    ) {
      if (sessionRecovery) sessionRecovery.pendingTakeAll();
      pushLog(
        `[auto-rotate] session ${incomingSid} hit quota across ${capCheck.limitEntry.consecutiveVerifiedCaps} consecutive clean IPs with no progress (consecutive verified-IP quota refusals); paused auto-retry while staying in ${incomingSid}.`
      );
      return;
    }

    if (!isStartupCheck && sessionRecovery) {
      await sessionRecovery.waitForOtherActiveSessions({
        maxWaitMs: 12000,
        shouldAbort: () => appQuitting,
      });
    }

    if (!isStartupCheck && activeBuiltInWarpUrl && rotator.proxies.includes(activeBuiltInWarpUrl)) {
      proxyBurnedUntilMap.set(activeBuiltInWarpUrl, Date.now() + PROXY_BURN_COOLDOWN_MS);
      persistRouteHealth();
    }

    if (!isStartupCheck && activeUrnetworkLocationId) {
      const burnMs = activeUrnetworkLocationId === "best-available" ? 90 * 1000 : 8 * 60 * 1000;
      urnetwork.markLocationBurned(activeUrnetworkLocationId, burnMs);
    }

    const summary = await performRotationByStrategy();
    const rotated = Boolean(summary && summary !== "no active rotation target");
    if (!rotated) {
      pushLog(`[auto-rotate] rotation did not find a clean route (${summary}); retrying in 10s...`);
      if (settings.autoRotateOnLimit !== false && !appQuitting) {
        retryRotateTimer = setTimeout(() => {
          retryRotateTimer = null;
          if (!appQuitting && settings.autoRotateOnLimit !== false && rateLimitGuard.canTrigger()) {
            void handleAutoRotateOnLimit(triggerLine);
          }
        }, 10000);
      }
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
    await drainPendingSessionsAfterRotate(triggerLine, incomingSid, isStartupCheck, quotaRefusal);
    lastRotationCompletedAt = Date.now();
    hasDeferredPending = Boolean(
      !appQuitting &&
      settings.autoRotateOnLimit !== false &&
      sessionRecovery &&
      sessionRecovery.pendingSize() > 0 &&
      lastRotationVerifiedClean
    );
    setTimeout(() => void prewarmStandbyProxy(), 1200);
    void (async () => {
      try {
        const ipRes = await refreshAndBroadcastIp();
        if (ipRes.ok) pushLog(`[auto-rotate] current IP: ${ipRes.ip}`);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("studio:autoRotated", {
            summary,
            ip: ipRes.ip || null,
            at: new Date().toISOString(),
          });
        }
      } catch {}
    })();
  } finally {
    rateLimitGuard.markEnd();
    const queuedTrigger =
      pendingLimitTrigger && pendingLimitTrigger.ts > lastRotationCompletedAt
        ? pendingLimitTrigger.line
        : "";
    pendingLimitTrigger = null;
    if ((hasDeferredPending || queuedTrigger) && !retryRotateTimer) {
      const nextLine = queuedTrigger || "[auto-rotate] pending-queue-drain";
      retryRotateTimer = setTimeout(() => {
        retryRotateTimer = null;
        if (!appQuitting && settings.autoRotateOnLimit !== false && rateLimitGuard.canTrigger()) {
          void handleAutoRotateOnLimit(nextLine);
        }
      }, 900);
    }
  }
}

let serverEverRan = false;
let lastServerAutoRecoverAt = 0;
let serverRecoverTimer = null;

const serverManager = new OpenCodeServerManager({
  onStatus: (status) => {
    if (status?.status === "running") {
      serverEverRan = true;
      if (sessionRecovery && !appQuitting) {
        sessionRecovery.start();
      }
    } else if (
      status?.status === "error" &&
      !appQuitting &&
      (serverEverRan || String(status?.lastError || "") === "Exited with code 0") &&
      Date.now() - lastServerAutoRecoverAt > 8000 &&
      !serverRecoverTimer
    ) {
      lastServerAutoRecoverAt = Date.now();
      pushLog(`[studio] server interrupted (${status.lastError || "error"}); auto-recovering...`);
      serverRecoverTimer = setTimeout(() => {
        serverRecoverTimer = null;
        if (!appQuitting) {
          void serverManager.start({
            port: settings.port,
            cliPathOverride: settings.cliPathOverride,
            proxyRotator: getEffectiveProxyRotator(),
          });
        }
      }, 600);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("studio:serverStatus", status);
    }
  },
  onLog: pushLog,
});

sessionRecovery = new SessionRecoveryCoordinator({
  getEndpoint: () => {
    const auth = readServerBasicAuthHeader();
    if (!auth) return null;
    const port = serverManager.port || Number(settings.port) || 28900;
    return { baseUrl: `http://127.0.0.1:${port}`, headers: { Authorization: auth } };
  },
  log: (line) => pushLog(line),
  onLimitFailed: (info) => {
    if (settings.autoRotateOnLimit === false || appQuitting) return;
    if (info.sessionID) {
      pushLog(`[auto-rotate] SSE limit detected (${info.type}) on ${info.sessionID}`);
    }
    void handleAutoRotateOnLimit(
      `[sse:${info.type}] sessionID=${info.sessionID || ""} ${info.message || ""}`
    );
  },
  onRetryScheduled: (info) => {
    if (settings.autoRotateOnLimit === false || appQuitting) return;
    if (!rateLimitGuard.inFlight && rateLimitGuard.canTrigger()) {
      pushLog(`[auto-rotate] SSE retry scheduled (${info.sessionID || "unknown"}) -> rotating IP cleanly`);
      void handleAutoRotateOnLimit(
        `[sse:session.retry.scheduled] sessionID=${info.sessionID || ""} ${info.message || ""}`
      );
    }
  },
});

function broadcastProxyState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("studio:proxyState", rotator.getState());
  }
}

async function refreshAndBroadcastIp() {
  const res = !activeBuiltInWarpUrl && !localRelay.allowDirect
    ? { ok: false, ip: null, error: "waiting-clean-route" }
    : await checkPublicIp(activeRelayUrl);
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
  if (!fs.existsSync(icoPath)) return;

  const appRoot = app.getAppPath();
  const exePath = process.execPath;
  const isSourceElectron = /[\\/]electron\.exe$/i.test(exePath);
  const startMenuDir = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs");
  const targets = [
    path.join(os.homedir(), "Desktop", "OpenCode.lnk"),
    ...(fs.existsSync(startMenuDir) ? [path.join(startMenuDir, "OpenCode.lnk")] : []),
  ];

  const { execFile } = require("node:child_process");
  const esc = (s) => String(s || "").replace(/'/g, "''");
  const commands = ["$sh = New-Object -ComObject WScript.Shell;"];
  for (const lnkPath of targets) {
    commands.push(
      `$p = '${esc(lnkPath)}';`,
      "$exists = Test-Path -LiteralPath $p;",
      "$lnk = $sh.CreateShortcut($p);",
      `$curTarget = [string]$lnk.TargetPath;`,
      `$curArgs = [string]$lnk.Arguments;`,
      `$curIcon = ($lnk.IconLocation -split ',')[0].Trim();`,
      "$changed = $false;",
      isSourceElectron
        ? `if (-not $exists -or -not (Test-Path -LiteralPath $curTarget) -or $curTarget -match 'OpenCode Rune|OpenCode-Infinite') { $lnk.TargetPath = '${esc(exePath)}'; $lnk.Arguments = '.'; $lnk.WorkingDirectory = '${esc(appRoot)}'; $changed = $true; }`
        : `if (-not $exists) { $lnk.TargetPath = '${esc(exePath)}'; $lnk.WorkingDirectory = '${esc(path.dirname(exePath))}'; $changed = $true; }`,
      `if (-not $curIcon -or $curIcon -match 'electron\\.exe' -or -not (Test-Path -LiteralPath $curIcon)) { $lnk.IconLocation = '${esc(icoPath)},0'; $changed = $true; }`,
      "if ($changed) { $lnk.Save(); }"
    );
  }
  execFile("powershell.exe", ["-NoProfile", "-Command", commands.join(" ")], { windowsHide: true }, () => {});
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
      authUrl: buildServerAuthUrl(`http://127.0.0.1:${serverManager.port}`, serverManager.authToken),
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
    settings = writeStudioSettings({ ...readStudioSettings(), ...settings, proxiesRaw: readStudioSettings().proxiesRaw ?? settings.proxiesRaw, videoTime: t });
  }
  ev.returnValue = true;
});

ipcMain.handle("studio:saveSettings", async (_ev, next) => {
  const patch = next && typeof next === "object" ? { ...next } : {};
  if (Object.prototype.hasOwnProperty.call(patch, "proxiesRaw") && typeof patch.proxiesRaw === "string" && patch.proxiesRaw.trim()) {
    patch.proxiesRaw = await autoDetectProxyList(patch.proxiesRaw, 4500);
  }
  const mergedResult = mergeStudioSettings(settings, patch);
  settings = writeStudioSettings(mergedResult.settings);
  if (mergedResult.hasProxiesUpdate) {
    rotator.setProxies(mergedResult.parsed.valid);
    proxyBurnedUntilMap.clear();
    persistRouteHealth();
  }
  rotator.setEnabled(settings.proxyEnabled);
  rotator.setMode(settings.rotationMode);
  if (
    Object.prototype.hasOwnProperty.call(patch, "autoRotateSeconds")
    || Object.prototype.hasOwnProperty.call(patch, "autoRotateStrategy")
  ) {
    configureAutoRotateTimer();
  }
  broadcastProxyState();
  return {
    settings,
    proxyState: rotator.getState(),
    invalidProxies: mergedResult.hasProxiesUpdate ? mergedResult.parsed.invalid : [],
  };
});

ipcMain.handle("studio:rotateProxy", async () => {
  proxyBurnedUntilMap.clear();
  sessionImmediateLimitMap.clear();
  warpCooldownUntil = 0;
  persistRouteHealth();
  const summary = await performRotationByStrategy();
  pushLog(`[rotator] manual rotation: ${summary}`);
  const usingRelay = Boolean(activeRelayUrl);
  if (!usingRelay) {
    await serverManager.start({
      port: settings.port,
      cliPathOverride: settings.cliPathOverride,
      proxyRotator: getEffectiveProxyRotator(),
      forceRestart: true,
    });
  }
  if (sessionRecovery && sessionRecovery.pendingSize() > 0 && lastRotationVerifiedClean) {
    await drainPendingSessionsAfterRotate("[manual-rotate]", "", false, false);
  }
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

  cachedStartupStream = null;
  settings = writeStudioSettings({
    ...settings,
    videoPathOverride: "",
    youtubeVideoId: videoId,
    videoTime: 0,
    videoEnabled: true,
    lastYoutubeUrl: url,
    cachedStream: null,
  });

  const resolved = await resolveYouTubeStreamUrls(`https://www.youtube.com/watch?v=${videoId}`);
  if (resolved.ok) {
    cachedStartupStream = { videoUrl: resolved.videoUrl, audioUrl: resolved.audioUrl };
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
  sessionImmediateLimitMap.clear();
  proxyBurnedUntilMap.clear();
  warpCooldownUntil = 0;
  persistRouteHealth();
  try {
    fs.rmSync(path.join(PROFILE_ROOT, "session-handoffs.json"), { force: true });
  } catch {
    // Ignore missing alias file.
  }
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
    const strategyOnBoot = settings.autoRotateStrategy || "warp";
    const lockDirectOnBoot = settings.autoRotateOnLimit !== false && (
      (settings.proxyEnabled && rotator.proxies.length > 0)
      || Boolean(settings.proxyXoayKey)
      || strategyOnBoot !== "proxy"
    );
    localRelay.setAllowDirect(!lockDirectOnBoot);
    localRelay.setUpstream("");
    if (settings.proxyEnabled && rotator.proxies.length > 0) {
      const nowMs = Date.now();
      const total = rotator.proxies.length;
      const startIdx = Math.max(0, rotator.index);
      let firstProxy = "";
      for (let i = 0; i < total; i++) {
        const cand = rotator.proxies[(startIdx + i) % total];
        if (cand && (nowMs >= (proxyBurnedUntilMap.get(cand) || 0) || strategyOnBoot === "proxy")) {
          firstProxy = cand;
          break;
        }
      }
      if (firstProxy) {
        localRelay.setRotating(true);
        void (async () => {
          let handedOffToRotate = false;
          try {
            const cliPath = resolveOpenCodeCliPath(settings.cliPathOverride);
            const gate = await verifyProxyForOpenCode(firstProxy, 5000);
            const cliRes = gate.ok ? await probeOpencodeCliQuota(firstProxy, cliPath, 10000) : { ok: false, reason: gate.reason };
            if (appQuitting) return;
            if (cliRes.ok) {
              proxyBurnedUntilMap.delete(firstProxy);
              persistRouteHealth();
              rotator.index = Math.max(0, rotator.proxies.indexOf(firstProxy));
              activeBuiltInWarpUrl = firstProxy;
              localRelay.setUpstream(firstProxy);
              pushLog(`[proxy] startup verified -> ${maskProxyUrl(firstProxy)}`);
              return;
            }
            proxyBurnedUntilMap.set(firstProxy, Date.now() + PROXY_BURN_COOLDOWN_MS);
            persistRouteHealth();
            pushLog(`[proxy] startup proxy quota/health check failed (${cliRes.reason}) -> rotating to clean route...`);
            if (settings.autoRotateOnLimit && rateLimitGuard.canTrigger()) {
              handedOffToRotate = true;
              void handleAutoRotateOnLimit(`[startup] proxy-${cliRes.reason}`);
            }
          } finally {
            if (!handedOffToRotate && !rateLimitGuard.inFlight) {
              localRelay.setRotating(false);
            }
          }
        })();
      } else if (settings.autoRotateOnLimit !== false && strategyOnBoot !== "proxy") {
        localRelay.setRotating(true);
        pushLog("[proxy] custom proxies in cooldown -> rotating to free clean route...");
        if (rateLimitGuard.canTrigger()) {
          void handleAutoRotateOnLimit("[startup] custom-proxies-cooldown");
        }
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
    } else if (lockDirectOnBoot && rateLimitGuard.canTrigger()) {
      localRelay.setRotating(true);
      void handleAutoRotateOnLimit("[startup] initial-clean-route");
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
  if (sessionRecovery && !appQuitting) {
    sessionRecovery.start();
  }
  if (!settings.proxyXoayKey) {
    publicProxyPool.startBackgroundHarvester(4);
    setTimeout(() => void prewarmStandbyProxy(), 3500);
    standbyRefreshTimer = setInterval(() => {
      if (!appQuitting && !rateLimitGuard.inFlight && settings.autoRotateOnLimit !== false && !settings.proxyXoayKey) {
        void prewarmStandbyProxy();
      }
    }, 150000);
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
  if (serverRecoverTimer) {
    clearTimeout(serverRecoverTimer);
    serverRecoverTimer = null;
  }
  if (sessionRecovery) sessionRecovery.stop();
  publicProxyPool.stopBackgroundHarvester();
  if (autoRotateTimer) {
    clearInterval(autoRotateTimer);
    autoRotateTimer = null;
  }
  if (tokenStatsTimer) {
    clearInterval(tokenStatsTimer);
    tokenStatsTimer = null;
  }
  if (standbyRefreshTimer) {
    clearInterval(standbyRefreshTimer);
    standbyRefreshTimer = null;
  }
  if (retryRotateTimer) {
    clearTimeout(retryRotateTimer);
    retryRotateTimer = null;
  }
  standbyProxy = null;
  if (activeUrnetworkJwt && activeUrnetworkClientId) {
    void urnetwork.releaseClient(activeUrnetworkJwt, activeUrnetworkClientId);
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
