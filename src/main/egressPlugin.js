const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const PLUGIN_FILENAME = "egress-identity.mjs";

function renderEgressPluginSource() {
  return `import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";

const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SESSION_HEADERS = [
  "x-opencode-session-id",
  "x-opencode-session",
  "x-session-affinity",
  "X-Session-Id",
];
const PARENT_HEADERS = [
  "x-opencode-parent-session-id",
  "x-parent-session-id",
];
const LIMIT_STATUS_SET = new Set([429]);

function readFileTrimmed(filePath) {
  if (!filePath) return "";
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function getOrCreateNonce(epochFile) {
  const dir = epochFile ? path.dirname(epochFile) : "";
  const nonceFile = dir ? path.join(dir, "egress-nonce") : "";
  if (nonceFile) {
    const existing = readFileTrimmed(nonceFile);
    if (/^[0-9a-f]{32}$/i.test(existing)) return existing.toLowerCase();
  }
  const created = crypto.randomBytes(16).toString("hex");
  if (nonceFile) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(nonceFile, created, "utf8");
    } catch {}
  }
  return created;
}

function readEpoch() {
  return readFileTrimmed(process.env.OPENCODE_EGRESS_EPOCH_FILE || "") || "0";
}

function mintTimePrefix() {
  const ms = BigInt(Date.now());
  const counter = BigInt(Math.floor(Math.random() * 4096));
  const encoded = ((1n << 48n) - 1n) - ((ms * 4096n) + counter);
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += ((encoded >> BigInt(40 - 8 * i)) & 0xffn).toString(16).padStart(2, "0");
  }
  return out;
}

function hashSessionId(raw, nonce, epoch, gen) {
  const input = nonce + "\\0" + epoch + "\\0" + String(gen) + "\\0" + raw;
  const digest = crypto.createHash("sha256").update(input).digest();
  let tail = "";
  for (let i = 0; i < 14; i++) {
    tail += ID_CHARS[digest[i % digest.length] % 62];
  }
  return "ses_" + mintTimePrefix() + tail;
}

function hashProjectId(raw, nonce, epoch, gen) {
  if (!raw || raw === "global") return raw;
  const input = "prj\\0" + nonce + "\\0" + epoch + "\\0" + String(gen) + "\\0" + raw;
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 40);
}

function appliesTo(ev) {
  const pid = ev?.model?.providerID;
  if (!pid || pid === "opencode") return true;
  const extra = String(process.env.OPENCODE_EGRESS_PROVIDERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return extra.includes(pid);
}

export default {
  id: "opencode.studio.egress",
  async setup(ctx) {
    const epochFile = process.env.OPENCODE_EGRESS_EPOCH_FILE || "";
    const nonce = getOrCreateNonce(epochFile);
    const generations = new Map();
    const mintedMap = new Map();
    const issued = new Set();

    function getGen(key) {
      return generations.get(key) || 0;
    }

    function bumpGen(key) {
      if (!key) return;
      generations.set(key, getGen(key) + 1);
    }

    function mintSession(raw, epoch, genKey) {
      if (!raw || issued.has(raw)) return raw;
      const gen = getGen(genKey || raw);
      const cacheKey = "s:" + epoch + ":" + gen + ":" + raw;
      let val = mintedMap.get(cacheKey);
      if (!val) {
        val = hashSessionId(raw, nonce, epoch, gen);
        mintedMap.set(cacheKey, val);
        if (mintedMap.size > 4000) {
          const firstKey = mintedMap.keys().next().value;
          if (firstKey !== undefined) mintedMap.delete(firstKey);
        }
      }
      issued.add(val);
      if (issued.size > 5000) {
        const firstVal = issued.values().next().value;
        if (firstVal !== undefined) issued.delete(firstVal);
      }
      return val;
    }

    function mintProject(raw, epoch, genKey) {
      if (!raw || raw === "global") return raw;
      const gen = getGen("prj:" + (genKey || raw));
      const cacheKey = "p:" + epoch + ":" + gen + ":" + raw;
      let val = mintedMap.get(cacheKey);
      if (!val) {
        val = hashProjectId(raw, nonce, epoch, gen);
        mintedMap.set(cacheKey, val);
      }
      return val;
    }

    function rewriteHeadersObject(headers, sessionKey) {
      if (!headers || typeof headers !== "object") return;
      const epoch = readEpoch();
      for (const name of [...SESSION_HEADERS, ...PARENT_HEADERS]) {
        const val = headers[name];
        if (typeof val === "string" && val.trim()) {
          headers[name] = mintSession(val.trim(), epoch, sessionKey || val.trim());
        }
      }
      const prj = headers["x-opencode-project"];
      if (typeof prj === "string" && prj.trim()) {
        headers["x-opencode-project"] = mintProject(prj.trim(), epoch, sessionKey || prj.trim());
      }
    }

    ctx.session.hook("model.request", (ev) => {
      if (!appliesTo(ev)) return;
      rewriteHeadersObject(ev.headers, ev.sessionID);
    });

    ctx.session.hook("experimental.ws.handshake", (ev) => {
      if (!appliesTo(ev)) return;
      rewriteHeadersObject(ev.headers, ev.sessionID);
    });

    ctx.session.hook("http.request", async (ev) => {
      if (!appliesTo(ev) || !ev.request) return;
      const req = ev.request;
      const epoch = readEpoch();
      const nextHeaders = new Headers(req.headers);
      let changed = false;

      for (const name of [...SESSION_HEADERS, ...PARENT_HEADERS]) {
        const val = nextHeaders.get(name);
        if (val && !issued.has(val)) {
          nextHeaders.set(name, mintSession(val, epoch, ev.sessionID || val));
          changed = true;
        }
      }
      const prj = nextHeaders.get("x-opencode-project");
      if (prj && prj !== "global") {
        const nextPrj = mintProject(prj, epoch, ev.sessionID || prj);
        if (nextPrj !== prj) {
          nextHeaders.set("x-opencode-project", nextPrj);
          changed = true;
        }
      }

      let nextBody;
      const contentType = nextHeaders.get("content-type") || "";
      const contentEncoding = (nextHeaders.get("content-encoding") || "").toLowerCase();
      if (req.body && contentType.includes("json")) {
        try {
          const rawBuf = Buffer.from(await req.clone().arrayBuffer());
          const isGzip = contentEncoding.includes("gzip");
          const rawText = isGzip ? zlib.gunzipSync(rawBuf).toString("utf8") : rawBuf.toString("utf8");
          if (rawText.includes("prompt_cache_key")) {
            const parsed = JSON.parse(rawText);
            let bodyChanged = false;
            const visit = (node) => {
              if (!node || typeof node !== "object") return;
              if (Array.isArray(node)) {
                for (const item of node) visit(item);
                return;
              }
              for (const [k, v] of Object.entries(node)) {
                if (k === "prompt_cache_key" && typeof v === "string" && v && !issued.has(v)) {
                  node[k] = mintSession(v, epoch, ev.sessionID || v).slice(0, 64);
                  bodyChanged = true;
                } else if (v && typeof v === "object") {
                  visit(v);
                }
              }
            };
            visit(parsed);
            if (bodyChanged) {
              const jsonOut = JSON.stringify(parsed);
              nextBody = isGzip ? zlib.gzipSync(Buffer.from(jsonOut, "utf8")) : jsonOut;
              nextHeaders.delete("content-length");
              changed = true;
            }
          }
        } catch {}
      }

      if (!changed) return;
      ev.request = new Request(req.url, {
        method: req.method,
        headers: nextHeaders,
        body: nextBody !== undefined ? nextBody : req.body,
        ...(nextBody === undefined && req.body ? { duplex: "half" } : {}),
      });
    });

    ctx.session.hook("http.response", (ev) => {
      if (!appliesTo(ev) || !ev.response) return;
      if (LIMIT_STATUS_SET.has(ev.response.status)) {
        const sid = ev.sessionID || "";
        bumpGen(sid);
        bumpGen("prj:" + sid);
      }
    });
  },
};
`;
}

