const { execFile, spawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

function generateWarpKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const privDer = privateKey.export({ type: "pkcs8", format: "der" });
  return {
    publicKey: pubDer.subarray(pubDer.length - 32).toString("base64"),
    privateKey: privDer.subarray(privDer.length - 32).toString("base64"),
  };
}

async function registerWarpDevice() {
  const keys = generateWarpKeypair();
  const res = await fetch("https://api.cloudflareclient.com/v0a2158/reg", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "okhttp/3.12.1",
    },
    body: JSON.stringify({
      key: keys.publicKey,
      install_id: "",
      fcm_token: "",
      tos: new Date().toISOString(),
      model: "PC",
      serial_number: "",
      locale: "en_US",
    }),
  });

  if (!res.ok) {
    throw new Error(`WARP registration HTTP ${res.status}`);
  }

  const data = await res.json();
  const iface = data?.config?.interface;
  const peer = data?.config?.peers?.[0];
  if (!iface?.addresses?.v4 || !peer?.public_key || !peer?.endpoint?.host) {
    throw new Error("Unexpected WARP registration payload");
  }

  const rawHost = String(peer.endpoint.host);
  const endpoint = rawHost.includes(":") ? rawHost : `${rawHost}:2408`;

  return {
    privateKey: keys.privateKey,
    addressV4: iface.addresses.v4,
    addressV6: iface.addresses.v6 || "",
    peerPublicKey: peer.public_key,
    endpoint,
    registeredAt: new Date().toISOString(),
  };
}

function buildWireproxyConfig(profile, socksPort = 40000, httpPort = socksPort + 1) {
  const addr = profile.addressV6
    ? `${profile.addressV4}/32, ${profile.addressV6}/128`
    : `${profile.addressV4}/32`;

  return [
    "[Interface]",
    `PrivateKey = ${profile.privateKey}`,
    `Address = ${addr}`,
    "DNS = 1.1.1.1",
    "MTU = 1280",
    "",
    "[Peer]",
    `PublicKey = ${profile.peerPublicKey}`,
    `Endpoint = ${profile.endpoint}`,
    "AllowedIPs = 0.0.0.0/0, ::/0",
    "PersistentKeepalive = 25",
    "",
    "[Socks5]",
    `BindAddress = 127.0.0.1:${socksPort}`,
    "",
    "[http]",
    `BindAddress = 127.0.0.1:${httpPort}`,
    "",
  ].join("\n");
}

function resolveWireproxyPath(profileRoot) {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const programsDir = path.join(localAppData, "Programs");
  const candidates = [
    path.join(profileRoot, "bin", "wireproxy.exe"),
    path.join(programsDir, "ai.opencode.desktop", "resources", "bin", "wireproxy.exe"),
    path.join(programsDir, "OpenCode-Official", "resources", "bin", "wireproxy.exe"),
    path.join(programsDir, "OpenCode Rune", "resources", "bin", "wireproxy.exe"),
    path.join(programsDir, "OpenCode-Infinite", "resources", "bin", "wireproxy.exe"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function waitForTcp(host, port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      let done = false;
      const retryOrFail = () => {
        if (done) return;
        done = true;
        s.destroy();
        if (Date.now() >= deadline) {
          resolve(false);
          return;
        }
        setTimeout(attempt, 200);
      };
      const s = net.createConnection({ host, port });
      s.setTimeout(1500);
      s.once("connect", () => {
        if (done) return;
        done = true;
        s.destroy();
        resolve(true);
      });
      s.once("timeout", retryOrFail);
      s.once("error", retryOrFail);
    };
    attempt();
  });
}

function killPid(pid) {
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

function isPortFree(host, port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, host);
  });
}

async function pickFreePortPair(basePort = 41890) {
  for (let offset = 0; offset < 20; offset += 2) {
    const p1 = basePort + offset;
    const p2 = p1 + 1;
    const [ok1, ok2] = await Promise.all([isPortFree("127.0.0.1", p1), isPortFree("127.0.0.1", p2)]);
    if (ok1 && ok2) return { socksPort: p1, httpPort: p2 };
  }
  return { socksPort: basePort, httpPort: basePort + 1 };
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch {
    return false;
  }
}

class WarpTunnelManager {
  constructor({ profileRoot, socksPort = 41890, httpPort = socksPort + 1, onLog }) {
    this.profileRoot = profileRoot;
    this.baseSocksPort = socksPort;
    this.socksPort = socksPort;
    this.httpPort = httpPort;
    this.onLog = onLog || (() => {});
    this.warpDir = path.join(profileRoot, "warp");
    this.confPath = path.join(this.warpDir, "warp-socks5.conf");
    this.metaPath = path.join(this.warpDir, "warp-meta.json");
    this.child = null;
    this.warmPid = null;
  }

