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
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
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
            formatted: formatTokenCount(total),
            input: Number(parsed.tokens?.input) || 0,
            output: Number(parsed.tokens?.output) || 0,
            reasoning: Number(parsed.tokens?.reasoning) || 0,
            cacheRead: Number(parsed.tokens?.cache?.read) || 0,
            cacheWrite: Number(parsed.tokens?.cache?.write) || 0,
            sessions: Number(parsed.sessions) || 0,
            prompts: Number(parsed.prompts) || 0,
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
  fetchTokenStats,
};
