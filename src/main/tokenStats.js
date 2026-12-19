const { execFile } = require("node:child_process");
const { getIsolatedXdgEnv } = require("./profileManager");

function sumStatsTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return 0;
  const input = Number(tokens.input) || 0;
  const output = Number(tokens.output) || 0;
  const reasoning = Number(tokens.reasoning) || 0;
  const cacheRead = Number(tokens.cache?.read) || 0;
  const cacheWrite = Number(tokens.cache?.write) || 0;
  return input + output + reasoning + cacheRead + cacheWrite;
}

function formatTokenCount(count) {
  const n = Math.max(0, Number(count) || 0);
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}b`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

class IpTokenTracker {
  constructor() {
    this.trackedIps = 1;
    this.baseline = null;
    this.latestAllTime = {
      total: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
    };
  }

  update(allTime) {
    if (!allTime) return this.getSnapshot();
    this.latestAllTime = {
      total: Number(allTime.total) || 0,
      input: Number(allTime.input) || 0,
      output: Number(allTime.output) || 0,
      reasoning: Number(allTime.reasoning) || 0,
      cacheRead: Number(allTime.cacheRead) || 0,
    };
    if (!this.baseline) {
      this.baseline = { ...this.latestAllTime };
    }
    return this.getSnapshot();
  }

  onIpRotated() {
    this.trackedIps += 1;
    this.baseline = { ...this.latestAllTime };
    return this.getSnapshot();
  }

  getSnapshot() {
    const base = this.baseline || this.latestAllTime;
    const curInput = Math.max(0, this.latestAllTime.input - base.input);
    const curOutput = Math.max(0, this.latestAllTime.output - base.output);
    const curReasoning = Math.max(0, this.latestAllTime.reasoning - base.reasoning);
    const curCacheRead = Math.max(0, this.latestAllTime.cacheRead - base.cacheRead);
    const curTotal = curInput + curOutput + curReasoning + curCacheRead;

    return {
      allTime: { ...this.latestAllTime },
      currentIp: {
        total: curTotal,
        input: curInput,
        output: curOutput,
        reasoning: curReasoning,
        cacheRead: curCacheRead,
      },
      trackedIps: this.trackedIps,
      pillLabel: `Total ${formatTokenCount(this.latestAllTime.total)} · IP ${formatTokenCount(curTotal)}`,
    };
  }
}

function fetchTokenStats(cliPath, timeoutMs = 8000) {
  return new Promise((resolve) => {
    if (!cliPath) {
      resolve(null);
      return;
    }
    const useShell = cliPath.toLowerCase().endsWith(".cmd") || cliPath === "opencode";
    execFile(
      cliPath,
      ["stats", "--all", "--json"],
      {
        env: getIsolatedXdgEnv(process.env),
        timeout: timeoutMs,
        windowsHide: true,
        shell: useShell,
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        try {
          const parsed = JSON.parse(stdout);
          const total = sumStatsTokens(parsed.tokens);
          resolve({
            total,
            input: Number(parsed.tokens?.input) || 0,
            output: Number(parsed.tokens?.output) || 0,
            reasoning: Number(parsed.tokens?.reasoning) || 0,
            cacheRead: Number(parsed.tokens?.cache?.read) || 0,
            cacheWrite: Number(parsed.tokens?.cache?.write) || 0,
          });
        } catch {
          resolve(null);
        }
      }
    );
  });
}

module.exports = {
  sumStatsTokens,
  formatTokenCount,
  IpTokenTracker,
  fetchTokenStats,
};
