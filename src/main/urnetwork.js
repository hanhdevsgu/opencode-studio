const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");
const { probeHttpProxyForOpenCode } = require("./publicProxyPool");

const UR_API_BASE = "https://api.bringyour.com";

/**
 * Build a Bun/curl-compatible HTTP proxy URL from URnetwork's proxy_config_result.
 * URnetwork expects `auth_token` as Basic username and `x` as password.
 */
function buildUrnetworkProxyUrl(proxyConfigResult) {
  if (!proxyConfigResult || !proxyConfigResult.http_proxy_url || !proxyConfigResult.auth_token) {
    return "";
  }
  try {
    const u = new URL(proxyConfigResult.http_proxy_url);
    if (u.protocol !== "http:") return "";
    u.username = String(proxyConfigResult.auth_token);
    u.password = "x";
    return u.toString();
  } catch {
    return "";
  }
}

/**
 * Filter and order stable URnetwork country locations, avoiding the last used location when possible.
 */
function selectUrnetworkLocations(locations, lastLocationId = "") {
  const list = Array.isArray(locations) ? locations : [];
  const eligible = list.filter(
    (loc) => loc && loc.location_id && loc.stable !== false && Number(loc.provider_count) >= 5
  );
  const pool = eligible.length > 0
    ? eligible
    : list.filter((loc) => loc && loc.location_id && Number(loc.provider_count) > 0);

  const others = pool.filter((loc) => loc.location_id !== lastLocationId);
  const candidates = others.length > 0 ? others : pool;

  const copy = candidates.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Verify that an HTTP proxy URL can establish an HTTPS CONNECT tunnel within timeoutMs.
 */
function probeHttpConnect(proxyUrl, targetHost = "opencode.ai:443", timeoutMs = 5000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      resolve(false);
      return;
    }

    const headers = { Host: targetHost };
    if (parsed.username || parsed.password) {
      const creds = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(creds).toString("base64")}`;
    }

    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    const req = http.request({
      host: parsed.hostname,
      port: Number(parsed.port || 80),
      method: "CONNECT",
      path: targetHost,
      headers,
      timeout: timeoutMs,
    });

    req.on("connect", (res, socket) => {
      if (socket) {
        socket.on("error", () => {});
        socket.destroy();
      }
      finish(res.statusCode === 200);
    });
    req.on("response", (res) => {
      res.resume();
      finish(false);
    });
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
    req.end();
  });
}

/**
 * Probe whether a proxy has unexhausted free-tier quota using opencode-cli --standalone.
 */
async function probeOpencodeCliQuota(proxyUrl, cliPath, timeoutMs = 12000) {
  if (!cliPath || !fs.existsSync(cliPath)) {
    return { ok: true, reason: "cli-probe-skipped" };
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oc-probe-"));
  let tempRelay = null;
  let effectiveProxy = proxyUrl;
  try {
    if (/^socks/i.test(String(proxyUrl || ""))) {
      tempRelay = new LocalProxyRelay(() => {});
      effectiveProxy = await tempRelay.start(0);
      tempRelay.setUpstream(proxyUrl);
    }
  } catch {
    if (tempRelay) tempRelay.stop();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    return { ok: false, reason: "probe-relay-failed" };
  }

  return new Promise((resolve) => {
    let settled = false;
    let outBuf = "";
    let errBuf = "";

    const child = spawn(
      cliPath,
      ["run", "--standalone", "Reply with just OK", "-m", "opencode/deepseek-v4.1-flash-free"],
      {
        cwd: tmpDir,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME: tmpDir,
          USERPROFILE: tmpDir,
          APPDATA: tmpDir,
          LOCALAPPDATA: tmpDir,
          XDG_DATA_HOME: tmpDir,
          XDG_CONFIG_HOME: tmpDir,
          XDG_STATE_HOME: tmpDir,
          XDG_CACHE_HOME: tmpDir,
          OPENCODE_DISABLE_MODELS_FETCH: "1",
          OPENCODE_DISABLE_PROJECT_CONFIG: "1",
          OPENCODE_DISABLE_AUTOUPDATE: "1",
          OPENCODE_DISABLE_CLAUDE_CODE: "1",
          HTTP_PROXY: effectiveProxy,
          HTTPS_PROXY: effectiveProxy,
          http_proxy: effectiveProxy,
          https_proxy: effectiveProxy,
          NO_PROXY: "127.0.0.1,localhost",
        },
      }
    );

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill errors
      }
      if (tempRelay) {
        try { tempRelay.stop(); } catch {}
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup failure
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, reason: "probe-timeout" });
    }, timeoutMs);

    const checkEarlyFail = () => {
      const combined = `${outBuf}\n${errBuf}`;
      if (/Free usage limit reached|FreeUsageLimitError|used today's free messages/i.test(combined)) {
        finish({ ok: false, reason: "429-limit" });
        return;
      }
      if (/ECONNREFUSED|connection was refused|unable to connect|retrying \(attempt [2-9]/i.test(combined)) {
        finish({ ok: false, reason: "proxy-connect-failed" });
      }
    };

    child.stdout.on("data", (chunk) => {
      outBuf += chunk.toString("utf8");
      checkEarlyFail();
      if (!settled && outBuf.trim().length >= 2 && !/Free usage limit|FreeUsageLimitError|Error:/i.test(outBuf)) {
        finish({ ok: true, reason: "verified-ok" });
      }
    });

    child.stderr.on("data", (chunk) => {
      errBuf += chunk.toString("utf8");
      checkEarlyFail();
    });

    child.on("error", (err) => {
      finish({ ok: false, reason: err?.message || "probe-spawn-error" });
    });

    child.on("close", (code) => {
      const combined = `${outBuf}\n${errBuf}`;
      if (/Free usage limit reached|FreeUsageLimitError|used today's free messages/i.test(combined)) {
        finish({ ok: false, reason: "429-limit" });
      } else if (code === 0 && outBuf.trim().length > 0) {
        finish({ ok: true, reason: "verified-ok" });
      } else {
        finish({ ok: false, reason: "probe-failed" });
      }
    });
  });
}

class UrnetworkManager {
  constructor({ profileRoot, onLog }) {
    this.profileRoot = profileRoot;
    this.onLog = typeof onLog === "function" ? onLog : () => {};
    this.statePath = path.join(profileRoot, "urnetwork.json");
    this.activeClientId = "";
    this.activeProxyUrl = "";
    this.activeJwt = "";
    this.lastLocationId = "";
    this.lastLocationName = "";
    this._cachedLocations = null;
    this._locationsFetchedAt = 0;
    this.burnedLocations = new Map();
  }

  isLocationBurned(locationKey) {
    const key = String(locationKey || "").trim();
    if (!key) return false;
    const exp = this.burnedLocations.get(key);
    if (!exp) return false;
    if (Date.now() >= exp) {
      this.burnedLocations.delete(key);
      return false;
    }
    return true;
  }

  markLocationBurned(locationKey, ttlMs = 8 * 60 * 1000) {
    const key = String(locationKey || "").trim();
    if (!key) return;
    this.burnedLocations.set(key, Date.now() + ttlMs);
  }

  readState() {
    try {
      if (!fs.existsSync(this.statePath)) return { accounts: [] };
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      if (Array.isArray(parsed?.accounts)) {
        return { accounts: parsed.accounts.filter((a) => a && a.by_jwt) };
      }
      if (parsed && parsed.by_jwt) {
        return { accounts: [parsed] };
      }
      return { accounts: [] };
    } catch {
      return { accounts: [] };
    }
  }

  saveState(state) {
    fs.mkdirSync(this.profileRoot, { recursive: true });
    const primary = state.accounts[0] || {};
    fs.writeFileSync(
      this.statePath,
      JSON.stringify({ ...primary, accounts: state.accounts }, null, 2),
      "utf8"
    );
  }

  async apiFetch(endpoint, { method = "GET", jwt = "", body = null, timeoutMs = 10000 } = {}) {
    const headers = {};
    if (jwt) headers.Authorization = `Bearer ${jwt}`;
    if (body !== null) headers["Content-Type"] = "application/json";

    const res = await fetch(`${UR_API_BASE}${endpoint}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, ok: res.ok, json, text };
  }

  async createGuestAccount() {
    const suffix = crypto.randomBytes(4).toString("hex");
    const res = await this.apiFetch("/auth/network-create", {
      method: "POST",
      body: {
        user_name: `oc_${suffix}`,
        network_name: `oc_${suffix}`,
        terms: true,
        guest_mode: true,
      },
    });
    const jwt = res.json?.network?.by_jwt;
    if (!res.ok || !jwt) {
      const msg = res.json?.error?.message || res.text || `HTTP ${res.status}`;
      throw new Error(`URnetwork account create failed: ${msg}`);
    }

    const record = {
      by_jwt: jwt,
      network_id: res.json.network.network_id || "",
      network_name: res.json.network.network_name || "",
      created_at: new Date().toISOString(),
      cooldownUntil: 0,
    };
    const state = this.readState();
    state.accounts.push(record);
    this.saveState(state);
    this.onLog(`[urnetwork] created guest account ${record.network_name}`);
    return record;
  }

  createGuestAccountViaProxy(proxyUrl) {
    return new Promise((resolve) => {
      if (!proxyUrl) {
        resolve(null);
        return;
      }
      const suffix = crypto.randomBytes(4).toString("hex");
      const payload = JSON.stringify({
        user_name: `oc_${suffix}`,
        network_name: `oc_${suffix}`,
        terms: true,
        guest_mode: true,
      });
      execFile(
        "curl.exe",
        [
          "-sS",
          "-m",
          "8",
          "--proxy",
          proxyUrl,
          "-H",
          "Content-Type: application/json",
          "-d",
          payload,
          `${UR_API_BASE}/auth/network-create`,
        ],
        { windowsHide: true },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(stdout);
            const jwt = parsed?.network?.by_jwt;
            if (!jwt) {
              resolve(null);
              return;
            }
            const record = {
              by_jwt: jwt,
              network_id: parsed.network.network_id || "",
              network_name: parsed.network.network_name || "",
              created_at: new Date().toISOString(),
              cooldownUntil: 0,
            };
            const state = this.readState();
            state.accounts.push(record);
            this.saveState(state);
            this.onLog(`[urnetwork] pooled guest account ${record.network_name} via proxy`);
            resolve(record);
          } catch {
            resolve(null);
          }
        }
      );
    });
  }

  async pickAvailableAccount(excludeJwts = new Set()) {
    const state = this.readState();
    const now = Date.now();
    const excluded = excludeJwts instanceof Set ? excludeJwts : new Set(excludeJwts || []);
    const ready = state.accounts.find(
      (a) => !excluded.has(a.by_jwt) && (!a.cooldownUntil || Number(a.cooldownUntil) <= now)
    );
    if (ready) return ready;

    if (state.accounts.length < 10) {
      try {
        return await this.createGuestAccount();
      } catch {
        // Fall through to least-excluded existing account
      }
    }
    return state.accounts.find((a) => !excluded.has(a.by_jwt)) || state.accounts[0] || null;
  }

  async ensureAccountPool(minAccounts = 3) {
    const state = this.readState();
    let count = state.accounts.length;
    while (count < minAccounts && count < 10) {
      try {
        await this.createGuestAccount();
        count += 1;
      } catch {
        break;
      }
    }
  }

  async releaseClient(jwt, clientId) {
    if (!jwt || !clientId) return;
    await this.removeClient(jwt, clientId);
    if (this.activeJwt === jwt && this.activeClientId === clientId) {
      this.activeClientId = "";
      this.activeProxyUrl = "";
    }
  }

  markAccountCooldown(jwt, ms = 62000) {
    const state = this.readState();
    const acc = state.accounts.find((a) => a.by_jwt === jwt);
    if (acc) {
      acc.cooldownUntil = Date.now() + ms;
      this.saveState(state);
    }
  }

  async getLocations(jwt) {
    const now = Date.now();
    if (this._cachedLocations && now - this._locationsFetchedAt < 5 * 60 * 1000) {
      return this._cachedLocations;
    }
    const res = await this.apiFetch("/network/provider-locations", { jwt });
    if (!res.ok || !Array.isArray(res.json?.locations)) {
      throw new Error(`URnetwork locations failed: ${res.json?.error?.message || res.status}`);
    }
    this._cachedLocations = res.json.locations;
    this._locationsFetchedAt = now;
    return this._cachedLocations;
  }

  async removeClient(jwt, clientId) {
    if (!jwt || !clientId) return;
    try {
      await this.apiFetch("/network/remove-client", {
        method: "POST",
        jwt,
        body: { client_id: clientId },
        timeoutMs: 6000,
      });
    } catch {
      // Best-effort cleanup
    }
  }

  async cleanupAllProxies(jwt) {
    try {
      const res = await this.apiFetch("/network/proxies", { jwt, timeoutMs: 8000 });
      const clients = Array.isArray(res.json?.clients) ? res.json.clients : [];
      for (const c of clients) {
        if (c && c.client_id) {
          await this.removeClient(jwt, c.client_id);
        }
      }
    } catch {
      // Ignore cleanup errors
    }
    if (this.activeJwt === jwt) {
      this.activeClientId = "";
      this.activeProxyUrl = "";
    }
  }

  async rotate({
    maxAttempts = 12,
    cliPath = "",
    skipBestAvailable = false,
    verifyCliQuota = false,
    excludeAccounts = [],
    excludeLocationIds = [],
    commitActive = true,
  } = {}) {
    try {
      const excludedSet = new Set(excludeAccounts || []);
      const excludeLocSet = new Set(excludeLocationIds || []);
      let account = await this.pickAvailableAccount(excludedSet);
      if (!account || !account.by_jwt) {
        return { ok: false, reason: "no URnetwork account available" };
      }
      let jwt = account.by_jwt;

      const locations = await this.getLocations(jwt);
      let candidates = selectUrnetworkLocations(locations, this.lastLocationId).filter(
        (loc) => !excludeLocSet.has(loc.location_id) && !this.isLocationBurned(loc.location_id)
      );
      if (candidates.length === 0) {
        // Clear oldest half of burned locations so rotation stays infinite.
        const entries = [...this.burnedLocations.entries()];
        for (let idx = 0; idx < Math.ceil(entries.length / 2); idx += 1) {
          this.burnedLocations.delete(entries[idx][0]);
        }
        candidates = selectUrnetworkLocations(locations, this.lastLocationId).filter(
          (loc) => !excludeLocSet.has(loc.location_id)
        );
      }
      if (candidates.length === 0) {
        return { ok: false, reason: "no URnetwork locations available" };
      }

      let lastReason = "no clean node found";
      let tried = 0;

      const includeBest = !skipBestAvailable && !this.isLocationBurned("best-available") && !excludeLocSet.has("best-available");
      const plan = includeBest
        ? [{ location_id: "", name: "best-available", bestAvailable: true }, ...candidates]
        : candidates;

      for (const loc of plan) {
        if (tried >= maxAttempts) break;
        tried += 1;

        const locKey = loc.bestAvailable ? "best-available" : loc.location_id;
        const locName = loc.name || loc.country_code || "residential";
        await this.cleanupAllProxies(jwt);

        const locationConfig = loc.bestAvailable
          ? { best_available: true }
          : { location_id: loc.location_id };

        const authRes = await this.apiFetch("/network/auth-client", {
          method: "POST",
          jwt,
          body: {
            description: "OpenCode Infinite",
            device_spec: "opencode",
            proxy_config: {
              initial_device_state: {
                location: {
                  connect_location_id: locationConfig,
                },
              },
            },
          },
          timeoutMs: 8000,
        });

        const errMsg = authRes.json?.error?.message;
        if (!authRes.ok || errMsg) {
          lastReason = errMsg || `HTTP ${authRes.status}`;
          if (authRes.json?.error?.client_limit_exceeded) {
            this.markAccountCooldown(jwt, 62000);
            excludedSet.add(jwt);
            const nextAcc = await this.pickAvailableAccount(excludedSet);
            if (nextAcc && !excludedSet.has(nextAcc.by_jwt) && (!nextAcc.cooldownUntil || nextAcc.cooldownUntil <= Date.now())) {
              jwt = nextAcc.by_jwt;
              continue;
            }
            return { ok: false, reason: lastReason };
          }
          continue;
        }

        const clientId = authRes.json?.client_id || "";
        const proxyUrl = buildUrnetworkProxyUrl(authRes.json?.proxy_config_result);
        if (!proxyUrl) {
          lastReason = "empty proxy_config_result";
          await this.removeClient(jwt, clientId);
          continue;
        }

        const probe = await probeHttpProxyForOpenCode(proxyUrl, 3800);
        if (!probe.ok) {
          lastReason = `${locName} ${probe.reason}`;
          this.markLocationBurned(locKey, 5 * 60 * 1000);
          this.onLog(`[urnetwork] skipping ${locName}: ${probe.reason}`);
          await this.removeClient(jwt, clientId);
          continue;
        }

        if (verifyCliQuota && cliPath) {
          const cliRes = await probeOpencodeCliQuota(proxyUrl, cliPath, 16000);
          if (!cliRes.ok) {
            lastReason = `${locName} cli:${cliRes.reason}`;
            this.markLocationBurned(locKey, 8 * 60 * 1000);
            const maskedUrl = proxyUrl.replace(/\/\/[^@]+@/, "//***:***@");
            this.onLog(`[gate] rejected urnetwork (${locName}) -> ${maskedUrl} (cli:${cliRes.reason})`);
            await this.removeClient(jwt, clientId);
            continue;
          }
        }

        if (this.readState().accounts.length < 10) {
          void this.createGuestAccountViaProxy(proxyUrl);
        }

        if (commitActive) {
          this.activeJwt = jwt;
          this.activeClientId = clientId;
          this.activeProxyUrl = proxyUrl;
          this.lastLocationId = loc.location_id;
          this.lastLocationName = locName;
        }
        this.onLog(`[urnetwork] connected via ${locName}`);
        return {
          ok: true,
          httpUrl: proxyUrl,
          location: locName,
          locationId: locKey,
          clientId,
          jwt,
          cliVerified: Boolean(verifyCliQuota && cliPath),
        };
      }

      return { ok: false, reason: lastReason };
    } catch (err) {
      return { ok: false, reason: err?.message || String(err) };
    }
  }

  async stop() {
    const state = this.readState();
    for (const acc of state.accounts) {
      if (acc?.by_jwt) {
        await this.cleanupAllProxies(acc.by_jwt);
      }
    }
  }
}

