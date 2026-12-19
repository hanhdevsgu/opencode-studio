const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const tls = require("node:tls");

const DEFAULT_SOCKS_PORT = 19050;
const DEFAULT_CONTROL_PORT = 19051;

function resolveTorBinary(overridePath = "") {
  const candidates = [
    overridePath,
    path.join(os.homedir(), ".opencode-studio", "tor", "tor", "tor.exe"),
    path.join(os.homedir(), ".opencode-studio", "tor", "tor.exe"),
    "C:\\Program Files\\Tor Browser\\Browser\\TorBrowser\\Tor\\tor.exe",
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Ignore probe error
    }
  }
  return "";
}

function parseBootstrapProgress(line) {
  const m = String(line || "").match(/Bootstrapped\s+(\d+)%/i);
  return m ? Number(m[1]) : -1;
}

function buildTorrcContent({ socksPort, controlPort, dataDir, geoipFile, geoip6File }) {
  const lines = [
    `SocksPort 127.0.0.1:${socksPort}`,
    `ControlPort 127.0.0.1:${controlPort}`,
    "CookieAuthentication 0",
    `DataDirectory ${dataDir}`,
    "AvoidDiskWrites 1",
    "Log notice stdout",
  ];
  if (geoipFile && fs.existsSync(geoipFile)) lines.push(`GeoIPFile ${geoipFile}`);
  if (geoip6File && fs.existsSync(geoip6File)) lines.push(`GeoIPv6File ${geoip6File}`);
  return lines.join("\n") + "\n";
}

function sendControlCommand(controlPort, command, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const sock = net.connect(controlPort, "127.0.0.1");
    let settled = false;
    let out = "";
    const finish = (ok, data = "") => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve({ ok, data });
    };
    const timer = setTimeout(() => finish(false, "control-timeout"), timeoutMs);
    sock.on("connect", () => {
      sock.write(`AUTHENTICATE ""\r\n${command}\r\nQUIT\r\n`);
    });
    sock.on("data", (chunk) => {
      out += chunk.toString("utf8");
      if (out.includes("250 closing connection") || out.includes("250 OK")) {
        clearTimeout(timer);
        finish(true, out);
      }
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      finish(false, err.message);
    });
  });
}

function fetchExitIpOverSocks5(socksPort, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const sock = net.connect(socksPort, "127.0.0.1");
    let settled = false;
    let stage = "greeting";
    let buf = Buffer.alloc(0);
    const finish = (ip) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(ip || "");
    };
    const timer = setTimeout(() => finish(""), timeoutMs);
    sock.on("connect", () => {
      sock.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    sock.on("data", (chunk) => {
      if (stage === "tls") return;
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) {
          clearTimeout(timer);
          finish("");
          return;
        }
        buf = buf.slice(2);
        stage = "connect";
        const hostBuf = Buffer.from("api.ipify.org", "utf8");
        const req = Buffer.alloc(7 + hostBuf.length);
        req[0] = 0x05;
        req[1] = 0x01;
        req[2] = 0x00;
        req[3] = 0x03;
        req[4] = hostBuf.length;
        hostBuf.copy(req, 5);
        req.writeUInt16BE(443, 5 + hostBuf.length);
        sock.write(req);
      } else if (stage === "connect") {
        if (buf.length < 4) return;
        const atyp = buf[3];
        const need = atyp === 1 ? 10 : atyp === 4 ? 22 : buf.length >= 5 ? 7 + buf[4] : 999;
        if (buf.length < need) return;
        if (buf[1] !== 0x00) {
          clearTimeout(timer);
          finish("");
          return;
        }
        stage = "tls";
        const tlsSock = tls.connect({ socket: sock, servername: "api.ipify.org", timeout: timeoutMs }, () => {
          tlsSock.write("GET / HTTP/1.1\r\nHost: api.ipify.org\r\nConnection: close\r\n\r\n");
        });
        let resp = "";
        tlsSock.on("data", (d) => { resp += d.toString("utf8"); });
        tlsSock.on("end", () => {
          clearTimeout(timer);
          const body = resp.split(/\r?\n\r?\n/).slice(1).join("\n").trim();
          finish(/^\d{1,3}(?:\.\d{1,3}){3}$/.test(body) ? body : "");
        });
        tlsSock.on("error", () => {
          clearTimeout(timer);
          finish("");
        });
      }
    });
    sock.on("error", () => {
      clearTimeout(timer);
      finish("");
    });
  });
}