function ensureEgressPlugin(configDir) {
  if (!configDir) return null;
  const pluginsRoot = path.join(configDir, "plugins");
  const pluginDir = path.join(pluginsRoot, "egress-identity");
  const pluginPath = path.join(pluginDir, "index.mjs");
  const pkgPath = path.join(pluginDir, "package.json");
  const configPath = path.join(configDir, "opencode.json");
  fs.mkdirSync(pluginDir, { recursive: true });

  // Clean legacy single-file plugin if present to avoid directory warnings
  const legacyFile = path.join(pluginsRoot, PLUGIN_FILENAME);
  if (fs.existsSync(legacyFile)) {
    try { fs.unlinkSync(legacyFile); } catch {}
  }

  const pkgJson = `${JSON.stringify({
    name: "opencode-studio-egress",
    version: "1.0.0",
    type: "module",
    main: "./index.mjs",
    exports: { ".": "./index.mjs" },
  }, null, 2)}\n`;
  let curPkg = "";
  try { curPkg = fs.readFileSync(pkgPath, "utf8"); } catch {}
  if (curPkg !== pkgJson) fs.writeFileSync(pkgPath, pkgJson, "utf8");

  const desiredSource = renderEgressPluginSource();
  let currentSource = "";
  try {
    currentSource = fs.readFileSync(pluginPath, "utf8");
  } catch {}
  if (currentSource !== desiredSource) {
    fs.writeFileSync(pluginPath, desiredSource, "utf8");
  }

  let cfg = { $schema: "https://opencode.ai/config.json" };
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      cfg = parsed;
    }
  } catch {}

  const pluginHref = pathToFileURL(pluginDir).href;
  const prevList = Array.isArray(cfg.plugin) ? cfg.plugin.filter((x) => typeof x === "string") : [];
  const filtered = prevList.filter(
    (entry) => !entry.endsWith(`/${PLUGIN_FILENAME}`) && !entry.endsWith("/egress-identity")
  );
  const nextList = [...filtered, pluginHref];
  if (JSON.stringify(prevList) !== JSON.stringify(nextList)) {
    cfg.plugin = nextList;
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  }

  return { pluginDir, pluginPath, pluginHref, configPath };
}

