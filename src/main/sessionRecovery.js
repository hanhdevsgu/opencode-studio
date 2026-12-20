const LIMIT_ERROR = "provider.free-limit";
const AUTO_RESUME_TEXT =
  "The free usage limit was hit. The IP has been changed and the limit is gone. Continue the previous request from where it stopped, without repeating completed work.";

const LIMIT_FRESH_MS = 60_000;
const PROBE_DONE_MS = 5 * 60_000;
const RENDERER_QUIET_MS = 5_000;

function isProbeSession(sessionId, title) {
  if (typeof sessionId === "string" && sessionId.startsWith("ses_probe")) return true;
  if (typeof title === "string" && title.trim() === "IP probe") return true;
  return false;
}

/**
 * Splits a raw byte Buffer at SSE frame boundaries (\n\n or \r\n\r\n) BEFORE UTF-8 decoding
 * so multibyte characters split across HTTP chunks cannot corrupt JSON parsing.
 */
function drainSseBlocks(byteBuffer) {
  if (!Buffer.isBuffer(byteBuffer) || byteBuffer.length === 0) {
    return { blocks: [], remainder: Buffer.alloc(0) };
  }
  const blocks = [];
  let offset = 0;
  while (offset < byteBuffer.length) {
    const lfIdx = byteBuffer.indexOf("\n\n", offset);
    const crlfIdx = byteBuffer.indexOf("\r\n\r\n", offset);
    let cutIdx = -1;
    let sepLen = 0;
    if (lfIdx !== -1 && (crlfIdx === -1 || lfIdx < crlfIdx)) {
      cutIdx = lfIdx;
      sepLen = 2;
    } else if (crlfIdx !== -1) {
      cutIdx = crlfIdx;
      sepLen = 4;
    }
    if (cutIdx === -1) break;
    blocks.push(byteBuffer.subarray(offset, cutIdx).toString("utf8"));
    offset = cutIdx + sepLen;
  }
  return {
    blocks,
    remainder: offset < byteBuffer.length ? Buffer.from(byteBuffer.subarray(offset)) : Buffer.alloc(0),
  };
}

