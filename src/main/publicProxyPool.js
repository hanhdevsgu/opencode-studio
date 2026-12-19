const http = require("http");
const tls = require("tls");

const PROXY_FEEDS = [
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
  "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/https/data.txt",
  "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/main/https.txt",
];

const GEONODE_URL =
  "https://proxylist.geonode.com/api/proxy-list?limit=150&page=1&sort_by=lastChecked&sort_type=desc&protocols=http";

/**
 * Probe an HTTP proxy for CONNECT + non-429 response from opencode.ai.
 */
function probeHttpProxyForOpenCode(proxyUrl, timeoutMs = 4500) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      resolve({ ok: false, reason: "bad-url" });
      return;
    }

    const headers = { Host: "opencode.ai:443" };
    if (parsed.username || parsed.password) {
      const creds = `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(creds).toString("base64")}`;
    }

    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const req = http.request({
      host: parsed.hostname,
      port: Number(parsed.port || 80),
      method: "CONNECT",
      path: "opencode.ai:443",
      headers,
      timeout: timeoutMs,
    });

    req.on("connect", (res, sock) => {
      if (res.statusCode !== 200) {
        sock.destroy();
        finish({ ok: false, reason: `connect-${res.statusCode}` });
        return;
      }

      const tlsSock = tls.connect(
        { socket: sock, servername: "opencode.ai", timeout: timeoutMs },
        () => {
          const body = JSON.stringify({
            model: "deepseek-v4.1-flash-free",
            messages: [{ role: "user", content: "OK" }],
            max_tokens: 1,
          });
          tlsSock.write(
            `POST /inference/openai/v1/chat/completions HTTP/1.1\r\nHost: opencode.ai\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(
              body
            )}\r\nConnection: close\r\n\r\n${body}`
          );
        }
      );

      let resp = "";
      tlsSock.on("data", (chunk) => {
        resp += chunk.toString("utf8");
        if (resp.includes("\r\n\r\n") && resp.length > 180) {
          tlsSock.destroy();
        }
      });
      tlsSock.on("close", () => {
        if (!resp) {
          finish({ ok: false, reason: "empty-tls" });
          return;
        }
        if (/429 Too Many Requests|FreeUsageLimitError/i.test(resp)) {
          finish({ ok: false, reason: "429-limit" });
          return;
        }
        const statusLine = resp.split("\r\n")[0] || "";
        if (/^HTTP\/\d(?:\.\d)?\s+(200|400|401|404)\b/i.test(statusLine)) {
          finish({ ok: true, statusLine });
          return;
        }
        finish({ ok: false, reason: statusLine || "unexpected-http" });
      });
      tlsSock.on("timeout", () => {
        tlsSock.destroy();
        finish({ ok: false, reason: "tls-timeout" });
      });
      tlsSock.on("error", () => {
        tlsSock.destroy();
        finish({ ok: false, reason: "tls-error" });
      });
    });

    req.on("response", () => finish({ ok: false, reason: "connect-rejected" }));
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, reason: "connect-timeout" });
    });
    req.on("error", () => finish({ ok: false, reason: "connect-error" }));
    req.end();
  });
}

class PublicProxyPool {
  constructor(onLog = () => {}) {
    this.onLog = typeof onLog === "function" ? onLog : () => {};
    this.rawCandidates = [];
    this.cleanPool = [];
    this.burned = new Map();
    this.lastFeedFetchAt = 0;
    this._refillPromise = null;
  }

  markBurned(proxyUrl, ttlMs = 60 * 60 * 1000) {
    if (!proxyUrl) return;
    this.burned.set(proxyUrl, Date.now() + ttlMs);
    this.cleanPool = this.cleanPool.filter((u) => u !== proxyUrl);
  }

  isBurned(proxyUrl) {
    const exp = this.burned.get(proxyUrl);
    if (!exp) return false;
    if (Date.now() > exp) {
      this.burned.delete(proxyUrl);
      return false;
    }
    return true;
  }

  async fetchFeeds(force = false) {
    const now = Date.now();
    if (!force && this.rawCandidates.length > 100 && now - this.lastFeedFetchAt < 10 * 60 * 1000) {
      return this.rawCandidates;
    }

    const found = new Set();
    await Promise.allSettled([
      ...PROXY_FEEDS.map(async (url) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
        if (!res.ok) return;
        const text = await res.text();
        for (const raw of text.split(/\r?\n/)) {
          const line = raw.trim().replace(/^https?:\/\//i, "");
          if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}$/.test(line)) {
            found.add(`http://${line}`);
          }
        }
      }),
      (async () => {
        const res = await fetch(GEONODE_URL, { signal: AbortSignal.timeout(6000) });
        if (!res.ok) return;
        const json = await res.json();
        for (const row of json?.data || []) {
          if (row?.ip && row?.port) {
            found.add(`http://${row.ip}:${row.port}`);
          }
        }
      })(),
    ]);

    const arr = [...found].filter((u) => !this.isBurned(u));
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    this.rawCandidates = arr;
    this.lastFeedFetchAt = now;
    return arr;
  }

  async refill(batchSize = 120, targetClean = 4) {
    if (this._refillPromise) return this._refillPromise;
    this._refillPromise = (async () => {
      try {
        const candidates = await this.fetchFeeds();
        if (candidates.length === 0) return [];
        const batch = candidates.splice(0, batchSize);
        const results = await Promise.all(
          batch.map(async (url) => {
            if (this.isBurned(url)) return null;
            const res = await probeHttpProxyForOpenCode(url, 4000);
            return res.ok ? url : null;
          })
        );
        for (const url of results) {
          if (url && !this.cleanPool.includes(url)) {
            this.cleanPool.push(url);
          }
        }
        if (this.cleanPool.length > 0) {
          this.onLog(`[proxy-pool] ready with ${this.cleanPool.length} clean HTTP proxies`);
        }
        return this.cleanPool.slice(0, targetClean);
      } finally {
        this._refillPromise = null;
      }
    })();
    return this._refillPromise;
  }

  async popCleanProxy() {
    while (this.cleanPool.length > 0) {
      const next = this.cleanPool.shift();
      if (!this.isBurned(next)) {
        return next;
      }
    }
    await this.refill(120, 4);
    while (this.cleanPool.length > 0) {
      const next = this.cleanPool.shift();
      if (!this.isBurned(next)) {
        return next;
      }
    }
    return "";
  }
}

module.exports = {
  PublicProxyPool,
  probeHttpProxyForOpenCode,
};
