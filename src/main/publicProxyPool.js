const http = require("http");
const net = require("net");
const tls = require("tls");

const PROXY_FEEDS = [
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text",
  "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/http.txt",
  "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt",
  "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt",
  "https://raw.githubusercontent.com/elliottophellia/yakumo/master/results/http/global/http_checked.txt",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
];

const SOCKS5_FEEDS = [
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=socks5&proxy_format=ipport&format=text",
  "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/socks5.txt",
  "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks5/data.txt",
  "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt",
];

const SOCKS4_FEEDS = [
  "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=socks4&proxy_format=ipport&format=text",
  "https://raw.githubusercontent.com/iplocate/free-proxy-list/main/protocols/socks4.txt",
  "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks4/data.txt",
  "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks4.txt",
  "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks4.txt",
];

const GEONODE_PAGES = [
  "https://proxylist.geonode.com/api/proxy-list?limit=150&page=1&sort_by=lastChecked&sort_type=desc&protocols=http%2Csocks5",
];

function probeTlsOpenCodeOnSocket(sock, timeoutMs, finish) {
  let settled = false;
  let resp = "";
  let tlsSock = null;
  let hardTimer = null;

  const done = (res) => {
    if (settled) return;
    settled = true;
    if (hardTimer) clearTimeout(hardTimer);
    try { if (tlsSock) tlsSock.destroy(); } catch {}
    try { sock.destroy(); } catch {}
    finish(res);
  };

  hardTimer = setTimeout(() => done({ ok: false, reason: "tls-timeout" }), timeoutMs + 500);

  sock.on("error", () => done({ ok: false, reason: "sock-error" }));
  sock.on("close", () => {
    if (!settled && !tlsSock) done({ ok: false, reason: "sock-closed" });
  });

  try {
    tlsSock = tls.connect(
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
  } catch {
    done({ ok: false, reason: "tls-init-error" });
    return;
  }

  tlsSock.on("data", (chunk) => {
    resp += chunk.toString("utf8");
    const headerEnd = resp.indexOf("\r\n\r\n");
    if (headerEnd !== -1 && (resp.length >= headerEnd + 256 || /Content-Length:\s*0\b/i.test(resp.slice(0, headerEnd)))) {
      try { tlsSock.destroy(); } catch {}
    }
  });
  tlsSock.on("close", () => {
    if (!resp) {
      done({ ok: false, reason: "empty-tls" });
      return;
    }
    if (/429 Too Many Requests|FreeUsageLimitError/i.test(resp)) {
      done({ ok: false, reason: "429-limit" });
      return;
    }
    const statusLine = resp.split("\r\n")[0] || "";
    const isOpenCodeResp = /x-opencode-log-id|chat\.completion|choices|openai/i.test(resp);
    if (/^HTTP\/\d(?:\.\d)?\s+200\b/i.test(statusLine) || (/^HTTP\/\d(?:\.\d)?\s+(400|401)\b/i.test(statusLine) && isOpenCodeResp)) {
      done({ ok: true, statusLine });
      return;
    }
    done({ ok: false, reason: statusLine || "unexpected-http" });
  });
  tlsSock.on("timeout", () => done({ ok: false, reason: "tls-timeout" }));
  tlsSock.on("error", () => done({ ok: false, reason: "tls-error" }));
}

function probeSocks5ProxyForOpenCode(proxyUrl, timeoutMs = 4500) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      resolve({ ok: false, reason: "bad-url" });
      return;
    }
    let settled = false;
    let hardTimer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      resolve(res);
    };
    const sock = net.connect(Number(parsed.port || 1080), parsed.hostname, () => {
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    hardTimer = setTimeout(() => {
      try { sock.destroy(); } catch {}
      finish({ ok: false, reason: "socks5-timeout" });
    }, timeoutMs + 500);
    sock.setTimeout(timeoutMs);
    let stage = 0;
    sock.on("data", (buf) => {
      if (stage === 0) {
        if (buf.length < 2 || buf[0] !== 0x05 || buf[1] !== 0x00) {
          sock.destroy();
          return finish({ ok: false, reason: "socks5-auth" });
        }
        stage = 1;
        const h = Buffer.from("opencode.ai", "utf8");
        const req = Buffer.alloc(7 + h.length);
        req[0] = 0x05;
        req[1] = 0x01;
        req[2] = 0x00;
        req[3] = 0x03;
        req[4] = h.length;
        h.copy(req, 5);
        req.writeUInt16BE(443, 5 + h.length);
        sock.write(req);
      } else if (stage === 1) {
        if (buf.length < 2 || buf[1] !== 0x00) {
          sock.destroy();
          return finish({ ok: false, reason: "socks5-connect" });
        }
        stage = 2;
        sock.removeAllListeners("data");
        sock.removeAllListeners("timeout");
        sock.removeAllListeners("error");
        probeTlsOpenCodeOnSocket(sock, timeoutMs, finish);
      }
    });
    sock.on("timeout", () => {
      sock.destroy();
      finish({ ok: false, reason: "socks5-timeout" });
    });
    sock.on("error", () => {
      sock.destroy();
      finish({ ok: false, reason: "socks5-error" });
    });
  });
}