function parseSseEventBlock(block) {
  if (typeof block !== "string" || !block.trim()) return null;
  const dataLines = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (rawLine.startsWith("data:")) {
      dataLines.push(rawLine.slice(5).trim());
    }
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.join("\n").trim();
  if (!payload || payload === "[DONE]") return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

function isFreeLimitError(err) {
  if (!err || typeof err !== "object") return false;
  const errType = String(err.type || err.name || "").trim();
  if (errType === LIMIT_ERROR || errType.toLowerCase().includes("free-limit")) return true;
  const msg = String(err.message || err.data?.message || "");
  if (/Free usage limit reached|FreeUsageLimitError/i.test(msg)) return true;
  const respBody = String(err.response?.body || "");
  if (/FreeUsageLimitError|free-limit/i.test(respBody)) return true;
  return false;
}

function extractLimitFromSseEvent(ev, opts = {}) {
  if (!ev || typeof ev !== "object") return null;
  const ty = String(ev.type || "");
  const isFailureEvent =
    ty === "session.step.failed" || ty === "session.execution.failed" || ty === "session.error";
  const isRetryEvent = ty === "session.retry.scheduled";
  if (!isFailureEvent && !isRetryEvent) return null;

  const body = ev.data && typeof ev.data === "object" ? ev.data : ev.properties;
  if (!body || typeof body !== "object") return null;
  if (!isFreeLimitError(body.error)) return null;

  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const freshMs = Number.isFinite(opts.freshMs) ? opts.freshMs : LIMIT_FRESH_MS;
  const created = Number.isFinite(ev.created) ? ev.created : null;
  if (created !== null && now - created > freshMs) return null;

  const sessionID = String(body.sessionID || body.sessionId || "").trim();
  if (!isRetryEvent && created !== null && sessionID && opts.resumedAt instanceof Map) {
    const lastResumed = Number(opts.resumedAt.get(sessionID) || 0);
    if (lastResumed > 0 && created < lastResumed) return null;
  }

  return {
    kind: isRetryEvent ? "retry" : "failed",
    type: ty,
    sessionID,
    created,
    message: String(body.error?.message || LIMIT_ERROR),
  };
}

function assistantHasOutput(raw, msg) {
  const parts = Array.isArray(msg?.content)
    ? msg.content
    : Array.isArray(raw?.parts)
      ? raw.parts
      : [];
  const tokOut =
    Number(msg?.tokens?.output || 0) + Number(msg?.tokens?.reasoning || 0);
  const hasContent = parts.some((p) => {
    const pt = String(p?.type || "");
    if (pt === "tool") return true;
    if ((pt === "text" || pt === "reasoning") && String(p?.text || "").trim()) return true;
    return false;
  });
  const hasText = String(msg?.text || "").trim().length > 0;
  return tokOut > 0 || hasContent || hasText;
}

function messageSortTimestamp(raw) {
  const m = raw?.info && typeof raw.info === "object" ? raw.info : raw;
  if (Number.isFinite(raw?.seq)) return { kind: 0, val: raw.seq, id: String(m?.id || "") };
  if (Number.isFinite(m?.time?.created)) return { kind: 1, val: m.time.created, id: String(m?.id || "") };
  return { kind: 2, val: 0, id: String(m?.id || "") };
}

function sortMessagesChronological(msgs) {
  if (!Array.isArray(msgs) || msgs.length <= 1) return Array.isArray(msgs) ? msgs : [];
  const first = messageSortTimestamp(msgs[0]);
  const last = messageSortTimestamp(msgs[msgs.length - 1]);
  const looksDescending =
    first.kind === last.kind
      ? first.val > last.val || (first.val === last.val && first.id > last.id)
      : false;
  if (!looksDescending) return msgs;
  return [...msgs].reverse();
}

/**
 * Port of OpenCode-Infinite's `findTrailingBarrenResumeId` (`mod.rs:2379`).
 * Walks newest -> oldest and returns the earliest barren auto-resume or retry message ID
 * so failed retries can be reverted before posting the next synthetic resume.
 */
function findTrailingBarrenResumeId(msgs) {
  const ordered = sortMessagesChronological(msgs);
  let earliest = null;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const raw = ordered[i];
    if (!raw || typeof raw !== "object") break;
    const m = raw.info && typeof raw.info === "object" ? raw.info : raw;
    const mType = String(m.type || m.role || "");
    const rawText = String(m.text ?? m.payload?.text ?? "").trim();
    const mText = rawText.toLowerCase();
    const msgId = String(m.id || raw.id || "").trim();

    if (mType === "user") {
      const hasExtras =
        (Array.isArray(m.files) && m.files.length > 0) ||
        (Array.isArray(m.agents) && m.agents.length > 0) ||
        (Array.isArray(m.skills) && m.skills.length > 0);
      if ((mText === "continue" || mText === "tiep tuc" || mText === "tiep tuc di") && !hasExtras) {
        if (msgId) earliest = msgId;
        continue;
      }
      break;
    }

    if (mType === "synthetic") {
      const meta = m.metadata || m.payload?.metadata || {};
      const isAuto = meta?.autoResume === true || rawText === AUTO_RESUME_TEXT;
      if (isAuto && msgId) {
        earliest = msgId;
        continue;
      }
      break;
    }

    if (mType === "assistant") {
      if (assistantHasOutput(raw, m)) break;
      const failed =
        (m.error !== undefined && m.error !== null && m.error !== false) ||
        (m.retry !== undefined && m.retry !== null && m.retry !== false) ||
        m.finish === "error";
      if (failed) continue;
      break;
    }

    if (mType === "idle") {
      const failed =
        m.outcome === "failed" ||
        (m.error !== undefined && m.error !== null && m.error !== false);
      if (failed) continue;
      break;
    }

    break;
  }
  return earliest;
}

function parseActiveSessionIds(body) {
  const data = body?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  return Object.keys(data).filter(Boolean);
}

function blockingActiveSessions(activeIds, pendingSet, retrySet) {
  return (Array.isArray(activeIds) ? activeIds : []).filter((id) => {
    if (!id || isProbeSession(id)) return false;
    if (pendingSet && pendingSet.has(id)) return false;
    if (retrySet && retrySet.has(id)) return false;
    return true;
  });
}

class SessionRecoveryCoordinator {
  constructor(opts = {}) {
    this.getEndpoint = opts.getEndpoint || (() => null);
    this.onLimitFailed = opts.onLimitFailed || (() => {});
    this.onRetryScheduled = opts.onRetryScheduled || (() => {});
    this.log = opts.log || (() => {});
    this.fetchFn = opts.fetchFn || fetch;

    this.pending = new Set();
    this.retrySessions = new Set();
    this.probing = new Set();
    this.probeDoneAt = new Map();
    this.resumedAt = new Map();

    this._running = false;
    this._abort = null;
    this._loopPromise = null;
    this._activeListeners = [];
  }

  pendingInsert(sessionId) {
    if (sessionId && !isProbeSession(sessionId)) {
      this.pending.add(sessionId);
    }
  }

  pendingTakeAll() {
    const items = Array.from(this.pending);
    this.pending.clear();
    return items;
  }

  pendingSize() {
    return this.pending.size;
  }