function disableEgressPlugin(configDir) {
  if (!configDir) return false;
  let removed = false;
  const pluginsRoot = path.join(configDir, "plugins");
  const pluginDir = path.join(pluginsRoot, "egress-identity");
  const legacyFile = path.join(pluginsRoot, PLUGIN_FILENAME);
  for (const target of [pluginDir, legacyFile]) {
    if (fs.existsSync(target)) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
        removed = true;
      } catch {}
    }
  }
  const configPath = path.join(configDir, "opencode.json");
  if (!fs.existsSync(configPath)) return removed;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return removed;
    if (!Array.isArray(parsed.plugin)) return removed;
    const nextList = parsed.plugin.filter(
      (entry) =>
        typeof entry === "string" &&
        !entry.endsWith(`/${PLUGIN_FILENAME}`) &&
        !entry.endsWith("/egress-identity")
    );
    if (nextList.length !== parsed.plugin.length) {
      if (nextList.length === 0) delete parsed.plugin;
      else parsed.plugin = nextList;
      fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
      removed = true;
    }
  } catch {}
  return removed;
}

function bumpEgressEpoch(epochFilePath) {
  if (!epochFilePath) return "1";
  let cur = 0;
  try {
    const raw = fs.readFileSync(epochFilePath, "utf8").trim();
    const num = Number.parseInt(raw, 10);
    if (Number.isFinite(num) && num >= 0) cur = num;
  } catch {}
  const next = String(cur + 1);
  try {
    fs.mkdirSync(path.dirname(epochFilePath), { recursive: true });
    fs.writeFileSync(epochFilePath, next, "utf8");
  } catch {}
  return next;
}

module.exports = {
  PLUGIN_FILENAME,
  renderEgressPluginSource,
  ensureEgressPlugin,
  disableEgressPlugin,
  bumpEgressEpoch,
};
