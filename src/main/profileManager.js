const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { execFileSync } = require("node:child_process");

const PROFILE_ROOT = path.join(os.homedir(), ".opencode-studio");
const CONFIG_HOME = path.join(PROFILE_ROOT, "config");
const OPENCODE_CONFIG_DIR = path.join(CONFIG_HOME, "opencode");
const DATA_HOME = path.join(PROFILE_ROOT, "data");
const CACHE_HOME = path.join(PROFILE_ROOT, "cache");
const STATE_HOME = path.join(PROFILE_ROOT, "state");
const STUDIO_SETTINGS_PATH = path.join(PROFILE_ROOT, "studio-settings.json");
const SERVICE_JSON_PATH = path.join(OPENCODE_CONFIG_DIR, "service.json");
const AGENTS_DRAFT_PATH = path.join(PROFILE_ROOT, "agents-draft.md");
const ACTIVE_AGENTS_PATH = path.join(OPENCODE_CONFIG_DIR, "AGENTS.md");

const DEFAULT_OPENCODE_CONFIG = {
  $schema: "https://opencode.ai/config.json",
};

function getMachineUuidForDeepAi() {
  if (process.platform === "win32") {
    try {
      const regOut = execFileSync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { encoding: "utf8", windowsHide: true, timeout: 2000 }
      );
      const m = regOut.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      if (m) return m[0].toLowerCase();
    } catch {
      // Fallback below
    }
  }
  return crypto
    .createHash("sha256")
    .update(`${os.hostname()}:${os.userInfo().username}`)
    .digest("hex")
    .slice(0, 32);
}

function buildDeepAiHeaders() {
  const seed = getMachineUuidForDeepAi();
  const instance = crypto.createHash("md5").update(seed).digest("hex");
  const machine = crypto.createHash("sha256").update(seed).digest("hex");
  return {
    "X-DeepAI-Code-Theos": "8",
    "X-DeepAI-Code-Instance": instance,
    "X-DeepAI-Code-Machine": machine,
  };
}

function ensureInfiniteProvidersConfig(configPath) {
  let cfg = { ...DEFAULT_OPENCODE_CONFIG };
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed === "object") cfg = parsed;
    }
  } catch {
    cfg = { ...DEFAULT_OPENCODE_CONFIG };
  }
  if (!cfg.providers || typeof cfg.providers !== "object") {
    cfg.providers = {};
  }
  let changed = false;
  if (!cfg.providers.deepai) {
    cfg.providers.deepai = {
      name: "DeepAI",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: "https://api.deepai.org/deepai_code",
        provider: "deepai",
      },
      models: {},
      headers: buildDeepAiHeaders(),
      compatibility: {
        supportsDeveloperRole: false,
      },
    };
    changed = true;
  }
  if (!cfg.providers.omniroute) {
    cfg.providers.omniroute = {
      name: "OmniRoute",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        provider: "omniroute",
      },
      models: {},
    };
    changed = true;
  }
  if (changed || !fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  }
}

const DEFAULT_STUDIO_SETTINGS = {
  port: 28900,
  autoRotateSeconds: 0,
  autoRotateOnLimit: true,
  autoRotateStrategy: "warp",
  rotationMode: "round-robin",
  proxyEnabled: false,
  proxiesRaw: "",
  proxyXoayKey: "",
  agentsEnabled: false,
  cliPathOverride: "",
  videoEnabled: false,
  videoOpacity: 0.28,
  videoVolume: 0.25,
  videoMuted: false,
  videoTime: 0,
  videoPathOverride: "",
  youtubeVideoId: "",
  lastYoutubeUrl: "",
  cachedStream: null,
};