  getSocksUrl() {
    return `socks5://127.0.0.1:${this.socksPort}`;
  }

  getHttpUrl() {
    return `http://127.0.0.1:${this.httpPort}`;
  }

  isAvailable() {
    return Boolean(resolveWireproxyPath(this.profileRoot));
  }

  async restoreIfRunning() {
    try {
      const meta = JSON.parse(fs.readFileSync(this.metaPath, "utf8"));
      if (!meta || !isPidAlive(meta.pid)) return null;
      const hp = Number(meta.httpPort) || this.httpPort;
      const sp = Number(meta.socksPort) || this.socksPort;
      const open = await waitForTcp("127.0.0.1", hp, 180);
      if (!open) return null;
      this.warmPid = Number(meta.pid);
      this.httpPort = hp;
      this.socksPort = sp;
      return {
        ok: true,
        httpUrl: this.getHttpUrl(),
        socksUrl: this.getSocksUrl(),
        reason: null,
      };
    } catch {
      return null;
    }
  }

  async ensureStarted(forceRotate = false) {
    const binPath = resolveWireproxyPath(this.profileRoot);
    if (!binPath) {
      return { ok: false, httpUrl: null, socksUrl: null, reason: "wireproxy.exe not found" };
    }

    await this.stop();
    const pair = await pickFreePortPair(this.baseSocksPort);
    this.socksPort = pair.socksPort;
    this.httpPort = pair.httpPort;

    fs.mkdirSync(this.warpDir, { recursive: true });
    let needsRegister = forceRotate || !fs.existsSync(this.confPath);
    if (!needsRegister) {
      try {
        const rawConf = fs.readFileSync(this.confPath, "utf8");
        if (!rawConf.includes("[http]")) needsRegister = true;
      } catch {
        needsRegister = true;
      }
    }

    if (needsRegister) {
      this.onLog("[warp-1.1.1.1] registering fresh Cloudflare WARP identity...");
      const profile = await registerWarpDevice();
      fs.writeFileSync(this.confPath, buildWireproxyConfig(profile, this.socksPort, this.httpPort), "utf8");
      this.onLog(`[warp-1.1.1.1] registered (${profile.endpoint})`);
    } else {
      let updatedConf = fs
        .readFileSync(this.confPath, "utf8")
        .replace(/(\[Socks5\]\s*BindAddress\s*=\s*127\.0\.0\.1:)\d+/, `$1${this.socksPort}`)
        .replace(/(\[http\]\s*BindAddress\s*=\s*127\.0\.0\.1:)\d+/, `$1${this.httpPort}`);
      if (!/PersistentKeepalive\s*=/i.test(updatedConf)) {
        updatedConf = updatedConf.replace(/(AllowedIPs\s*=[^\r\n]+)/i, "$1\nPersistentKeepalive = 25");
      }
      fs.writeFileSync(this.confPath, updatedConf, "utf8");
    }

    this.child = spawn(binPath, ["-c", this.confPath], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    this.warmPid = this.child.pid || null;
    this.child.unref();

    const ready = await waitForTcp("127.0.0.1", this.httpPort, 8000);
    if (!ready) {
      await this.stop();
      return { ok: false, httpUrl: null, socksUrl: null, reason: "wireproxy HTTP proxy port did not open" };
    }
    await new Promise((r) => setTimeout(r, 900));

    try {
      fs.writeFileSync(
        this.metaPath,
        JSON.stringify({ pid: this.warmPid, httpPort: this.httpPort, socksPort: this.socksPort }, null, 2) + "\n",
        "utf8"
      );
    } catch {
      // ignore
    }

    this.onLog(`[warp-1.1.1.1] isolated HTTP/SOCKS5 tunnel ready at ${this.getHttpUrl()}`);
    return {
      ok: true,
      httpUrl: this.getHttpUrl(),
      socksUrl: this.getSocksUrl(),
      reason: null,
    };
  }

  async rotate() {
    return this.ensureStarted(true);
  }

  detachForQuit() {
    this.child = null;
  }

  async stop() {
    const pids = new Set();
    if (this.child && this.child.pid) pids.add(this.child.pid);
    if (this.warmPid) pids.add(this.warmPid);
    try {
      const meta = JSON.parse(fs.readFileSync(this.metaPath, "utf8"));
      if (meta && meta.pid) pids.add(Number(meta.pid));
    } catch {
      // ignore
    }
    this.child = null;
    this.warmPid = null;
    if (pids.size > 0) {
      await Promise.all([...pids].map((p) => killPid(p)));
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

module.exports = {
  WarpTunnelManager,
  registerWarpDevice,
  buildWireproxyConfig,
  resolveWireproxyPath,
};
