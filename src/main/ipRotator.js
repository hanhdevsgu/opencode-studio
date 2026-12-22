const { execFile } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const tls = require("node:tls");

const SUPPORTED_PROTOCOLS = new Set(["http:", "https:", "socks4:", "socks5:"]);

/**
 * Parse a newline/comma-separated list of proxy URLs into validated normalized strings.
 * Bare host:port entries default to defaultProtocol (http by default).
 */
function parseProxyList(rawText, defaultProtocol = "http") {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { valid: [], invalid: [] };
  }

  const fallbackProto = SUPPORTED_PROTOCOLS.has(`${String(defaultProtocol || "http").toLowerCase().replace(/:$/, "")}:`)
    ? String(defaultProtocol || "http").toLowerCase().replace(/:$/, "")
    : "http";

  const lines = rawText
    .split(/[\r\n,]+/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));

  const valid = [];
  const invalid = [];
  const seen = new Set();

  for (const entry of lines) {
    let candidate = entry;
    if (!/^[a-z0-9+.-]+:\/\//i.test(entry)) {
      const hostPortUserPass = entry.match(/^([^:\s@]+):(\d{1,5}):([^:\s@]+):(.+)$/);
      if (hostPortUserPass) {
        const [, h, p, u, pw] = hostPortUserPass;
        candidate = `${fallbackProto}://${encodeURIComponent(u)}:${encodeURIComponent(pw)}@${h}:${p}`;
      } else {
        candidate = `${fallbackProto}://${entry}`;
      }
    }
    try {
      const parsed = new URL(candidate);
      if (!SUPPORTED_PROTOCOLS.has(parsed.protocol) || !parsed.hostname || !parsed.port) {
        invalid.push(entry);
        continue;
      }
      const portNum = Number(parsed.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        invalid.push(entry);
        continue;
      }
      const normalized = parsed.toString().replace(/\/$/, "");
      if (!seen.has(normalized)) {
        seen.add(normalized);
        valid.push(normalized);
      }
    } catch {
      invalid.push(entry);
    }
  }

  return { valid, invalid };
}

/**
 * Mask credentials in a proxy URL for safe UI display and logging.
 */
function maskProxyUrl(proxyUrl) {
  if (!proxyUrl) return "";
  try {
    const parsed = new URL(proxyUrl);
    if (parsed.username || parsed.password) {
      parsed.username = "***";
      parsed.password = "***";
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return "<invalid-proxy>";
  }
}

/**
 * Measure TCP connect latency to a proxy host:port in milliseconds.
 */
function probeProxyTcp(proxyUrl, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      resolve({ ok: false, latencyMs: null, error: "Invalid proxy URL" });
      return;
    }

    const start = Date.now();
    const socket = net.createConnection({
      host: parsed.hostname,
      port: Number(parsed.port),
    });

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.on("connect", () => {
      finish({ ok: true, latencyMs: Date.now() - start, error: null });
    });
    socket.on("timeout", () => {
      finish({ ok: false, latencyMs: null, error: "Connection timed out" });
    });
    socket.on("error", (err) => {
      finish({ ok: false, latencyMs: null, error: err.message });
    });
  });
}

class ProxyRotator {
  constructor(proxies = []) {
    this.proxies = [...proxies];
    this.index = this.proxies.length > 0 ? 0 : -1;
    this.enabled = false;
    this.mode = "round-robin";
  }

