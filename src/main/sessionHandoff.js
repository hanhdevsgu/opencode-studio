const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const BOILERPLATE_USER_RE = /^(?:(?:tiep|tiếp)\s*t[uụ]c(?:\s+[a-z\u00C0-\u024F]{1,4})?|tiept\s*uc(?:\s+[a-z]{1,4})?|hi|hello|alo|ok|continue|next|test)$/i;

/**
 * Load persisted oldSessionId -> newSessionId handoff mappings from disk.
 */
function loadHandoffAliases(filePath) {
  const map = new Map();
  if (!filePath || !fs.existsSync(filePath)) return map;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) {
        if (k && typeof v === "string" && v && k !== v) {
          map.set(k, v);
        }
      }
    }
  } catch {
    // Ignore corrupt alias file and start clean.
  }
  return map;
}

/**
 * Persist the most recent 200 handoff mappings atomically to disk.
 */
function saveHandoffAliases(filePath, aliasMap) {
  if (!filePath || !(aliasMap instanceof Map)) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const entries = [...aliasMap.entries()].slice(-200);
    const obj = Object.fromEntries(entries);
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Ignore persistence failure on locked/readonly disk.
  }
}

function normalizeCompactText(text, maxLen = 600) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}...` : clean;
}

function isMeaningfulUserText(text) {
  const clean = normalizeCompactText(text, 2000);
  if (!clean) return false;
  if (BOILERPLATE_USER_RE.test(clean)) return false;
  if (/^The environment you are running in is now:/i.test(clean)) return false;
  if (/^The server restarted while you were working\./i.test(clean)) return false;
  if (/^Code Mode catalog updated\./i.test(clean)) return false;
  if (/^Phien cu \(ses_[^)]+\)/i.test(clean)) return false;
  return true;
}

function collectSessionRecords(db, sessionId) {
  const msgRows = db
    .prepare("SELECT id, time_created, data FROM session_message WHERE session_id = ? ORDER BY time_created ASC")
    .all(sessionId);
  const errorMsgIds = new Set();
  const userPrompts = [];
  for (const row of msgRows) {
    let parsed;
    try {
      parsed = JSON.parse(row.data);
    } catch {
      continue;
    }
    if (parsed?.finish === "error" || parsed?.error || parsed?.outcome === "failed") {
      errorMsgIds.add(row.id);
      continue;
    }
    if (typeof parsed?.text === "string" && isMeaningfulUserText(parsed.text)) {
      userPrompts.push(normalizeCompactText(parsed.text, 900));
    }
  }

  const partRows = db
    .prepare("SELECT message_id, time_created, data FROM session_part WHERE session_id = ? ORDER BY time_created DESC LIMIT 60")
    .all(sessionId);

  const assistantTexts = [];
  const toolSummaries = [];
  for (const row of partRows) {
    if (errorMsgIds.has(row.message_id)) continue;
    let part;
    try {
      part = JSON.parse(row.data);
    } catch {
      continue;
    }
    if (part?.type === "text" && typeof part.text === "string") {
      const clean = normalizeCompactText(part.text, 650);
      if (clean && assistantTexts.length < 3) {
        assistantTexts.push(clean);
      }
    } else if (part?.type === "tool" && part?.state?.status === "completed") {
      const toolName = String(part.name || "tool");
      const input = part.state.input && typeof part.state.input === "object" ? part.state.input : {};
      const targetHint = input.filePath || input.path || input.command || input.workdir || "";
      const contentArr = Array.isArray(part.state.content) ? part.state.content : [];
      const outSnippet = contentArr
        .filter((c) => c && typeof c.text === "string")
        .map((c) => c.text)
        .join(" ");
      const summary = [
        toolName,
        targetHint ? `(${normalizeCompactText(targetHint, 140)})` : "",
        outSnippet ? `-> ${normalizeCompactText(outSnippet, 180)}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      if (summary && toolSummaries.length < 8) {
        toolSummaries.push(summary);
      }
    }
  }
  return { userPrompts, assistantTexts, toolSummaries };
}

/**
 * Extract rich task context (original goal, recent follow-ups, tool calls, and assistant replies)
 * directly from OpenCode's SQLite database across optional ancestor sessions so a continued session never starts blank.
 */
