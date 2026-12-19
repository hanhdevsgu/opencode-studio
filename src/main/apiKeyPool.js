const fs = require("node:fs");
const path = require("node:path");

function parseApiKeyList(rawText) {
  const seen = new Set();
  const keys = [];
  for (const rawLine of String(rawText || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    const match = trimmed.match(/\b((?:oc_sk_|sk-or-v1-|sk-)[A-Za-z0-9_-]{12,})\b/);
    if (!match) continue;
    const token = match[1];
    if (seen.has(token)) continue;
    seen.add(token);
    keys.push(token);
  }
  return keys;
}

function classifyApiKey(key) {
  const k = String(key || "");
  if (k.startsWith("oc_sk_")) return "opencode";
  if (k.startsWith("sk-or-v1-")) return "openrouter";
  return "openai";
}

function getActiveApiKey(rawText, index = 0) {
  const keys = parseApiKeyList(rawText);
  if (keys.length === 0) return { key: "", index: 0, total: 0, provider: "" };
  const safeIdx = ((Number(index) || 0) % keys.length + keys.length) % keys.length;
  const key = keys[safeIdx];
  return { key, index: safeIdx, total: keys.length, provider: classifyApiKey(key) };
}

function getActiveApiKeyEnv(rawText, index = 0) {
  const active = getActiveApiKey(rawText, index);
  if (!active.key) return {};
  if (active.provider === "opencode") return { OPENCODE_API_KEY: active.key };
  if (active.provider === "openrouter") return { OPENROUTER_API_KEY: active.key };
  return { OPENAI_API_KEY: active.key };
}

function applyApiKeyToOpenCodeConfig(configPath, rawText, index = 0) {
  const active = getActiveApiKey(rawText, index);
  let cfg = { $schema: "https://opencode.ai/config.json" };
  try {
    if (fs.existsSync(configPath)) {
      cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    }
  } catch {
    // use default
  }
  if (cfg && cfg.provider) {
    delete cfg.provider.opencode;
    delete cfg.provider.openrouter;
    if (Object.keys(cfg.provider).length === 0) delete cfg.provider;
  }
  if (active.key && (active.provider === "opencode" || active.provider === "openrouter")) {
    cfg.provider = cfg.provider || {};
    cfg.provider[active.provider] = {
      options: { apiKey: active.key },
    };
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return active;
}

module.exports = {
  parseApiKeyList,
  classifyApiKey,
  getActiveApiKey,
  getActiveApiKeyEnv,
  applyApiKeyToOpenCodeConfig,
};
