const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");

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
    (loc) => loc && loc.location_id && loc.stable !== false && Number(loc.provider_count) >= 20
  );
  const pool = eligible.length > 0
    ? eligible
    : list.filter((loc) => loc && loc.location_id && Number(loc.provider_count) > 0);

  const others = pool.filter((loc) => loc.location_id !== lastLocationId);
  const candidates = others.length > 0 ? others : pool;

  // Shuffle Fisher-Yates so consecutive rotations jump to distinct countries/providers.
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
function probeHttpConnect(proxyUrl, targetHost = "opencode.ai:443", timeoutMs = 6000) {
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
      socket.destroy();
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

class UrnetworkManager {
  constructor({ profileRoot, onLog }) {
    this.profileRoot = profileRoot;
    this.onLog = typeof onLog === "function" ? onLog : () => {};
    this.statePath = path.join(profileRoot, "urnetwork.json");
    this.activeClientId = "";
    this.activeProxyUrl = "";
    this.lastLocationId = "";
    this.lastLocationName = "";
    this._cachedLocations = null;
    this._locationsFetchedAt = 0;
  }

  readAccount() {
    try {
      if (!fs.existsSync(this.statePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      return parsed && parsed.by_jwt ? parsed : null;
    } catch {
      return null;
    }
  }

  saveAccount(data) {
    fs.mkdirSync(this.profileRoot, { recursive: true });
    fs.writeFileSync(this.statePath, JSON.stringify(data, null, 2), "utf8");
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

  async ensureAccount() {
    const existing = this.readAccount();
    if (existing && existing.by_jwt) {
      return existing;
    }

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
    };
    this.saveAccount(record);
    this.onLog(`[urnetwork] created guest account ${record.network_name}`);
    return record;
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
    this.activeClientId = "";
    this.activeProxyUrl = "";
  }

  async rotate({ maxAttempts = 3 } = {}) {
    try {
      const account = await this.ensureAccount();
      const jwt = account.by_jwt;

      // Free plan allows 1 active proxy at a time; remove existing proxies first.
      await this.cleanupAllProxies(jwt);

      const locations = await this.getLocations(jwt);
      const candidates = selectUrnetworkLocations(locations, this.lastLocationId);
      if (candidates.length === 0) {
        return { ok: false, reason: "no URnetwork locations available" };
      }

      const limit = Math.min(maxAttempts, candidates.length);
      let lastReason = "tunnel probe timed out";

      for (let i = 0; i < limit; i++) {
        const loc = candidates[i];
        const authRes = await this.apiFetch("/network/auth-client", {
          method: "POST",
          jwt,
          body: {
            description: "opencode-studio",
            device_spec: "windows-x64",
            proxy_config: {
              initial_device_state: {
                location: {
                  connect_location_id: {
                    location_id: loc.location_id,
                  },
                },
              },
            },
          },
          timeoutMs: 10000,
        });

        const errMsg = authRes.json?.error?.message;
        if (!authRes.ok || errMsg) {
          lastReason = errMsg || `HTTP ${authRes.status}`;
          if (authRes.json?.error?.client_limit_exceeded) {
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

        const reachable = await probeHttpConnect(proxyUrl, "opencode.ai:443", 6000);
        if (!reachable) {
          lastReason = `${loc.name || loc.country_code} proxy unreachable`;
          await this.removeClient(jwt, clientId);
          continue;
        }

        this.activeClientId = clientId;
        this.activeProxyUrl = proxyUrl;
        this.lastLocationId = loc.location_id;
        this.lastLocationName = loc.name || loc.country_code || "residential";
        this.onLog(`[urnetwork] connected via ${this.lastLocationName}`);
        return {
          ok: true,
          httpUrl: proxyUrl,
          location: this.lastLocationName,
          clientId,
        };
      }

      return { ok: false, reason: lastReason };
    } catch (err) {
      return { ok: false, reason: err?.message || String(err) };
    }
  }

  async stop() {
    const account = this.readAccount();
    if (account?.by_jwt) {
      await this.cleanupAllProxies(account.by_jwt);
    }
  }
}

module.exports = {
  UrnetworkManager,
  buildUrnetworkProxyUrl,
  selectUrnetworkLocations,
  probeHttpConnect,
};
