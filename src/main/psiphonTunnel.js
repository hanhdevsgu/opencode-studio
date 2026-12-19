const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn, execFile } = require("node:child_process");
const { probeHttpProxyForOpenCode } = require("./publicProxyPool");

const CLIENT_VERSION = "45";
const PROPAGATION_CHANNEL_ID = "92AACC5BABE0944C";
const SPONSOR_ID = "1BC527D3D09985CF";
const REMOTE_SERVER_LIST_SIGNATURE_PUBLIC_KEY =
  "MIICIDANBgkqhkiG9w0BAQEFAAOCAg0AMIICCAKCAgEAt7Ls+/39r+T6zNW7GiVpJfzq/xvL9SBH5rIFnk0RXYEYavax3WS6HOD35eTAqn8AniOwiH+DOkvgSKF2caqk/y1dfq47Pdymtwzp9ikpB1C5OfAysXzBiwVJlCdajBKvBZDerV1cMvRzCKvKwRmvDmHgphQQ7WfXIGbRbmmk6opMBh3roE42KcotLFtqp0RRwLtcBRNtCdsrVsjiI1Lqz/lH+T61sGjSjQ3CHMuZYSQJZo/KrvzgQXpkaCTdbObxHqb6/+i1qaVOfEsvjoiyzTxJADvSytVtcTjijhPEV6XskJVHE1Zgl+7rATr/pDQkw6DPCNBS1+Y6fy7GstZALQXwEDN/qhQI9kWkHijT8ns+i1vGg00Mk/6J75arLhqcodWsdeG/M/moWgqQAnlZAGVtJI1OgeF5fsPpXu4kctOfuZlGjVZXQNW34aOzm8r8S0eVZitPlbhcPiR4gT/aSMz/wd8lZlzZYsje/Jr8u/YtlwjjreZrGRmG8KMOzukV3lLmMppXFMvl4bxv6YFEmIuTsOhbLTwFgh7KYNjodLj/LsqRVfwz31PgWQFTEPICV7GCvgVlPRxnofqKSjgTWI4mxDhBpVcATvaoBl1L/6WLbFvBsoAUBItWwctO2xalKxF5szhGm8lccoc5MZr8kfE0uxMgsxz4er68iCID+rsCAQM=";
const SERVER_ENTRY_SIGNATURE_PUBLIC_KEY = "sHuUVTWaRyh5pZwy4UguSgkwmBe0EHtJJkoF5WrxmvA=";

const REMOTE_SERVER_LIST_URLS = [
  { URL: "aHR0cHM6Ly9zMy5hbWF6b25hd3MuY29tL3BzaXBob24vd2ViL21qcjQtcDIzci1wdXdsL3NlcnZlcl9saXN0X2NvbXByZXNzZWQ=", OnlyAfterAttempts: 0, SkipVerify: false },
  { URL: "aHR0cHM6Ly93d3cucmFjZWVnZ3V4ZGFzLmNvbS93ZWIvbWpyNC1wMjNyLXB1d2wvc2VydmVyX2xpc3RfY29tcHJlc3NlZA==", OnlyAfterAttempts: 2, SkipVerify: true },
  { URL: "aHR0cHM6Ly93d3cuc3lzdGVtc2FmYXJpdW5pdmVyc2l0eWRlYnQuY29tL3dlYi9tanI0LXAyM3ItcHV3bC9zZXJ2ZXJfbGlzdF9jb21wcmVzc2Vk", OnlyAfterAttempts: 2, SkipVerify: true },
  { URL: "aHR0cHM6Ly93d3cuYmxvZ3NmbWNhbmNlcmNpdGl6ZW4uY29tL3dlYi9tanI0LXAyM3ItcHV3bC9zZXJ2ZXJfbGlzdF9jb21wcmVzc2Vk", OnlyAfterAttempts: 2, SkipVerify: true },
];