class TorManager {
  constructor({ dataDir, binaryPath = "", onLog = () => {} } = {}) {
    this.dataDir = dataDir || path.join(os.homedir(), ".opencode-studio", "tor-data");
    this.binaryPath = binaryPath;
    this.onLog = typeof onLog === "function" ? onLog : () => {};
    this.socksPort = DEFAULT_SOCKS_PORT;
    this.controlPort = DEFAULT_CONTROL_PORT;
    this.proc = null;
    this.bootstrapped = false;
    this.burnedIps = new Set();
    this.currentIp = "";
  }

  isAvailable() {
    return Boolean(resolveTorBinary(this.binaryPath));
  }

  markBurned(ip) {
    if (!ip) return;
    if (this.burnedIps.size >= 200) {
      const first = this.burnedIps.values().next().value;
      if (first) this.burnedIps.delete(first);
    }
    this.burnedIps.add(ip);
  }

  async ensureStarted(timeoutMs = 45000) {
    if (this.proc && !this.proc.killed && this.bootstrapped) {
      return { ok: true };
    }
    const bin = resolveTorBinary(this.binaryPath);
    if (!bin) return { ok: false, reason: "tor-binary-missing" };

    fs.mkdirSync(this.dataDir, { recursive: true });
    const baseDir = path.resolve(path.dirname(bin), "..");
    const torrcPath = path.join(this.dataDir, "torrc");
    const torrc = buildTorrcContent({
      socksPort: this.socksPort,
      controlPort: this.controlPort,
      dataDir: this.dataDir,
      geoipFile: path.join(baseDir, "data", "geoip"),
      geoip6File: path.join(baseDir, "data", "geoip6"),
    });
    fs.writeFileSync(torrcPath, torrc, "utf8");

    await this.stop();
    await new Promise((r) => setTimeout(r, 300));

    return new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        done({ ok: false, reason: "tor-bootstrap-timeout" });
      }, timeoutMs);

      this.bootstrapped = false;
      this.proc = spawn(bin, ["-f", torrcPath], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      const handleLine = (chunk) => {
        const text = chunk.toString("utf8");
        for (const line of text.split(/\r?\n/)) {
          const pct = parseBootstrapProgress(line);
          if (pct === 100) {
            this.bootstrapped = true;
            this.onLog(`[tor] bootstrapped 100% (socks5://127.0.0.1:${this.socksPort})`);
            done({ ok: true });
          }
        }
      };

      this.proc.stdout.on("data", handleLine);
      this.proc.stderr.on("data", handleLine);
      this.proc.once("exit", (code) => {
        this.bootstrapped = false;
        this.proc = null;
        done({ ok: false, reason: `tor-exited-${code}` });
      });
    });
  }

  async rotate({ maxAttempts = 6 } = {}) {
    const startRes = await this.ensureStarted();
    if (!startRes.ok) return startRes;

    for (let i = 0; i < maxAttempts; i++) {
      if (i > 0 || this.currentIp) {
        await sendControlCommand(this.controlPort, "SIGNAL NEWNYM");
        await new Promise((r) => setTimeout(r, 4000));
      }
      const exitIp = await fetchExitIpOverSocks5(this.socksPort, 8000);
      if (!exitIp) {
        this.onLog(`[tor] attempt ${i + 1}: no exit IP`);
        continue;
      }
      if (this.burnedIps.has(exitIp)) {
        this.onLog(`[tor] skipping burned IP ${exitIp}`);
        continue;
      }
      this.currentIp = exitIp;
      return {
        ok: true,
        socksUrl: `socks5://127.0.0.1:${this.socksPort}`,
        exitIp,
      };
    }

    return { ok: false, reason: "tor-no-clean-exit" };
  }

  async stop() {
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill();
      } catch {
        // Ignore kill errors
      }
    }
    this.proc = null;
    this.bootstrapped = false;
  }
}

module.exports = {
  TorManager,
  buildTorrcContent,
  parseBootstrapProgress,
  resolveTorBinary,
};