  markProbeStart(sessionId) {
    if (sessionId) this.probing.add(sessionId);
  }

  markProbeFinished(sessionId) {
    if (!sessionId) return;
    this.probing.delete(sessionId);
    this.probeDoneAt.set(sessionId, Date.now());
  }

  isSessionBlocked(sessionId, fromStream = true, now = Date.now()) {
    if (!sessionId) return false;
    if (isProbeSession(sessionId)) return true;
    if (this.probing.has(sessionId)) return true;
    const doneAt = this.probeDoneAt.get(sessionId);
    if (Number.isFinite(doneAt) && now - doneAt < PROBE_DONE_MS) {
      return true;
    }
    if (!fromStream) {
      const resumed = this.resumedAt.get(sessionId);
      if (Number.isFinite(resumed) && now - resumed < RENDERER_QUIET_MS) {
        return true;
      }
    }
    return false;
  }

  _notifyActiveChanged() {
    const waitList = this._activeListeners.splice(0, this._activeListeners.length);
    for (const resolve of waitList) {
      try { resolve(); } catch {}
    }
  }

  _waitActiveTick(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._activeListeners = this._activeListeners.filter((fn) => fn !== done);
        resolve();
      }, ms);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this._activeListeners.push(done);
    });
  }

  async fetchActiveSessionIds() {
    const ep = this.getEndpoint();
    if (!ep?.baseUrl) return [];
    try {
      const res = await this.fetchFn(`${ep.baseUrl.replace(/\/+$/, "")}/api/session/active`, {
        headers: { ...(ep.headers || {}) },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) return [];
      const body = await res.json();
      return parseActiveSessionIds(body);
    } catch {
      return [];
    }
  }

  async fetchBlockingActiveSessions() {
    const active = await this.fetchActiveSessionIds();
    return blockingActiveSessions(active, this.pending, this.retrySessions);
  }

  async waitForOtherActiveSessions(opts = {}) {
    const maxWaitMs = Number.isFinite(opts.maxWaitMs) ? opts.maxWaitMs : 20_000;
    const shouldAbort = opts.shouldAbort || (() => false);
    const deadline = Date.now() + maxWaitMs;
    let lastCount = null;
    while (Date.now() < deadline) {
      if (shouldAbort()) return false;
      const blocking = await this.fetchBlockingActiveSessions();
      if (blocking.length === 0) return true;
      if (lastCount !== blocking.length) {
        lastCount = blocking.length;
        this.log(
          `[auto-rotate] free limit reached; waiting up to ${Math.ceil((deadline - Date.now()) / 1000)}s for ${blocking.length} active session(s) before changing IP...`
        );
      }
      await this._waitActiveTick(1000);
    }
    return !shouldAbort();
  }

  async cleanTrailingRetries(sessionId) {
    if (!sessionId) return false;
    const ep = this.getEndpoint();
    if (!ep?.baseUrl) return false;
    const base = ep.baseUrl.replace(/\/+$/, "");
    const enc = encodeURIComponent(sessionId);
    const headers = { ...(ep.headers || {}) };
    try {
      const listRes = await this.fetchFn(`${base}/api/session/${enc}/message?limit=100&order=desc`, {
        headers,
        signal: AbortSignal.timeout(5000),
      });
      if (!listRes.ok) return false;
      const listJson = await listRes.json();
      const msgs = Array.isArray(listJson?.data)
        ? listJson.data
        : Array.isArray(listJson)
          ? listJson
          : [];
      const barrenId = findTrailingBarrenResumeId(msgs);
      if (!barrenId) return false;

      const stageRes = await this.fetchFn(`${base}/api/session/${enc}/revert/stage`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ messageID: barrenId, files: false }),
        signal: AbortSignal.timeout(5000),
      });
      if (!stageRes.ok) {
        this.log(`[recovery] revert/stage skipped (${stageRes.status}) on ${sessionId}`);
        return false;
      }
      const commitRes = await this.fetchFn(`${base}/api/session/${enc}/revert/commit`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(5000),
      });
      if (!commitRes.ok) {
        this.log(`[recovery] revert/commit failed (${commitRes.status}) on ${sessionId}`);
        return false;
      }
      this.log(`[recovery] cleaned trailing barren retries from ${barrenId} in ${sessionId}`);
      return true;
    } catch (err) {
      this.log(`[recovery] cleanTrailingRetries error on ${sessionId}: ${err.message}`);
      return false;
    }
  }

  async resumeSession(sessionId) {
    if (!sessionId) return { ok: false, reason: "no-session-id" };
    const ep = this.getEndpoint();
    if (!ep?.baseUrl) return { ok: false, reason: "sidecar-down" };

    for (let attempt = 1; attempt <= 3; attempt++) {
      const curEp = this.getEndpoint();
      if (!curEp?.baseUrl) {
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        return { ok: false, reason: "sidecar-down" };
      }

      const base = curEp.baseUrl.replace(/\/+$/, "");
      const enc = encodeURIComponent(sessionId);
      const headers = { ...(curEp.headers || {}), "Content-Type": "application/json" };

      await this.cleanTrailingRetries(sessionId);

      try {
        const synRes = await this.fetchFn(`${base}/api/session/${enc}/synthetic`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            text: AUTO_RESUME_TEXT,
            metadata: { autoResume: true },
          }),
          signal: AbortSignal.timeout(8000),
        });
        if (synRes.ok) {
          this.resumedAt.set(sessionId, Date.now());
          this.pending.delete(sessionId);
          return { ok: true, mode: "synthetic", status: synRes.status };
        }
        if (synRes.status === 404 || synRes.status === 405 || synRes.status === 501) {
          const promptRes = await this.fetchFn(`${base}/api/session/${enc}/prompt`, {
            method: "POST",
            headers,
            body: JSON.stringify({ text: AUTO_RESUME_TEXT }),
            signal: AbortSignal.timeout(8000),
          });
          if (promptRes.ok) {
            this.resumedAt.set(sessionId, Date.now());
            this.pending.delete(sessionId);
            return { ok: true, mode: "prompt", status: promptRes.status };
          }
        }
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        return { ok: false, status: synRes.status, reason: `http-${synRes.status}` };
      } catch (err) {
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        return { ok: false, reason: err.message };
      }
    }
    return { ok: false, reason: "exhausted" };
  }

  _handleSseBlock(block) {
    const ev = parseSseEventBlock(block);
    if (!ev) return;

    const ty = String(ev.type || "");
    const body = ev.data && typeof ev.data === "object" ? ev.data : ev.properties;
    const evSid = String(body?.sessionID || body?.sessionId || "").trim();
    if (
      evSid &&
      (ty === "session.execution.succeeded" ||
        ty === "session.execution.failed" ||
        ty === "session.execution.interrupted" ||
        ty === "session.step.started")
    ) {
      this.retrySessions.delete(evSid);
      if (ty !== "session.step.started") {
        this._notifyActiveChanged();
      }
    }

    const limitInfo = extractLimitFromSseEvent(ev, { resumedAt: this.resumedAt });
    if (!limitInfo) return;

    if (limitInfo.sessionID && this.isSessionBlocked(limitInfo.sessionID, true)) {
      return;
    }

    if (limitInfo.kind === "failed") {
      if (limitInfo.sessionID) this.pendingInsert(limitInfo.sessionID);
      try {
        this.onLimitFailed(limitInfo);
      } catch {}
    } else if (limitInfo.kind === "retry") {
      if (limitInfo.sessionID) {
        this.retrySessions.add(limitInfo.sessionID);
        this._notifyActiveChanged();
      }
      try {
        this.onRetryScheduled(limitInfo);
      } catch {}
    }
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._loopPromise = this._sseLoop().catch(() => {});
  }

  stop() {
    this._running = false;
    if (this._abort) {
      try { this._abort.abort(); } catch {}
      this._abort = null;
    }
    this._notifyActiveChanged();
  }

  async _sseLoop() {
    while (this._running) {
      const ep = this.getEndpoint();
      if (!ep?.baseUrl) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      const ac = new AbortController();
      this._abort = ac;
      try {
        const base = ep.baseUrl.replace(/\/+$/, "");
        const res = await this.fetchFn(`${base}/api/event`, {
          headers: { ...(ep.headers || {}) },
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        const reader = res.body.getReader();
        let buffer = Buffer.alloc(0);
        while (this._running) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          buffer = buffer.length > 0 ? Buffer.concat([buffer, Buffer.from(value)]) : Buffer.from(value);
          const { blocks, remainder } = drainSseBlocks(buffer);
          buffer = remainder;
          for (const block of blocks) {
            this._handleSseBlock(block);
          }
        }
      } catch (err) {
        if (!this._running) break;
      } finally {
        if (this._abort === ac) this._abort = null;
      }
      if (this._running) {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }
}

module.exports = {
  LIMIT_ERROR,
  AUTO_RESUME_TEXT,
  LIMIT_FRESH_MS,
  PROBE_DONE_MS,
  RENDERER_QUIET_MS,
  isProbeSession,
  drainSseBlocks,
  parseSseEventBlock,
  isFreeLimitError,
  extractLimitFromSseEvent,
  assistantHasOutput,
  sortMessagesChronological,
  findTrailingBarrenResumeId,
  parseActiveSessionIds,
  blockingActiveSessions,
  SessionRecoveryCoordinator,
};