const OBFUSCATED_SERVER_LIST_ROOT_URLS = [
  { URL: "aHR0cHM6Ly9zMy5hbWF6b25hd3MuY29tL3BzaXBob24vd2ViL21qcjQtcDIzci1wdXdsL29zbA==", OnlyAfterAttempts: 0, SkipVerify: false },
  { URL: "aHR0cHM6Ly93d3cucmFjZWVnZ3V4ZGFzLmNvbS93ZWIvbWpyNC1wMjNyLXB1d2wvb3Ns", OnlyAfterAttempts: 2, SkipVerify: true },
  { URL: "aHR0cHM6Ly93d3cuc3lzdGVtc2FmYXJpdW5pdmVyc2l0eWRlYnQuY29tL3dlYi9tanI0LXAyM3ItcHV3bC9vc2w=", OnlyAfterAttempts: 2, SkipVerify: true },
  { URL: "aHR0cHM6Ly93d3cuYmxvZ3NmbWNhbmNlcmNpdGl6ZW4uY29tL3dlYi9tanI0LXAyM3ItcHV3bC9vc2w=", OnlyAfterAttempts: 2, SkipVerify: true },
];

const DEFAULT_REGIONS = [
  "", "SG", "JP", "NL", "DE", "GB", "US", "CA", "SE", "CH", "RO", "PL", "CZ",
  "AT", "AU", "BE", "DK", "ES", "FI", "FR", "ID", "IN", "IT", "RS",
];

function checkPortListening(port, host = "127.0.0.1", timeoutMs = 250) {
  return new Promise((resolve) => {
    const s = net.connect(port, host);
    s.setTimeout(timeoutMs);
    s.on("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
    s.on("timeout", () => {
      s.destroy();
      resolve(false);
    });
  });
}

function fetchExitIpViaProxy(proxyUrl, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(
      "curl.exe",
      ["-s", "--proxy", proxyUrl, "--max-time", String(Math.ceil(timeoutMs / 1000)), "https://api.ipify.org"],
      { windowsHide: true, timeout: timeoutMs + 1000 },
      (err, stdout) => {
        if (err) return resolve("");
        const ip = String(stdout || "").trim();
        resolve(/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) || ip.includes(":") ? ip : "");
      }
    );
  });
}

class PsiphonManager {
  constructor({ dataDir, binDir = "", port = 41892, log = () => {}, probeFn = probeHttpProxyForOpenCode } = {}) {
    this.dataDir = dataDir;
    this.binDir = binDir;
    this.port = port;
    this.log = log;
    this.probeFn = probeFn;
    this.child = null;
    this.regionCursor = 0;
    this.availableRegions = [];
    this.lastExitIp = "";
    this.lastRegion = "";
    this.burnedIps = new Set();
  }