  setProxies(proxies) {
    this.proxies = [...proxies];
    if (this.proxies.length === 0) {
      this.index = -1;
    } else if (this.index < 0 || this.index >= this.proxies.length) {
      this.index = 0;
    }
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  setMode(mode) {
    this.mode = mode === "random" ? "random" : "round-robin";
  }

  getActiveProxy() {
    if (!this.enabled || this.proxies.length === 0 || this.index < 0) {
      return null;
    }
    return this.proxies[this.index] || null;
  }

  rotate() {
    if (this.proxies.length === 0) {
      this.index = -1;
      return null;
    }
    if (this.proxies.length === 1) {
      this.index = 0;
      return this.proxies[0];
    }
    if (this.mode === "random") {
      let next = Math.floor(Math.random() * this.proxies.length);
      if (next === this.index) {
        next = (next + 1) % this.proxies.length;
      }
      this.index = next;
      return this.proxies[this.index];
    }
    this.index = (this.index + 1) % this.proxies.length;
    return this.proxies[this.index];
  }

  buildEnv(baseEnv = process.env) {
    const env = { ...baseEnv };
    const active = this.getActiveProxy();
    if (active) {
      env.HTTP_PROXY = active;
      env.HTTPS_PROXY = active;
      env.ALL_PROXY = active;
      env.NO_PROXY = "127.0.0.1,localhost";
    } else {
      delete env.HTTP_PROXY;
      delete env.HTTPS_PROXY;
      delete env.ALL_PROXY;
    }
    return env;
  }

  getState() {
    return {
      enabled: this.enabled,
      mode: this.mode,
      count: this.proxies.length,
      activeIndex: this.index,
      activeProxyMasked: maskProxyUrl(this.getActiveProxy()),
      proxiesMasked: this.proxies.map(maskProxyUrl),
    };
  }
}

function runWarpCli(args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile("warp-cli", args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const missing = err.code === "ENOENT";
        resolve({
          installed: !missing,
          ok: false,
          output: missing ? "warp-cli not found in PATH" : (stderr || err.message).trim(),
        });
        return;
      }
      resolve({
        installed: true,
        ok: true,
        output: (stdout || "").trim(),
      });
    });
  });
}

async function getWarpStatus() {
  return runWarpCli(["status"]);
}

async function getWarpProxyUrl() {
  const res = await runWarpCli(["settings"]);
  if (!res.ok || !res.output) return null;
  const match = res.output.match(/Mode:\s*WarpProxy on port\s*(\d+)/i);
  if (!match) return null;
  return `http://127.0.0.1:${match[1]}`;
}

let nextWarpProtocol = "WireGuard";

async function rotateWarp() {
  const targetProto = nextWarpProtocol;
  nextWarpProtocol = targetProto === "WireGuard" ? "MASQUE" : "WireGuard";
  const protoRes = await runWarpCli(["tunnel", "protocol", "set", targetProto]);
  if (!protoRes.installed) return { ...protoRes, proxyUrl: null };
  if (!protoRes.ok) {
    await runWarpCli(["disconnect"]);
    await new Promise((r) => setTimeout(r, 600));
    await runWarpCli(["connect"]);
  }
  let st = await runWarpCli(["status"]);
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && !/Status update:\s*Connected/i.test(st.output)) {
    await new Promise((r) => setTimeout(r, 250));
    st = await runWarpCli(["status"]);
  }
  const connected = /Status update:\s*Connected/i.test(st.output);
  const proxyUrl = connected ? await getWarpProxyUrl() : null;
  return {
    installed: true,
    ok: connected,
    proxyUrl,
    output: st.output || protoRes.output,
  };
}