function probeSocks4ProxyForOpenCode(proxyUrl, timeoutMs = 4500) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(proxyUrl);
    } catch {
      resolve({ ok: false, reason: "bad-url" });
      return;
    }
    let settled = false;
    let hardTimer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      resolve(res);
    };
    const sock = net.connect(Number(parsed.port || 1080), parsed.hostname, () => {
      const h = Buffer.from("opencode.ai", "utf8");
      const req = Buffer.alloc(10 + h.length);
      req[0] = 0x04;
      req[1] = 0x01;
      req.writeUInt16BE(443, 2);
      req[4] = 0x00;
      req[5] = 0x00;
      req[6] = 0x00;
      req[7] = 0x01;
      req[8] = 0x00;
      h.copy(req, 9);
      req[9 + h.length] = 0x00;
      sock.write(req);
    });
    hardTimer = setTimeout(() => {
      try { sock.destroy(); } catch {}
      finish({ ok: false, reason: "socks4-timeout" });
    }, timeoutMs + 500);
    sock.setTimeout(timeoutMs);
    sock.on("data", (buf) => {
      if (buf.length < 8 || buf[1] !== 0x5a) {
        sock.destroy();
        return finish({ ok: false, reason: "socks4-connect" });
      }
      sock.removeAllListeners("data");
      sock.removeAllListeners("timeout");
      sock.removeAllListeners("error");
      probeTlsOpenCodeOnSocket(sock, timeoutMs, finish);
    });
    sock.on("timeout", () => {
      sock.destroy();
      finish({ ok: false, reason: "socks4-timeout" });
    });
    sock.on("error", () => {
      sock.destroy();
      finish({ ok: false, reason: "socks4-error" });
    });
  });
}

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
    let handedOff = false;
    let hardTimer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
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

    hardTimer = setTimeout(() => {
      if (handedOff) return;
      try { req.destroy(); } catch {}
      finish({ ok: false, reason: "connect-timeout" });
    }, timeoutMs + 500);

    req.on("connect", (res, sock) => {
      if (res.statusCode !== 200) {
        try { sock.destroy(); } catch {}
        finish({ ok: false, reason: `connect-${res.statusCode}` });
        return;
      }
      handedOff = true;
      if (hardTimer) clearTimeout(hardTimer);
      probeTlsOpenCodeOnSocket(sock, timeoutMs, finish);
    });

    req.on("response", (res) => {
      try { res.destroy(); } catch {}
      try { req.destroy(); } catch {}
      finish({ ok: false, reason: "connect-rejected" });
    });
    req.on("close", () => {
      if (!handedOff) finish({ ok: false, reason: "connect-closed" });
    });
    req.on("timeout", () => {
      if (handedOff) return;
      req.destroy();
      finish({ ok: false, reason: "connect-timeout" });
    });
    req.on("error", () => {
      if (!handedOff) finish({ ok: false, reason: "connect-error" });
    });
    req.end();
  });
}