function extractSessionHandoffContext(dbPath, sessionId, { ancestorIds = [], maxChars = 4200 } = {}) {
  if (!dbPath || !sessionId || !fs.existsSync(dbPath)) return "";
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const orderedIds = [...new Set([...(Array.isArray(ancestorIds) ? ancestorIds : []), sessionId].filter(Boolean))];
    const userPrompts = [];
    let toolSummaries = [];
    let assistantTexts = [];

    for (const sid of orderedIds) {
      const rec = collectSessionRecords(db, sid);
      for (const p of rec.userPrompts) {
        if (!userPrompts.includes(p)) userPrompts.push(p);
      }
      if (rec.toolSummaries.length > 0) toolSummaries = rec.toolSummaries;
      if (rec.assistantTexts.length > 0) assistantTexts = rec.assistantTexts;
    }

    const sections = [];
    if (userPrompts.length > 0) {
      sections.push(`[Muc tieu goc cua user]: ${userPrompts[0]}`);
      const followUps = userPrompts.slice(1).slice(-3);
      if (followUps.length > 0) {
        sections.push(`[Cac yeu cau bo sung]:\n- ${followUps.join("\n- ")}`);
      }
    }
    if (toolSummaries.length > 0) {
      sections.push(`[Thao tac & file da chay gan nhat]:\n- ${toolSummaries.slice().reverse().join("\n- ")}`);
    }
    if (assistantTexts.length > 0) {
      sections.push(`[Phan hoi cuoi cua assistant]:\n${assistantTexts.slice().reverse().join("\n---\n")}`);
    }

    let combined = sections.join("\n\n").trim();
    if (combined.length > maxChars) {
      combined = `${combined.slice(0, maxChars)}\n...(truncated)`;
    }
    return combined;
  } catch {
    return "";
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Check OpenCode SQLite history to tell whether a session has repeatedly failed with
 * gateway free-usage caps at the tail of its history and should hand off right after IP rotation.
 */
function isSessionLikelyCapped(dbPath, sessionId) {
  if (!dbPath || !sessionId || !fs.existsSync(dbPath)) return false;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const sessionRow = db
      .prepare("SELECT tokens_input FROM session_v2 WHERE id = ?")
      .get(sessionId);
    const tokensInput = Number(sessionRow?.tokens_input) || 0;
    const { tailQuotaErrors } = readAssistantTailState(db, sessionId);
    return tailQuotaErrors >= 2 && (tokensInput >= 20000 || tailQuotaErrors >= 3);
  } catch {
    return false;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function readAssistantTailState(db, sessionId) {
  const msgRows = db
    .prepare("SELECT id, type, data FROM session_message WHERE session_id = ? ORDER BY time_created DESC LIMIT 24")
    .all(sessionId);
  let latestNonErrorAssistantId = "";
  let tailQuotaErrors = 0;
  let lastAssistantWasError = false;
  let seenAssistant = false;
  for (const row of msgRows) {
    if (row.type !== "assistant") continue;
    let parsed;
    try {
      parsed = JSON.parse(row.data || "{}");
    } catch {
      continue;
    }
    const isErr = Boolean(parsed?.error || parsed?.finish === "error" || parsed?.outcome === "failed");
    if (!seenAssistant) {
      seenAssistant = true;
      lastAssistantWasError = isErr;
    }
    if (!isErr) {
      latestNonErrorAssistantId = String(row.id || "");
      break;
    }
    const errBlob = parsed?.error ? JSON.stringify(parsed.error) : "";
    if (/free-limit|QuotaExceeded|FreeUsageLimit|Free usage limit|used today's free messages/i.test(errBlob)) {
      tailQuotaErrors += 1;
    }
  }
  return { latestNonErrorAssistantId, tailQuotaErrors, lastAssistantWasError };
}

/**
 * Inspect recent assistant messages in SQLite to track whether the session made clean progress
 * since the last quota error, without ever forcing a session switch.
 */
function getSessionProgressState(dbPath, sessionId) {
  const empty = { latestNonErrorAssistantId: "", tailQuotaErrors: 0, lastAssistantWasError: false };
  if (!dbPath || !sessionId || !fs.existsSync(dbPath)) return empty;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return readAssistantTailState(db, sessionId);
  } catch {
    return empty;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

module.exports = {
  loadHandoffAliases,
  saveHandoffAliases,
  extractSessionHandoffContext,
  isSessionLikelyCapped,
  getSessionProgressState,
  isMeaningfulUserText,
};