function ensureProfileDirs() {
  for (const dir of [OPENCODE_CONFIG_DIR, DATA_HOME, CACHE_HOME, STATE_HOME]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const configPath = path.join(OPENCODE_CONFIG_DIR, "opencode.json");
  ensureInfiniteProvidersConfig(configPath);
  if (!fs.existsSync(STUDIO_SETTINGS_PATH)) {
    fs.writeFileSync(STUDIO_SETTINGS_PATH, JSON.stringify(DEFAULT_STUDIO_SETTINGS, null, 2) + "\n", "utf8");
  }
  if (!fs.existsSync(AGENTS_DRAFT_PATH) && fs.existsSync(ACTIVE_AGENTS_PATH)) {
    fs.copyFileSync(ACTIVE_AGENTS_PATH, AGENTS_DRAFT_PATH);
  }
}

function getIsolatedXdgEnv(baseEnv = process.env) {
  ensureProfileDirs();
  return {
    ...baseEnv,
    HOME: PROFILE_ROOT,
    USERPROFILE: PROFILE_ROOT,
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
  if (fs.existsSync(AGENTS_DRAFT_PATH)) {
    return fs.readFileSync(AGENTS_DRAFT_PATH, "utf8");
  }
  if (fs.existsSync(ACTIVE_AGENTS_PATH)) {
    return fs.readFileSync(ACTIVE_AGENTS_PATH, "utf8");
  }
  return "";
}

function syncActiveAgentsMd(enabled, text) {
  ensureProfileDirs();
  if (typeof text === "string") {
    fs.writeFileSync(AGENTS_DRAFT_PATH, text, "utf8");
  }
  const content = typeof text === "string" ? text : readAgentsMdText();
  if (enabled && content.trim()) {
    fs.writeFileSync(ACTIVE_AGENTS_PATH, content, "utf8");
    return true;
  }
  if (fs.existsSync(ACTIVE_AGENTS_PATH)) {
    fs.unlinkSync(ACTIVE_AGENTS_PATH);
  }
  return false;
}

function writeAgentsMdText(text, enabled = true) {
  return syncActiveAgentsMd(enabled, text);
}

function ensureServiceAuth(port = 28900) {
  ensureProfileDirs();
  let data = {};
  if (fs.existsSync(SERVICE_JSON_PATH)) {
    try {
      data = JSON.parse(fs.readFileSync(SERVICE_JSON_PATH, "utf8")) || {};
    } catch {
      data = {};
    }
  }
  if (!data.password || data.password === "studio-local-secret-check") {
    data.password = crypto.randomBytes(24).toString("base64url");
  }
  data.port = Number(port) || 28900;
  fs.writeFileSync(SERVICE_JSON_PATH, JSON.stringify(data, null, 2) + "\n", "utf8");
  return data.password;
}

function resetProfileToClean() {
  ensureProfileDirs();
  fs.writeFileSync(
    path.join(OPENCODE_CONFIG_DIR, "opencode.json"),
    JSON.stringify(DEFAULT_OPENCODE_CONFIG, null, 2) + "\n",
    "utf8"
  );
  if (fs.existsSync(AGENTS_DRAFT_PATH)) fs.unlinkSync(AGENTS_DRAFT_PATH);
  if (fs.existsSync(ACTIVE_AGENTS_PATH)) fs.unlinkSync(ACTIVE_AGENTS_PATH);
  const resetSettings = { ...DEFAULT_STUDIO_SETTINGS };
  fs.writeFileSync(STUDIO_SETTINGS_PATH, JSON.stringify(resetSettings, null, 2) + "\n", "utf8");
  return resetSettings;
}

module.exports = {
  PROFILE_ROOT,
  OPENCODE_CONFIG_DIR,
  DATA_HOME,
  STATE_HOME,
  ACTIVE_AGENTS_PATH,
  ensureProfileDirs,
  ensureServiceAuth,
  getIsolatedXdgEnv,
  readStudioSettings,
  writeStudioSettings,
  readOpenCodeConfigText,
  writeOpenCodeConfigText,
  readAgentsMdText,
  writeAgentsMdText,
  syncActiveAgentsMd,
  resetProfileToClean,
};
