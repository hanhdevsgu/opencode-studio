const { execFile } = require("node:child_process");
const net = require("node:net");

const SUPPORTED_PROTOCOLS = new Set(["http:", "https:", "socks4:", "socks5:"]);

/**
 * Parse a newline/comma-separated list of proxy URLs into validated normalized strings.
 * Bare host:port entries default to http://.
 */
function parseProxyList(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { valid: [], invalid: [] };
  }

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
        candidate = `http://${encodeURIComponent(u)}:${encodeURIComponent(pw)}@${h}:${p}`;
      } else {
        candidate = `http://${entry}`;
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

async function checkPublicIp() {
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

module.exports = {
  ProxyRotator,
  AutoRotateGuard,
  isRateLimitLogLine,
  mergeStudioSettings,
  resolveSessionAlias,
  parseProxyList,
  maskProxyUrl,
  probeProxyTcp,
  getWarpStatus,
  getWarpProxyUrl,
  rotateWarp,
  checkPublicIp,
};
