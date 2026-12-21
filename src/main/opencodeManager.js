const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  ACTIVE_AGENTS_PATH,
  DATA_HOME,
  OPENCODE_CONFIG_DIR,
  PROFILE_ROOT,
  STATE_HOME,
  ensureServiceAuth,
  getIsolatedXdgEnv,
} = require("./profileManager");
const { ensureEgressPlugin, disableEgressPlugin } = require("./egressPlugin");

const WARM_META_PATH = path.join(STATE_HOME, "opencode", "warm-meta.json");
const STATE_SERVICE_JSON_PATH = path.join(STATE_HOME, "opencode", "service.json");
const OPENCODE_LOG_PATH = path.join(DATA_HOME, "opencode", "log", "opencode.log");
const EGRESS_EPOCH_PATH = path.join(PROFILE_ROOT, "egress-epoch");

function isForeignInfiniteCliDir(name = "") {
  return /\brune\b/i.test(String(name || ""));
}

function resolveOpenCodeCliPath(overridePath = "") {
  if (overridePath && fs.existsSync(overridePath)) {
    return overridePath;
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const programsDir = path.join(localAppData, "Programs");
  const candidates = [
    process.env.OPENCODE_CLI_PATH,
    path.join(programsDir, "OpenCode-Infinite", "opencode-cli.exe"),
    path.join(programsDir, "OpenCode-Official", "opencode-cli.exe"),
    path.join(programsDir, "OpenCode", "opencode-cli.exe"),
    path.join(programsDir, "OpenCode", "resources", "opencode-cli.exe"),
    path.join(programsDir, "ai.opencode.desktop", "resources", "opencode-cli.exe"),
    path.join(os.homedir(), ".local", "bin", "opencode.exe"),
    path.join(os.homedir(), ".local", "bin", "opencode.cmd"),
    path.join(appData, "npm", "opencode.cmd"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  try {
    for (const entry of fs.readdirSync(programsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || isForeignInfiniteCliDir(entry.name)) continue;
      for (const sub of [
        path.join(programsDir, entry.name, "opencode-cli.exe"),
        path.join(programsDir, entry.name, "resources", "opencode-cli.exe"),
      ]) {
        if (fs.existsSync(sub)) return sub;
      }
    }
  } catch {
    // Ignore missing Programs directory
  }

  return "opencode";
}

function buildBasicAuthHeader(password) {
  if (!password) return {};
  return {
    Authorization: "Basic " + Buffer.from(`opencode:${password}`, "utf8").toString("base64"),
  };
}

/** Build an auto-auth URL compatible with ?auth_token (v2.66+) and #token (v2.6.4-), plus optional ?session= deep-link. */
function buildServerAuthUrl(baseUrl, authToken, sessionId = "") {
  const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
  const sid = String(sessionId || "").trim();
  const params = [];
  if (authToken) {
    const encodedAuthToken = Buffer.from(`opencode:${authToken}`, "utf8").toString("base64url");
    params.push(`auth_token=${encodeURIComponent(encodedAuthToken)}`);
  }
  if (sid) {
    params.push(`session=${encodeURIComponent(sid)}`);
  }
  if (params.length === 0 && !authToken) return cleanBase;
  const qs = params.length > 0 ? `/?${params.join("&")}` : "";
  const hash = authToken ? `#token=${encodeURIComponent(authToken)}` : "";
  return `${cleanBase}${qs}${hash}`;
}

async function probeApiInfo(port, password, timeoutMs = 600) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/info`, {
      headers: buildBasicAuthHeader(password),
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, status: res.status, pid: null };
    const data = await res.json();
    return { ok: true, status: 200, pid: Number(data && data.pid) || null };
  } catch {
    return { ok: false, status: 0, pid: null };
  } finally {
    clearTimeout(timer);
  }
}

async function waitForApiReady(port, password, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await probeApiInfo(port, password, 600);
    if (probe.ok) return probe;
    await new Promise((r) => setTimeout(r, 35));
  }
  return { ok: false, status: 0, pid: null };
}

function readWarmMeta() {
  try {
    return JSON.parse(fs.readFileSync(WARM_META_PATH, "utf8"));
  } catch {
    return null;
  }
}

function writeWarmMeta(meta) {
  try {
    fs.mkdirSync(path.dirname(WARM_META_PATH), { recursive: true });
    fs.writeFileSync(WARM_META_PATH, JSON.stringify(meta, null, 2) + "\n", "utf8");
  } catch {
    // Non-fatal metadata write.
  }
}

function killPidTree(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return Promise.resolve();
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill", ["/PID", String(num), "/T", "/F"], { windowsHide: true }, () => resolve());
    });
  }
  try {
    process.kill(num, "SIGTERM");
  } catch {
    // ignore
  }
  return Promise.resolve();
}

class OpenCodeServerManager {
  constructor({ onStatus, onLog }) {
    this.onStatus = onStatus || (() => {});
    this.onLog = onLog || (() => {});
    this.child = null;
    this.warmPid = null;
    this.logTailTimer = null;
    this.logOffset = 0;
    this.status = "stopped";
    this.port = 28900;
    this.authToken = "";
    this.cliPath = "";
    this.lastError = null;
    this._lifecycleQueue = Promise.resolve();
  }

  _enqueueLifecycle(fn) {
    const next = this._lifecycleQueue.then(fn, fn);
    this._lifecycleQueue = next.catch(() => {});
    return next;
  }

  emitStatus() {
    const baseUrl = `http://127.0.0.1:${this.port}`;
    this.onStatus({
      status: this.status,
      port: this.port,
      url: baseUrl,
      authUrl: buildServerAuthUrl(baseUrl, this.authToken),
      cliPath: this.cliPath,
      lastError: this.lastError,
    });
  }

  log(line) {
    const trimmed = String(line || "").trimEnd();
    if (trimmed) {
      this.onLog(trimmed);
    }
  }

  startLogTailer() {
    this.stopLogTailer();
    try {
      this.logOffset = fs.existsSync(OPENCODE_LOG_PATH) ? fs.statSync(OPENCODE_LOG_PATH).size : 0;
    } catch {
      this.logOffset = 0;
    }
    this.logTailTimer = setInterval(() => {
      try {
        if (!fs.existsSync(OPENCODE_LOG_PATH)) return;
        const size = fs.statSync(OPENCODE_LOG_PATH).size;
        if (size < this.logOffset) {
          this.logOffset = size;
          return;
        }
        if (size === this.logOffset) return;
        const len = Math.min(size - this.logOffset, 256 * 1024);
        const startPos = size - len;
        const fd = fs.openSync(OPENCODE_LOG_PATH, "r");
        let buf;
        try {
          buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, startPos);
        } finally {
          fs.closeSync(fd);
        }
        this.logOffset = size;
        for (const line of buf.toString("utf8").split(/\r?\n/)) {
          this.log(line);
        }
      } catch {
        // Ignore transient log read errors.
      }
    }, 250);
  }

  stopLogTailer() {
    if (this.logTailTimer) {
      clearInterval(this.logTailTimer);
      this.logTailTimer = null;
    }
  }

  async prewarmAgentsLocation() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      await fetch(
        `http://127.0.0.1:${this.port}/api/location?location%5Bdirectory%5D=${encodeURIComponent(os.homedir())}`,
        {
          headers: buildBasicAuthHeader(this.authToken),
          signal: controller.signal,
        }
      );
    } catch {
      // Non-fatal prewarm.
    } finally {
      clearTimeout(timer);
    }
  }

  async reloadInstructions() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const res = await fetch(`http://127.0.0.1:${this.port}/api/location/reload`, {
        method: "POST",
        headers: {
          ...buildBasicAuthHeader(this.authToken),
          "Content-Type": "application/json",
        },
        body: "{}",
        signal: controller.signal,
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  start(opts) {
    return this._enqueueLifecycle(() => this._startInternal(opts));
  }

  async _startInternal({ port, cliPathOverride, proxyRotator, forceRestart = false }) {
    this.port = Number(port) || 28900;
    this.authToken = ensureServiceAuth(this.port);
    this.cliPath = resolveOpenCodeCliPath(cliPathOverride);
    this.lastError = null;

    const baseEnv = getIsolatedXdgEnv(process.env);
    const proxiedEnv = proxyRotator ? proxyRotator.buildEnv(baseEnv) : baseEnv;
    const activeProxyUrl = String(proxiedEnv.ALL_PROXY || proxiedEnv.HTTPS_PROXY || proxiedEnv.HTTP_PROXY || "").trim();
    const agentsIsolated = fs.existsSync(ACTIVE_AGENTS_PATH);

    const isInfiniteCli = /OpenCode-Infinite/i.test(String(this.cliPath || ""));

    if (!forceRestart) {
      const probe = await probeApiInfo(this.port, this.authToken, 650);
      const meta = readWarmMeta();
      const metaMatches =
        meta &&
        Boolean(meta.egressPlugin) === !isInfiniteCli &&
        !/^socks/i.test(String(meta.proxyUrl || "")) &&
        Number(meta.port) === this.port &&
        Boolean(meta.agentsIsolated) === agentsIsolated &&
        String(meta.proxyUrl || "") === activeProxyUrl &&
        String(meta.cliPath || "") === String(this.cliPath || "");

      if (probe.ok && metaMatches) {
        this.warmPid = probe.pid;
        this.startLogTailer();
        this.status = "running";
        this.emitStatus();
        void this.reloadInstructions();
        return true;
      }
    }

    await this._stopInternal(true);

    this.status = "starting";
    this.emitStatus();

    try {
      if (isInfiniteCli) {
        disableEgressPlugin(OPENCODE_CONFIG_DIR);
      } else {
        ensureEgressPlugin(OPENCODE_CONFIG_DIR);
      }
    } catch (err) {
      this.log(`[studio] egress plugin setup warning: ${err.message}`);
    }

    const env = {
      ...proxiedEnv,
      OPENCODE_CONFIG_DIR,
      OPENCODE_EGRESS_EPOCH_FILE: EGRESS_EPOCH_PATH,
      OPENCODE_SERVER_PASSWORD: this.authToken,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
    };
    if (agentsIsolated) {
      env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
      env.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
    }

    const args = ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(this.port)];
    const useShell = this.cliPath.toLowerCase().endsWith(".cmd") || this.cliPath === "opencode";
    this.log(`[studio] starting: ${this.cliPath} ${args.join(" ")} (agentsIsolated=${agentsIsolated})`);

    let child;
    try {
      child = spawn(this.cliPath, args, {
        cwd: os.homedir(),
        env,
        shell: useShell,
        detached: !useShell,
        stdio: "ignore",
        windowsHide: true,
      });
      if (!useShell) {
        child.unref();
      }
    } catch (err) {
      this.status = "error";
      this.lastError = err.message;
      this.log(`[studio] spawn failed: ${err.message}`);
      this.emitStatus();
      return false;
    }

    this.child = child;

    child.on("error", (err) => {
      if (this.child !== child) return;
      this.lastError = err.message;
      this.status = "error";
      this.log(`[studio] process error: ${err.message}`);
      this.emitStatus();
    });

    child.on("exit", (code, signal) => {
      const wasExpected = this.status === "stopping" || this.status === "stopped";
      const isCurrent = this.child === child;
      if (isCurrent) {
        this.child = null;
      }
      if (!isCurrent) return;
      if (!wasExpected) {
        if (code === 0 && this.status === "starting") {
          this.log("[studio] launcher exited with code 0 while starting; waiting for API readiness...");
          return;
        }
        this.status = "error";
        this.lastError = `Exited with code ${code ?? signal}`;
        this.log(`[studio] process exited unexpectedly (${this.lastError})`);
        this.emitStatus();
      }
    });

    const ready = await waitForApiReady(this.port, this.authToken, 15000);
    if (ready.ok) {
      try {
        const svc = JSON.parse(fs.readFileSync(STATE_SERVICE_JSON_PATH, "utf8"));
        if (svc && typeof svc.password === "string" && svc.password.trim()) {
          this.authToken = svc.password.trim();
        }
      } catch {
        // Keep pre-generated service token if state/service.json is unavailable.
      }
      this.warmPid = ready.pid || child.pid || null;
      writeWarmMeta({
        pid: this.warmPid,
        port: this.port,
        cliPath: this.cliPath,
        egressPlugin: !isInfiniteCli,
        agentsIsolated,
        proxyUrl: activeProxyUrl,
      });
      await this.prewarmAgentsLocation();
      this.startLogTailer();
      this.status = "running";
      this.emitStatus();
      return true;
    }

    if (this.status === "starting") {
      this.status = "error";
      this.lastError = `Port ${this.port} did not become ready in time`;
      this.emitStatus();
    }
    return false;
  }

  detachForQuit() {
    this.stopLogTailer();
    this.child = null;
  }

  stop(killWarm = true) {
    return this._enqueueLifecycle(() => this._stopInternal(killWarm));
  }

  async _stopInternal(killWarm = true) {
    this.stopLogTailer();
    const pidsToKill = new Set();

    if (this.child && this.child.pid) {
      pidsToKill.add(this.child.pid);
    }
    if (killWarm) {
      if (this.warmPid) pidsToKill.add(this.warmPid);
      const meta = readWarmMeta();
      if (meta && meta.pid) pidsToKill.add(meta.pid);
      try {
        const svc = JSON.parse(fs.readFileSync(STATE_SERVICE_JSON_PATH, "utf8"));
        if (svc && svc.pid) pidsToKill.add(svc.pid);
      } catch {
        // ignore
      }
      const probe = await probeApiInfo(this.port, this.authToken, 350);
      if (probe.ok && probe.pid) pidsToKill.add(probe.pid);
    }

    if (pidsToKill.size === 0 && !this.child) {
      this.status = "stopped";
      this.emitStatus();
      return;
    }

    this.status = "stopping";
    this.emitStatus();
    this.child = null;
    this.warmPid = null;

    await Promise.all([...pidsToKill].map((pid) => killPidTree(pid)));
    const stopDeadline = Date.now() + 2000;
    while (Date.now() < stopDeadline) {
      const check = await probeApiInfo(this.port, this.authToken, 250);
      if (!check.ok) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    this.status = "stopped";
    this.emitStatus();
  }
}

module.exports = {
  OpenCodeServerManager,
  buildServerAuthUrl,
  resolveOpenCodeCliPath,
};