  findCoreExe() {
    const candidates = [
      process.env.OPENCODE_PSIPHON_CORE,
      this.binDir ? path.join(this.binDir, "psiphon-tunnel-core.exe") : "",
      path.join(process.env.LOCALAPPDATA || "", "Programs", "Psiphon3", "psiphon-tunnel-core.exe"),
      path.join(process.env.ProgramFiles || "", "Psiphon3", "psiphon-tunnel-core.exe"),
      path.join(process.env["ProgramFiles(x86)"] || "", "Psiphon3", "psiphon-tunnel-core.exe"),
    ].filter(Boolean);
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) return p;
      } catch {
        // ignore
      }
    }
    return "";
  }

  isAvailable() {
    return Boolean(this.findCoreExe());
  }

  markBurned(ip) {
    if (ip) this.burnedIps.add(ip);
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.kill();
    } catch {
      // ignore
    }
    if (process.platform === "win32" && child.pid) {
      await new Promise((resolve) => {
        execFile("taskkill", ["/F", "/T", "/PID", String(child.pid)], { windowsHide: true }, () => resolve());
      });
    }
  }

  async start({ region = "", timeoutMs = 18000 } = {}) {
    const exe = this.findCoreExe();
    if (!exe) {
      return { ok: false, reason: "psiphon-not-installed" };
    }

    await this.stop();
    fs.mkdirSync(this.dataDir, { recursive: true });
    const configPath = path.join(this.dataDir, "psiphon.config.json");
    const cfg = {
      ClientPlatform: "Windows",
      ClientVersion: CLIENT_VERSION,
      PropagationChannelId: PROPAGATION_CHANNEL_ID,
      SponsorId: SPONSOR_ID,
      RemoteServerListURLs: REMOTE_SERVER_LIST_URLS,
      ObfuscatedServerListRootURLs: OBFUSCATED_SERVER_LIST_ROOT_URLS,
      RemoteServerListSignaturePublicKey: REMOTE_SERVER_LIST_SIGNATURE_PUBLIC_KEY,
      ServerEntrySignaturePublicKey: SERVER_ENTRY_SIGNATURE_PUBLIC_KEY,
      DataRootDirectory: this.dataDir,
      EmitDiagnosticNotices: true,
      UseIndistinguishableTLS: true,
      DisableTactics: false,
      LocalHttpProxyPort: this.port,
      DisableLocalHttpProxy: false,
      LocalSocksProxyPort: 0,
      DisableLocalSocksProxy: true,
    };
    if (region) cfg.EgressRegion = region;
    fs.writeFileSync(configPath, JSON.stringify(cfg));

    let tunnelUp = false;
    const child = spawn(exe, ["-config", configPath, "-formatNotices"], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    this.child = child;

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (/Tunnels\s+\{"count":1\}/.test(text)) {
        tunnelUp = true;
      }
      const m = text.match(/AvailableEgressRegions\s+\{"regions":(\[[^\]]+\])/);
      if (m) {
        try {
          const list = JSON.parse(m[1]);
          if (Array.isArray(list) && list.length > 0) {
            this.availableRegions = list;
          }
        } catch {
          // ignore
        }
      }
    });

    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (child.exitCode !== null || this.child !== child) {
        return { ok: false, reason: "psiphon-exited" };
      }
      if (tunnelUp && (await checkPortListening(this.port))) {
        const httpUrl = `http://127.0.0.1:${this.port}`;
        const exitIp = await fetchExitIpViaProxy(httpUrl, 8000);
        if (!exitIp) {
          return { ok: false, reason: "psiphon-no-egress" };
        }
        return { ok: true, httpUrl, region: region || "auto", exitIp };
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    await this.stop();
    return { ok: false, reason: "psiphon-timeout" };
  }

  async rotate({ maxAttempts = 5 } = {}) {
    if (!this.isAvailable()) {
      return { ok: false, reason: "psiphon-not-installed" };
    }
    if (this.lastExitIp) {
      this.burnedIps.add(this.lastExitIp);
    }

    const pool = this.availableRegions.length > 0
      ? ["", ...this.availableRegions]
      : DEFAULT_REGIONS;

    for (let i = 0; i < maxAttempts; i++) {
      const region = pool[this.regionCursor % pool.length];
      this.regionCursor = (this.regionCursor + 1) % pool.length;
      const res = await this.start({ region });
      if (!res.ok) {
        this.log(`[psiphon] region=${region || "auto"} failed (${res.reason})`);
        continue;
      }
      if (this.burnedIps.has(res.exitIp)) {
        this.log(`[psiphon] region=${res.region} ip=${res.exitIp} already burned, skipping`);
        await this.stop();
        continue;
      }
      const probe = await this.probeFn(res.httpUrl, 6000);
      if (!probe.ok) {
        this.log(`[psiphon] region=${res.region} ip=${res.exitIp} probe=${probe.reason}, skipping`);
        this.burnedIps.add(res.exitIp);
        await this.stop();
        continue;
      }
      this.lastExitIp = res.exitIp;
      this.lastRegion = res.region;
      return res;
    }

    return { ok: false, reason: "psiphon-no-clean-exit" };
  }
}

module.exports = {
  PsiphonManager,
  DEFAULT_REGIONS,
};
