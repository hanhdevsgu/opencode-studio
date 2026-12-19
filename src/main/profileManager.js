const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PROFILE_ROOT = path.join(os.homedir(), ".opencode-studio");
const CONFIG_HOME = path.join(PROFILE_ROOT, "config");
const OPENCODE_CONFIG_DIR = path.join(CONFIG_HOME, "opencode");
const DATA_HOME = path.join(PROFILE_ROOT, "data");
const CACHE_HOME = path.join(PROFILE_ROOT, "cache");
const STATE_HOME = path.join(PROFILE_ROOT, "state");
const STUDIO_SETTINGS_PATH = path.join(PROFILE_ROOT, "studio-settings.json");

const DEFAULT_OPENCODE_CONFIG = {
  $schema: "https://opencode.ai/config.json",
};

const DEFAULT_STUDIO_SETTINGS = {
  port: 28900,
  autoRotateSeconds: 0,
  rotationMode: "round-robin",
  proxyEnabled: false,
  proxiesRaw: "",
  cliPathOverride: "",
};

function ensureProfileDirs() {
  for (const dir of [OPENCODE_CONFIG_DIR, DATA_HOME, CACHE_HOME, STATE_HOME]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const configPath = path.join(OPENCODE_CONFIG_DIR, "opencode.json");
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(DEFAULT_OPENCODE_CONFIG, null, 2) + "\n", "utf8");
  }
  if (!fs.existsSync(STUDIO_SETTINGS_PATH)) {
    fs.writeFileSync(STUDIO_SETTINGS_PATH, JSON.stringify(DEFAULT_STUDIO_SETTINGS, null, 2) + "\n", "utf8");
  }
}

function getIsolatedXdgEnv(baseEnv = process.env) {
  ensureProfileDirs();
  return {
    ...baseEnv,
    XDG_CONFIG_HOME: CONFIG_HOME,
    XDG_DATA_HOME: DATA_HOME,
    XDG_CACHE_HOME: CACHE_HOME,
    XDG_STATE_HOME: STATE_HOME,
  };
}

function readStudioSettings() {
  ensureProfileDirs();
  try {
    const raw = fs.readFileSync(STUDIO_SETTINGS_PATH, "utf8");
    return { ...DEFAULT_STUDIO_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_STUDIO_SETTINGS };
  }
}

function writeStudioSettings(nextSettings) {
  ensureProfileDirs();
  const merged = { ...DEFAULT_STUDIO_SETTINGS, ...nextSettings };
  fs.writeFileSync(STUDIO_SETTINGS_PATH, JSON.stringify(merged, null, 2) + "\n", "utf8");
  return merged;
}

function readOpenCodeConfigText() {
  ensureProfileDirs();
  return fs.readFileSync(path.join(OPENCODE_CONFIG_DIR, "opencode.json"), "utf8");
}

function writeOpenCodeConfigText(text) {
  ensureProfileDirs();
  JSON.parse(text);
  fs.writeFileSync(path.join(OPENCODE_CONFIG_DIR, "opencode.json"), text, "utf8");
}

function readAgentsMdText() {
  ensureProfileDirs();
  const p = path.join(OPENCODE_CONFIG_DIR, "AGENTS.md");
  if (!fs.existsSync(p)) return "";
  return fs.readFileSync(p, "utf8");
}

function writeAgentsMdText(text) {
  ensureProfileDirs();
  const p = path.join(OPENCODE_CONFIG_DIR, "AGENTS.md");
  if (!text || !text.trim()) {
    if (fs.existsSync(p)) fs.unlinkSync(p);
    return;
  }
  fs.writeFileSync(p, text, "utf8");
}

module.exports = {
  PROFILE_ROOT,
  OPENCODE_CONFIG_DIR,
  ensureProfileDirs,
  getIsolatedXdgEnv,
  readStudioSettings,
  writeStudioSettings,
  readOpenCodeConfigText,
  writeOpenCodeConfigText,
  readAgentsMdText,
  writeAgentsMdText,
};
