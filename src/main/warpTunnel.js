const { spawn } = require("node:child_process");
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

function buildWireproxyConfig(profile, socksPort = 40000) {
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
    "",
    "[Socks5]",
    `BindAddress = 127.0.0.1:${socksPort}`,
    "",
  ].join("\n");
}

function resolveWireproxyPath(profileRoot) {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    path.join(profileRoot, "bin", "wireproxy.exe"),
    path.join(localAppData, "Programs", "ai.opencode.desktop", "resources", "bin", "wireproxy.exe"),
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
      const s = net.createConnection({ host, port });
      s.once("connect", () => {
        s.destroy();
        resolve(true);
      });
      s.once("error", () => {
        s.destroy();
        if (Date.now() >= deadline) {
          resolve(false);
          return;
        }
        setTimeout(attempt, 200);
      });
    };
    attempt();
  });
}

class WarpTunnelManager {
  constructor({ profileRoot, socksPort = 40000, onLog }) {
    this.profileRoot = profileRoot;
    this.socksPort = socksPort;
    this.onLog = onLog || (() => {});
    this.warpDir = path.join(profileRoot, "warp");
    this.confPath = path.join(this.warpDir, "warp-socks5.conf");
    this.child = null;
  }

  getSocksUrl() {
    return `socks5://127.0.0.1:${this.socksPort}`;
  }

  isAvailable() {
    return Boolean(resolveWireproxyPath(this.profileRoot));
  }

  async ensureStarted(forceRotate = false) {
    const binPath = resolveWireproxyPath(this.profileRoot);
    if (!binPath) {
      return { ok: false, socksUrl: null, reason: "wireproxy.exe not found" };
    }

    fs.mkdirSync(this.warpDir, { recursive: true });
    if (forceRotate || !fs.existsSync(this.confPath)) {
      this.onLog("[warp-1.1.1.1] registering fresh Cloudflare WARP identity...");
      const profile = await registerWarpDevice();
      fs.writeFileSync(this.confPath, buildWireproxyConfig(profile, this.socksPort), "utf8");
      this.onLog(`[warp-1.1.1.1] registered (${profile.endpoint})`);
    }

    await this.stop();
    this.child = spawn(binPath, ["-c", this.confPath], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    this.child.stderr.on("data", (chunk) => {
      const msg = chunk.toString("utf8").trim();
      if (msg) this.onLog(`[wireproxy] ${msg}`);
    });

    const ready = await waitForTcp("127.0.0.1", this.socksPort, 8000);
    if (!ready) {
      await this.stop();
      return { ok: false, socksUrl: null, reason: "wireproxy SOCKS5 port did not open" };
    }

    this.onLog(`[warp-1.1.1.1] isolated SOCKS5 tunnel ready at ${this.getSocksUrl()}`);
    return { ok: true, socksUrl: this.getSocksUrl(), reason: null };
  }

  async rotate() {
    return this.ensureStarted(true);
  }

  async stop() {
    if (!this.child) return;
    const proc = this.child;
    this.child = null;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
        resolve();
      }, 1500);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try { proc.kill(); } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  }
}

module.exports = {
  WarpTunnelManager,
  registerWarpDevice,
  buildWireproxyConfig,
  resolveWireproxyPath,
};