class LocalProxyRelay {
  constructor(onLog = () => {}) {
    this.onLog = typeof onLog === "function" ? onLog : () => {};
    this.server = null;
    this.port = 0;
    this.upstream = null;
    this.activeSockets = new Set();
    this.allowDirect = true;
    this.rotating = false;
    this.pendingWaiters = [];
  }

  setAllowDirect(allowed) {
    this.allowDirect = Boolean(allowed);
  }

  setRotating(flag) {
    this.rotating = Boolean(flag);
    if (!this.rotating) {
      this.flushPendingWaiters();
    }
  }

  flushPendingWaiters() {
    const waiters = this.pendingWaiters.splice(0, this.pendingWaiters.length);
    for (const wake of waiters) {
      try {
        wake();
      } catch {
        // Ignore waiter callback errors
      }
    }
  }

  waitForRotation(timeoutMs = 90000) {
    if (!this.rotating) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const idx = this.pendingWaiters.indexOf(finish);
        if (idx >= 0) this.pendingWaiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.pendingWaiters.push(finish);
    });
  }

  trackSocket(sock) {
    if (!sock) return;
    if (typeof sock.listenerCount === "function" && sock.listenerCount("error") === 0) {
      sock.on("error", () => {});
    }
    this.activeSockets.add(sock);
    sock.once("close", () => this.activeSockets.delete(sock));
  }

  destroySocket(sock) {
    if (!sock || sock.destroyed) return;
    try {
      sock.destroy();
    } catch {
      // Ignore destroy errors
    }
  }

  isOpenCodeTarget(target) {
    return /(?:^|\.)(?:opencode\.ai|models\.dev)(?::\d+)?$/i.test(String(target || "").trim());
  }

  bridgeTunnel(clientSocket, upSocket, head, extra, onData) {
    if (!clientSocket || !upSocket || clientSocket.destroyed || upSocket.destroyed) {
      this.destroySocket(clientSocket);
      this.destroySocket(upSocket);
      return false;
    }
    upSocket.setTimeout(0);
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length && !upSocket.destroyed) upSocket.write(head);
    if (extra && extra.length && !clientSocket.destroyed) {
      if (onData) onData();
      clientSocket.write(extra);
    }
    upSocket.pipe(clientSocket);
    clientSocket.pipe(upSocket);
    return true;
  }

  dropActiveTunnels() {
    for (const sock of this.activeSockets) {
      this.destroySocket(sock);
    }
    this.activeSockets.clear();
  }

  setUpstream(proxyUrl) {
    if (this.upstream || this.activeSockets.size > 0) {
      this.dropActiveTunnels();
    }
    if (!proxyUrl) {
      this.upstream = null;
      return;
    }
    try {
      const u = new URL(proxyUrl);
      const isSocks5 = u.protocol === "socks5:" || u.protocol === "socks:";
      const isSocks4 = u.protocol === "socks4:" || u.protocol === "socks4a:";
      const username = u.username ? decodeURIComponent(u.username) : "";
      const password = u.password ? decodeURIComponent(u.password) : "";
      const auth =
        !isSocks5 && !isSocks4 && (username || password)
          ? `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
          : "";
      this.upstream = {
        protocol: isSocks5 ? "socks5" : isSocks4 ? "socks4" : "http",
        host: u.hostname,
        port: Number(u.port || (isSocks5 || isSocks4 ? 1080 : 80)),
        username,
        password,
        auth,
      };
      this.rotating = false;
      this.flushPendingWaiters();
    } catch {
      this.upstream = null;
    }
  }

  async start(preferredPort = 0) {
    if (this.server && this.port > 0) {
      return `http://127.0.0.1:${this.port}`;
    }

    const net = require("net");
    this.server = http.createServer(async (req, res) => {
      if (!this.upstream && this.rotating) {
        try {
          const checkUrl = new URL(req.url);
          if (this.isOpenCodeTarget(checkUrl.hostname)) {
            req.pause();
            await this.waitForRotation(90000);
            req.resume();
            if (!this.server || res.destroyed || req.destroyed) return;
          }
        } catch {
          // Bad URL is handled uniformly below.
        }
      }
      let reqOpts;
      if (this.upstream) {
        const headers = { ...req.headers };
        if (this.upstream.auth) headers["Proxy-Authorization"] = this.upstream.auth;
        reqOpts = {
          host: this.upstream.host,
          port: this.upstream.port,
          method: req.method,
          path: req.url,
          headers,
        };
      } else {
        let target;
        try {
          target = new URL(req.url);
        } catch {
          if (!res.headersSent && !res.destroyed) res.writeHead(400);
          if (!res.destroyed && !res.writableEnded) res.end("Bad URL");
          return;
        }
        if (!this.allowDirect && this.isOpenCodeTarget(target.hostname)) {
          if (!res.headersSent && !res.destroyed) res.writeHead(503);
          if (!res.destroyed && !res.writableEnded) res.end("No Clean Proxy");
          return;
        }
        const headers = { ...req.headers };
        delete headers["proxy-connection"];
        reqOpts = {
          host: target.hostname,
          port: Number(target.port || 80),
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers,
        };
      }

      const upReq = http.request(reqOpts, (upRes) => {
        upRes.on("error", () => this.destroySocket(res));
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
        }
        upRes.pipe(res);
      });
      const abortUp = () => {
        try { upReq.destroy(); } catch {}
      };
      req.on("error", abortUp);
      res.on("error", abortUp);
      res.on("close", () => {
        if (!res.writableEnded) abortUp();
      });
      upReq.on("error", (err) => {
        if (!res.destroyed && !res.writableEnded) {
          if (!res.headersSent) res.writeHead(502);
          res.end(err.message);
        }
      });
      req.pipe(upReq);
    });

    this.server.on("clientError", (_err, socket) => this.destroySocket(socket));

    this.server.on("connect", async (req, clientSocket, head) => {
      const target = String(req.url || "");
      let peerSocket = null;
      let clientAborted = false;
      const cleanupBoth = () => {
        this.destroySocket(clientSocket);
        this.destroySocket(peerSocket);
      };
      clientSocket.on("error", () => {
        clientAborted = true;
        cleanupBoth();
      });
      clientSocket.on("close", () => {
        clientAborted = true;
        this.destroySocket(peerSocket);
      });
      if (!this.upstream && this.rotating && this.isOpenCodeTarget(target)) {
        await this.waitForRotation(90000);
        if (!this.server || clientAborted || clientSocket.destroyed) {
          this.destroySocket(clientSocket);
          return;
        }
      }

      if (!this.upstream && !this.allowDirect && this.isOpenCodeTarget(target)) {
        this.onLog(`[relay] blocked ${target} -> DIRECT (no clean proxy)`);
        if (!clientSocket.destroyed) {
          clientSocket.write("HTTP/1.1 503 No Clean Proxy\r\n\r\n");
        }
        this.destroySocket(clientSocket);
        return;
      }

      this.trackSocket(clientSocket);
      this.onLog(`[relay] CONNECT ${target} -> ${this.upstream ? `${this.upstream.protocol}://${this.upstream.host}:${this.upstream.port}` : "DIRECT"}`);

      const reportDead = (handshakeFailed, tunnelUpstream) => {
        if (clientAborted || this.upstream !== tunnelUpstream) return;
        if (handshakeFailed || this.isOpenCodeTarget(target)) {
          this.onLog("[relay] upstream-dead");
        } else {
          this.onLog(`[relay] target-reset ${target}`);
        }
      };

      if (this.upstream && this.upstream.protocol === "socks5") {
        const [destHost, destPortStr] = target.split(":");
        const destPort = Number(destPortStr || 443);
        const tunnelUpstream = this.upstream;
        const upSocket = net.connect(tunnelUpstream.port, tunnelUpstream.host);
        peerSocket = upSocket;
        this.trackSocket(upSocket);
        upSocket.setTimeout(12000);
        let stage = "greeting";
        let buf = Buffer.alloc(0);
        let gotBytes = false;

        const sendConnectReq = () => {
          const hostBuf = Buffer.from(destHost, "utf8");
          const reqBuf = Buffer.alloc(7 + hostBuf.length);
          reqBuf[0] = 0x05;
          reqBuf[1] = 0x01;
          reqBuf[2] = 0x00;
          reqBuf[3] = 0x03;
          reqBuf[4] = hostBuf.length;
          hostBuf.copy(reqBuf, 5);
          reqBuf.writeUInt16BE(destPort, 5 + hostBuf.length);
          upSocket.write(reqBuf);
        };

        upSocket.on("connect", () => {
          const hasAuth = Boolean(tunnelUpstream.username || tunnelUpstream.password);
          upSocket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
        });

        upSocket.on("data", (chunk) => {
          if (stage === "tunnel") {
            gotBytes = true;
            return;
          }
          buf = Buffer.concat([buf, chunk]);
          if (stage === "greeting") {
            if (buf.length < 2) return;
            const method = buf[1];
            buf = buf.slice(2);
            if (method === 0xff) {
              reportDead(true, tunnelUpstream);
              cleanupBoth();
              return;
            }
            if (method === 0x02) {
              stage = "auth";
              const uBuf = Buffer.from(tunnelUpstream.username || "", "utf8");
              const pBuf = Buffer.from(tunnelUpstream.password || "", "utf8");
              const authReq = Buffer.alloc(3 + uBuf.length + pBuf.length);
              authReq[0] = 0x01;
              authReq[1] = uBuf.length;
              uBuf.copy(authReq, 2);
              authReq[2 + uBuf.length] = pBuf.length;
              pBuf.copy(authReq, 3 + uBuf.length);
              upSocket.write(authReq);
            } else {
              stage = "connect";
              sendConnectReq();
            }
          } else if (stage === "auth") {
            if (buf.length < 2) return;
            const ok = buf[1] === 0x00;
            buf = buf.slice(2);
            if (!ok) {
              reportDead(true, tunnelUpstream);
              cleanupBoth();
              return;
            }
            stage = "connect";
            sendConnectReq();
          } else if (stage === "connect") {
            if (buf.length < 4) return;
            const atyp = buf[3];
            const need = atyp === 1 ? 10 : atyp === 4 ? 22 : buf.length >= 5 ? 7 + buf[4] : 999;
            if (buf.length < need) return;
            if (buf[1] !== 0x00) {
              reportDead(false, tunnelUpstream);
              if (!clientSocket.destroyed) clientSocket.write("HTTP/1.1 502 Upstream Error\r\n\r\n");
              cleanupBoth();
              return;
            }
            const extra = buf.slice(need);
            stage = "tunnel";
            this.bridgeTunnel(clientSocket, upSocket, head, extra, () => { gotBytes = true; });
          }
        });

        upSocket.on("error", () => {
          if (!gotBytes) reportDead(stage !== "tunnel", tunnelUpstream);
          this.destroySocket(clientSocket);
        });
        upSocket.on("timeout", () => {
          if (!gotBytes) reportDead(stage !== "tunnel", tunnelUpstream);
          cleanupBoth();
        });
        upSocket.on("close", (hadError) => {
          if (hadError || !gotBytes) reportDead(stage !== "tunnel", tunnelUpstream);
          this.destroySocket(clientSocket);
        });
        return;
      }

      if (this.upstream && this.upstream.protocol === "socks4") {
        const [destHost, destPortStr] = target.split(":");
        const destPort = Number(destPortStr || 443);
        const tunnelUpstream = this.upstream;
        const upSocket = net.connect(tunnelUpstream.port, tunnelUpstream.host);
        peerSocket = upSocket;
        this.trackSocket(upSocket);
        upSocket.setTimeout(12000);
        let stage = "connect";
        let buf = Buffer.alloc(0);
        let gotBytes = false;

        upSocket.on("connect", () => {
          const hostBuf = Buffer.from(destHost, "utf8");
          const reqBuf = Buffer.alloc(10 + hostBuf.length);
          reqBuf[0] = 0x04;
          reqBuf[1] = 0x01;
          reqBuf.writeUInt16BE(destPort, 2);
          reqBuf[4] = 0x00;
          reqBuf[5] = 0x00;
          reqBuf[6] = 0x00;
          reqBuf[7] = 0x01;
          reqBuf[8] = 0x00;
          hostBuf.copy(reqBuf, 9);
          reqBuf[9 + hostBuf.length] = 0x00;
          upSocket.write(reqBuf);
        });

        upSocket.on("data", (chunk) => {
          if (stage === "tunnel") {
            gotBytes = true;
            return;
          }
          buf = Buffer.concat([buf, chunk]);
          if (buf.length < 8) return;
          if (buf[1] !== 0x5a) {
            reportDead(false, tunnelUpstream);
            if (!clientSocket.destroyed) clientSocket.write("HTTP/1.1 502 Upstream Error\r\n\r\n");
            cleanupBoth();
            return;
          }
          const extra = buf.slice(8);
          stage = "tunnel";
          this.bridgeTunnel(clientSocket, upSocket, head, extra, () => { gotBytes = true; });
        });

        upSocket.on("error", () => {
          if (!gotBytes) reportDead(stage !== "tunnel", tunnelUpstream);
          this.destroySocket(clientSocket);
        });
        upSocket.on("timeout", () => {
          if (!gotBytes) reportDead(stage !== "tunnel", tunnelUpstream);
          cleanupBoth();
        });
        upSocket.on("close", (hadError) => {
          if (hadError || !gotBytes) reportDead(stage !== "tunnel", tunnelUpstream);
          this.destroySocket(clientSocket);
        });
        return;
      }

      if (this.upstream) {
        const tunnelUpstream = this.upstream;
        const headers = { Host: target };
        if (tunnelUpstream.auth) headers["Proxy-Authorization"] = tunnelUpstream.auth;
        let connected = false;
        const upReq = http.request({
          host: tunnelUpstream.host,
          port: tunnelUpstream.port,
          method: "CONNECT",
          path: target,
          headers,
          timeout: 15000,
        });
        upReq.on("connect", (upRes, upSocket, upHead) => {
          upReq.setTimeout(0);
          peerSocket = upSocket;
          this.trackSocket(upSocket);
          if (upRes.statusCode === 200) {
            connected = true;
            let gotBytes = Boolean(upHead && upHead.length);
            upSocket.on("data", () => {
              gotBytes = true;
            });
            upSocket.on("error", () => {
              if (!gotBytes) reportDead(false, tunnelUpstream);
              this.destroySocket(clientSocket);
            });
            upSocket.on("close", (hadError) => {
              if (hadError || !gotBytes) reportDead(false, tunnelUpstream);
              this.destroySocket(clientSocket);
            });
            this.bridgeTunnel(clientSocket, upSocket, head, upHead, () => { gotBytes = true; });
          } else {
            reportDead(upRes.statusCode === 407 || upRes.statusCode >= 500, tunnelUpstream);
            if (!clientSocket.destroyed) {
              clientSocket.write(`HTTP/1.1 ${upRes.statusCode} Upstream Error\r\n\r\n`);
            }
            cleanupBoth();
          }
        });
        upReq.on("response", (upRes) => {
          reportDead(true, tunnelUpstream);
          if (!clientSocket.destroyed) {
            clientSocket.write(`HTTP/1.1 ${upRes.statusCode || 502} Upstream Error\r\n\r\n`);
          }
          this.destroySocket(clientSocket);
        });
        upReq.on("timeout", () => {
          if (!connected) {
            reportDead(true, tunnelUpstream);
            try { upReq.destroy(); } catch {}
            this.destroySocket(clientSocket);
          }
        });
        upReq.on("error", () => {
          if (!connected) reportDead(true, tunnelUpstream);
          this.destroySocket(clientSocket);
        });
        upReq.end();
        return;
      }

      const [host, portStr] = target.split(":");
      const port = Number(portStr || 443);
      const directSocket = net.connect(port, host, () => {
        this.bridgeTunnel(clientSocket, directSocket, head, null, null);
      });
      peerSocket = directSocket;
      this.trackSocket(directSocket);
      directSocket.on("error", () => this.destroySocket(clientSocket));
      directSocket.on("close", () => this.destroySocket(clientSocket));
    });

    await new Promise((resolve, reject) => {
      const onStartupError = (err) => reject(err);
      this.server.once("error", onStartupError);
      this.server.listen(preferredPort, "127.0.0.1", () => {
        this.server.removeListener("error", onStartupError);
        this.server.on("error", (err) => {
          this.onLog(`[relay] server error: ${err.message}`);
        });
        this.port = this.server.address().port;
        resolve();
      });
    });

    this.onLog(`[relay] listening on http://127.0.0.1:${this.port}`);
    return `http://127.0.0.1:${this.port}`;
  }

  stop() {
    this.rotating = false;
    this.flushPendingWaiters();
    this.dropActiveTunnels();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // Ignore close errors
      }
      this.server = null;
      this.port = 0;
    }
  }
}

module.exports = {
  UrnetworkManager,
  LocalProxyRelay,
  buildUrnetworkProxyUrl,
  selectUrnetworkLocations,
  probeHttpConnect,
  probeOpencodeCliQuota,
};