function checkIpViaHttpProxy(proxyUrl, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      resolve({ ok: false, ip: null, error: "Invalid proxy URL" });
      return;
    }

    const headers = { Host: "api.ipify.org:443" };
    if (parsed.username || parsed.password) {
      const creds = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(creds).toString("base64")}`;
    }

    let settled = false;
    let connectReq = null;
    let tlsSock = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (tlsSock && !tlsSock.destroyed) {
        try { tlsSock.destroy(); } catch {}
      }
      if (connectReq && !connectReq.destroyed) {
        try { connectReq.destroy(); } catch {}
      }
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, ip: null, error: "IP check timed out" });
    }, timeoutMs);

    connectReq = http.request({
      host: parsed.hostname,
      port: Number(parsed.port || 80),
      method: "CONNECT",
      path: "api.ipify.org:443",
      headers,
      timeout: timeoutMs,
    });

    connectReq.on("connect", (upRes, socket) => {
      if (upRes.statusCode !== 200) {
        if (socket) {
          socket.on("error", () => {});
          socket.destroy();
        }
        finish({
          ok: false,
          ip: null,
          error: upRes.statusCode === 503 ? "waiting-clean-route" : `Proxy HTTP ${upRes.statusCode}`,
        });
        return;
      }

      tlsSock = tls.connect({ socket, servername: "api.ipify.org" }, () => {
        tlsSock.write("GET /?format=json HTTP/1.1\r\nHost: api.ipify.org\r\nAccept: application/json\r\nConnection: close\r\n\r\n");
      });
      let raw = "";
      tlsSock.on("data", (chunk) => {
        raw += chunk.toString("utf8");
      });
      tlsSock.on("end", () => {
        const sepIdx = raw.indexOf("\r\n\r\n");
        const head = sepIdx >= 0 ? raw.slice(0, sepIdx) : "";
        const body = sepIdx >= 0 ? raw.slice(sepIdx + 4) : raw;
        const statusMatch = head.match(/^HTTP\/\d\.\d\s+(\d+)/);
        const status = statusMatch ? Number(statusMatch[1]) : 0;
        const jsonMatch = body.match(/\{[\s\S]*\}/);
        if (status === 200 && jsonMatch) {
          try {
            const data = JSON.parse(jsonMatch[0]);
            if (data && data.ip) {
              finish({ ok: true, ip: data.ip, error: null });
              return;
            }
          } catch {
            // Fall through to parse error below
          }
        }
        finish({ ok: false, ip: null, error: status ? `HTTP ${status}` : "Invalid IP response" });
      });
      tlsSock.on("error", (err) => {
        finish({ ok: false, ip: null, error: err.message });
      });
    });

    connectReq.on("response", (res) => {
      res.resume();
      finish({
        ok: false,
        ip: null,
        error: res.statusCode === 503 ? "waiting-clean-route" : `Proxy HTTP ${res.statusCode}`,
      });
    });
    connectReq.on("timeout", () => {
      finish({ ok: false, ip: null, error: "IP check timed out" });
    });
    connectReq.on("error", (err) => {
      finish({ ok: false, ip: null, error: err.message });
    });
    connectReq.end();
  });
}

async function checkPublicIp(proxyUrl = "") {
  if (proxyUrl && /^https?:\/\//i.test(String(proxyUrl))) {
    return checkIpViaHttpProxy(proxyUrl, 5000);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch("https://api.ipify.org?format=json", {
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, ip: null, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    return { ok: true, ip: data.ip || null, error: null };
  } catch (err) {
    return { ok: false, ip: null, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

const RATE_LIMIT_PATTERNS = [
  /FreeTierError|FreeUsageLimitError/i,
  /used today's free messages/i,
  /ERR_PROXY_TUNNEL|\[relay\] upstream-dead/i,
  /ECONNRESET.*fetch|Timed out waiting for response headers/i,
  /\bstatus(?:Code)?["':=\s]+429\b/i,
  /\b429\b.*(rate|limit|quota|too many|requests|exceeded)/i,
  /\b403\b.*(limit|quota|free|tier|exceeded)/i,
  /rate[_ -]?limit/i,
  /quota[_ -]?exceeded|insufficient_quota|exceeded.*quota/i,
  /(daily|usage|token|free)[_ -]?limit|limit[_ -]?reached/i,
  /too many requests|TooManyRequests|ResourceExhausted/i,
  /credits?\s+exhausted|out\s+of\s+(tokens|credits)/i,
];

function isRateLimitLogLine(line) {
  if (typeof line !== "string" || !line) return false;
  return RATE_LIMIT_PATTERNS.some((re) => re.test(line));
}

class AutoRotateGuard {
  constructor(cooldownMs = 20000) {
    this.cooldownMs = cooldownMs;
    this.lastTriggeredAt = 0;
    this.inFlight = false;
  }

  canTrigger(now = Date.now()) {
    if (this.inFlight) return false;
    return now - this.lastTriggeredAt >= this.cooldownMs;
  }

  markStart(now = Date.now()) {
    this.inFlight = true;
    this.lastTriggeredAt = now;
  }

  markEnd() {
    this.inFlight = false;
  }
}

function mergeStudioSettings(currentSettings = {}, patch = {}) {
  const base = currentSettings && typeof currentSettings === "object" ? currentSettings : {};
  const delta = patch && typeof patch === "object" ? patch : {};
  const hasProxiesUpdate = Object.prototype.hasOwnProperty.call(delta, "proxiesRaw") && typeof delta.proxiesRaw === "string";
  const merged = { ...base, ...delta };
  if (!hasProxiesUpdate && typeof base.proxiesRaw === "string") {
    merged.proxiesRaw = base.proxiesRaw;
  }
  const port = Math.min(65535, Math.max(1024, Number(merged.port) || 28900));
  const autoRotateSeconds = Math.max(0, Number(merged.autoRotateSeconds) || 0);
  const parsed = parseProxyList(typeof merged.proxiesRaw === "string" ? merged.proxiesRaw : "");
  return {
    settings: {
      ...merged,
      port,
      autoRotateSeconds,
    },
    parsed,
    hasProxiesUpdate,
  };
}

function resolveSessionAlias(aliasMap, sessionId) {
  if (!(aliasMap instanceof Map)) return String(sessionId || "");
  let cur = String(sessionId || "");
  const visited = new Set();
  while (cur && aliasMap.has(cur) && !visited.has(cur)) {
    visited.add(cur);
    cur = String(aliasMap.get(cur) || "");
  }
  return cur;
}

function loadRouteHealth(filePath, now = Date.now()) {
  const burnedProxies = new Map();
  let warpCooldownUntil = 0;
  if (!filePath || !fs.existsSync(filePath)) {
    return { burnedProxies, warpCooldownUntil };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (raw && typeof raw === "object") {
      if (raw.burnedProxies && typeof raw.burnedProxies === "object") {
        for (const [proxyUrl, exp] of Object.entries(raw.burnedProxies)) {
          const until = Number(exp) || 0;
          if (proxyUrl && until > now) {
            burnedProxies.set(proxyUrl, until);
          }
        }
      }
      const warpUntil = Number(raw.warpCooldownUntil) || 0;
      if (warpUntil > now) {
        warpCooldownUntil = warpUntil;
      }
    }
  } catch {
    // Ignore corrupt route-health file and start clean.
  }
  return { burnedProxies, warpCooldownUntil };
}

function saveRouteHealth(filePath, burnedProxies, warpCooldownUntil = 0, now = Date.now()) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const prunedProxies = {};
    if (burnedProxies instanceof Map) {
      for (const [proxyUrl, exp] of burnedProxies.entries()) {
        const until = Number(exp) || 0;
        if (proxyUrl && until > now) {
          prunedProxies[proxyUrl] = until;
        }
      }
    }
    const payload = {
      burnedProxies: prunedProxies,
      warpCooldownUntil: Number(warpCooldownUntil) > now ? Number(warpCooldownUntil) : 0,
    };
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Ignore route-health persistence failure on locked disk.
  }
}

module.exports = {
  ProxyRotator,
  AutoRotateGuard,
  isRateLimitLogLine,
  mergeStudioSettings,
  resolveSessionAlias,
  loadRouteHealth,
  saveRouteHealth,
  parseProxyList,
  maskProxyUrl,
  probeProxyTcp,
  getWarpStatus,
  getWarpProxyUrl,
  rotateWarp,
  checkPublicIp,
};
