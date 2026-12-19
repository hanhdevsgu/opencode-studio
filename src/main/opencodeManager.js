const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { ensureServiceAuth, getIsolatedXdgEnv } = require("./profileManager");

function resolveOpenCodeCliPath(overridePath = "") {
  if (overridePath && fs.existsSync(overridePath)) {
    return overridePath;
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    process.env.OPENCODE_CLI_PATH,
    path.join(localAppData, "Programs", "OpenCode-Official", "opencode-cli.exe"),
    path.join(localAppData, "Programs", "OpenCode", "opencode-cli.exe"),
    path.join(localAppData, "Programs", "ai.opencode.desktop", "resources", "opencode-cli.exe"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return "opencode";
}

function waitForPort(host, port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.createConnection({ host, port });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() >= deadline) {
          resolve(false);
          return;
        }
        setTimeout(attempt, 250);
      });
    };
    attempt();
  });
}

class OpenCodeServerManager {
  constructor({ onStatus, onLog }) {
    this.onStatus = onStatus || (() => {});
    this.onLog = onLog || (() => {});
    this.child = null;
    this.status = "stopped";
    this.port = 28900;
    this.authToken = "";
    this.cliPath = "";
    this.lastError = null;
  }

  emitStatus() {
    const baseUrl = `http://127.0.0.1:${this.port}`;
    this.onStatus({
      status: this.status,
      port: this.port,
      url: baseUrl,
      authUrl: this.authToken ? `${baseUrl}/#token=${encodeURIComponent(this.authToken)}` : baseUrl,
      cliPath: this.cliPath,
      lastError: this.lastError,
    });
  }

  log(line) {
    const trimmed = String(line || "").trimEnd();
    if (trimmed) {
      this.onLog(trimmed);
    }
  }

  async start({ port, cliPathOverride, proxyRotator }) {
    await this.stop();

    this.port = Number(port) || 28900;
    this.authToken = ensureServiceAuth(this.port);
    this.cliPath = resolveOpenCodeCliPath(cliPathOverride);
    this.lastError = null;
    this.status = "starting";
    this.emitStatus();

    const baseEnv = getIsolatedXdgEnv(process.env);
    const env = proxyRotator ? proxyRotator.buildEnv(baseEnv) : baseEnv;
    const args = ["serve", "--service", "--hostname", "127.0.0.1", "--port", String(this.port), "--print-logs"];

    this.log(`[studio] starting: ${this.cliPath} ${args.join(" ")}`);
    const useShell = this.cliPath.toLowerCase().endsWith(".cmd") || this.cliPath === "opencode";

    let child;
    try {
      child = spawn(this.cliPath, args, {
        cwd: os.homedir(),
        env,
        shell: useShell,
        windowsHide: true,
      });
    } catch (err) {
      this.status = "error";
      this.lastError = err.message;
      this.log(`[studio] spawn failed: ${err.message}`);
      this.emitStatus();
      return false;
    }

    this.child = child;

    child.stdout.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        this.log(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        this.log(line);
      }
    });

    child.on("error", (err) => {
      this.lastError = err.message;
      this.status = "error";
      this.log(`[studio] process error: ${err.message}`);
      this.emitStatus();
    });

    child.on("exit", (code, signal) => {
      const wasExpected = this.status === "stopping" || this.status === "stopped";
      this.child = null;
      if (!wasExpected) {
        this.status = "error";
        this.lastError = `Exited with code ${code ?? signal}`;
        this.log(`[studio] process exited unexpectedly (${this.lastError})`);
      } else {
        this.status = "stopped";
      }
      this.emitStatus();
    });

    const ready = await waitForPort("127.0.0.1", this.port, 15000);
    if (ready && this.child === child) {
      this.status = "running";
      this.emitStatus();
      return true;
    }

    if (this.status === "starting") {
      this.status = "error";
      this.lastError = `Port ${this.port} did not become ready in time`;
      this.emitStatus();
    }
    return false;
  }

  async stop() {
    if (!this.child) {
      this.status = "stopped";
      this.emitStatus();
      return;
    }

    this.status = "stopping";
    this.emitStatus();
    const proc = this.child;
    this.child = null;

    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 2500);

      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });

      try {
        proc.kill();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });

    this.status = "stopped";
    this.emitStatus();
  }
}

module.exports = {
  OpenCodeServerManager,
  resolveOpenCodeCliPath,
};