function verifyProxyForOpenCode(url, timeoutMs = 4500) {
  if (!url || typeof url !== "string") {
    return Promise.resolve({ ok: false, reason: "empty-url" });
  }
  if (url.startsWith("socks5://") || url.startsWith("socks://")) {
    return probeSocks5ProxyForOpenCode(url, timeoutMs);
  }
  if (url.startsWith("socks4://") || url.startsWith("socks4a://")) {
    return probeSocks4ProxyForOpenCode(url, timeoutMs);
  }
  return probeHttpProxyForOpenCode(url, timeoutMs);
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
    if (!force && this.rawCandidates.length >= 200 && now - this.lastFeedFetchAt < 5 * 60 * 1000) {
      return this.rawCandidates;
    }

    const found = new Set();
    const collectFeedLines = async (url, protocol) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return;
      const text = await res.text();
      const lines = text.split(/\r?\n/);
      const limit = Math.min(lines.length, 15000);
      const step = lines.length > limit ? Math.floor(lines.length / limit) : 1;
      for (let i = 0; i < lines.length; i += step) {
        const m = lines[i].match(/\b(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})\b/);
        if (m) {
          found.add(`${protocol}://${m[1]}`);
        }
      }
    };

    await Promise.allSettled([
      ...PROXY_FEEDS.map((url) => collectFeedLines(url, "http")),
      ...SOCKS5_FEEDS.map((url) => collectFeedLines(url, "socks5")),
      ...SOCKS4_FEEDS.map((url) => collectFeedLines(url, "socks4")),
      ...GEONODE_PAGES.map(async (url) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(7000) });
        if (!res.ok) return;
        const json = await res.json();
        for (const row of json?.data || []) {
          const proto = String(row?.protocols?.[0] || "http").toLowerCase();
          if (row?.ip && row?.port && ["http", "socks4", "socks5"].includes(proto)) {
            found.add(`${proto}://${row.ip}:${row.port}`);
          }
        }
      }),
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

  async refill(batchSize = 200, targetClean = 4) {
    if (this._refillPromise) return this._refillPromise;
    this._refillPromise = (async () => {
      try {
        const candidates = await this.fetchFeeds();
        if (candidates.length === 0) return [];
        const batch = candidates.splice(0, batchSize);
        const results = [];
        const concurrency = 40;
        for (let i = 0; i < batch.length; i += concurrency) {
          const chunk = batch.slice(i, i + concurrency);
          const part = await Promise.all(
            chunk.map(async (url) => {
              if (this.isBurned(url)) return null;
              const res = await Promise.race([
                verifyProxyForOpenCode(url, 3200),
                new Promise((r) => setTimeout(() => r({ ok: false, reason: "race-timeout" }), 4200)),
              ]);
              return res.ok ? url : null;
            })
          );
          results.push(...part);
          if (this.cleanPool.length + results.filter(Boolean).length >= targetClean) break;
        }
        for (const url of results) {
          if (url && !this.cleanPool.includes(url)) {
            this.cleanPool.push(url);
          }
        }
        this.onLog(`[proxy-pool] scanned ${batch.length}, ready=${this.cleanPool.length}`);
        return this.cleanPool.slice(0, targetClean);
      } finally {
        this._refillPromise = null;
      }
    })();
    return this._refillPromise;
  }

  startBackgroundHarvester(targetPool = 4) {
    if (this._harvestRunning) return;
    this._harvestRunning = true;
    const loop = async () => {
      await new Promise((r) => setTimeout(r, 6000));
      while (this._harvestRunning) {
        try {
          if (this.cleanPool.length < targetPool) {
            await this.refill(60, targetPool);
          }
        } catch {
          // keep harvester alive
        }
        const waitMs = this.cleanPool.length >= targetPool ? 30000 : 12000;
        await new Promise((r) => setTimeout(r, waitMs));
      }
    };
    void loop();
  }

  stopBackgroundHarvester() {
    this._harvestRunning = false;
  }

  async popCleanProxy({ maxBatches = 3, verifyOnPop = true } = {}) {
    const takeVerified = async () => {
      while (this.cleanPool.length > 0) {
        const next = this.cleanPool.shift();
        if (this.isBurned(next)) continue;
        if (!verifyOnPop) return next;
        const gate = await verifyProxyForOpenCode(next, 4500);
        if (gate.ok) return next;
        this.markBurned(next);
      }
      return "";
    };

    const cached = await takeVerified();
    if (cached) return cached;

    for (let i = 0; i < maxBatches; i++) {
      await this.refill(200, 4);
      const found = await takeVerified();
      if (found) return found;
    }
    return "";
  }
}

module.exports = {
  PublicProxyPool,
  verifyProxyForOpenCode,
  probeHttpProxyForOpenCode,
  probeSocks5ProxyForOpenCode,
  probeSocks4ProxyForOpenCode,
};
