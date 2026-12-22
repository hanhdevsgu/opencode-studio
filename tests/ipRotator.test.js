const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ProxyRotator,
  AutoRotateGuard,
  isRateLimitLogLine,
  parseProxyList,
  maskProxyUrl,
} = require("../src/main/ipRotator");
const { buildWireproxyConfig } = require("../src/main/warpTunnel");
const { extractYouTubeVideoId } = require("../src/main/youtubeHelper");
const { sumStatsTokens, formatTokenCount, IpTokenTracker } = require("../src/main/tokenStats");
const { buildUrnetworkProxyUrl, selectUrnetworkLocations, LocalProxyRelay } = require("../src/main/urnetwork");
const { PsiphonManager, DEFAULT_REGIONS } = require("../src/main/psiphonTunnel");
const { verifyProxyForOpenCode } = require("../src/main/publicProxyPool");
const { checkGitAutoUpdate } = require("../src/main/gitAutoUpdate");
const {
  LIMIT_ERROR,
  AUTO_RESUME_TEXT,
  isProbeSession,
  drainSseBlocks,
  parseSseEventBlock,
  extractLimitFromSseEvent,
  findTrailingBarrenResumeId,
  blockingActiveSessions,
  SessionRecoveryCoordinator,
} = require("../src/main/sessionRecovery");

test("parseProxyList validates, normalizes, deduplicates, and separates invalid entries", () => {
  const input = [
    "# comment line",
    "127.0.0.1:8080",
    "http://127.0.0.1:8080",
    "socks5://user:secret@10.0.0.2:1080",
    "160.22.172.238:30910:anhsoi:anhsoi",
    "ftp://10.0.0.3:21",
    "not-a-proxy",
    "http://10.0.0.4:99999",
  ].join("\n");

  const { valid, invalid } = parseProxyList(input);
  assert.deepEqual(valid, [
    "http://127.0.0.1:8080",
    "socks5://user:secret@10.0.0.2:1080",
    "http://anhsoi:anhsoi@160.22.172.238:30910",
  ]);
  assert.deepEqual(invalid, [
    "ftp://10.0.0.3:21",
    "not-a-proxy",
    "http://10.0.0.4:99999",
  ]);
});

test("maskProxyUrl hides credentials while keeping host and port", () => {
  assert.equal(
    maskProxyUrl("socks5://alice:supersecret@192.168.1.5:1080"),
    "socks5://***:***@192.168.1.5:1080"
  );
  assert.equal(maskProxyUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080");
});

test("ProxyRotator rotates round-robin and builds clean proxy env", () => {
  const rotator = new ProxyRotator([
    "http://127.0.0.1:8080",
    "socks5://127.0.0.1:1080",
  ]);

  assert.equal(rotator.getActiveProxy(), null);
  rotator.setEnabled(true);
  assert.equal(rotator.getActiveProxy(), "http://127.0.0.1:8080");

  const env1 = rotator.buildEnv({ PATH: "x" });
  assert.equal(env1.HTTP_PROXY, "http://127.0.0.1:8080");
  assert.equal(env1.HTTPS_PROXY, "http://127.0.0.1:8080");
  assert.equal(env1.ALL_PROXY, "http://127.0.0.1:8080");

  assert.equal(rotator.rotate(), "socks5://127.0.0.1:1080");
  assert.equal(rotator.rotate(), "http://127.0.0.1:8080");

  rotator.setEnabled(false);
  const envOff = rotator.buildEnv({ HTTP_PROXY: "stale", PATH: "x" });
  assert.equal(envOff.HTTP_PROXY, undefined);
  assert.equal(envOff.HTTPS_PROXY, undefined);
});

test("isRateLimitLogLine detects free-tier/rate-limit errors without false positives", () => {
  assert.equal(isRateLimitLogLine("Error: 403 FreeTierError: daily limit reached"), true);
  assert.equal(isRateLimitLogLine("HTTP 429 Too Many Requests"), true);
  assert.equal(isRateLimitLogLine("rate_limit exceeded for model"), true);
  assert.equal(isRateLimitLogLine("server booted on port 28900"), false);
});

test("AutoRotateGuard enforces cooldown and in-flight lock", () => {
  const guard = new AutoRotateGuard(10000);
  assert.equal(guard.canTrigger(10000), true);
  guard.markStart(10000);
  assert.equal(guard.canTrigger(15000), false);
  guard.markEnd();
  assert.equal(guard.canTrigger(15000), false);
  assert.equal(guard.canTrigger(20000), true);
});

test("buildWireproxyConfig formats valid isolated HTTP and SOCKS5 WARP config", () => {
  const conf = buildWireproxyConfig(
    {
      privateKey: "PRIV_KEY",
      addressV4: "172.16.0.2",
      addressV6: "2606:4700::2",
      peerPublicKey: "PEER_PUB",
      endpoint: "engage.cloudflareclient.com:2408",
    },
    40000,
    40001
  );
  assert.match(conf, /PrivateKey = PRIV_KEY/);
  assert.match(conf, /Address = 172\.16\.0\.2\/32, 2606:4700::2\/128/);
  assert.match(conf, /AllowedIPs = 0\.0\.0\.0\/0, ::\/0/);
  assert.match(conf, /PersistentKeepalive = 25/);
  assert.match(conf, /\[Socks5\]\nBindAddress = 127\.0\.0\.1:40000/);
  assert.match(conf, /\[http\]\nBindAddress = 127\.0\.0\.1:40001/);
});

test("extractYouTubeVideoId parses watch, youtu.be, shorts, and rejects invalid URLs", () => {
  assert.equal(
    extractYouTubeVideoId("https://www.youtube.com/watch?v=btOTBD_TShk&list=RDbtOTBD_TShk&start_radio=1"),
    "btOTBD_TShk"
  );
  assert.equal(extractYouTubeVideoId("https://youtu.be/Eta3THJfNgE"), "Eta3THJfNgE");
  assert.equal(extractYouTubeVideoId("https://youtube.com/shorts/abcDEF12345"), "abcDEF12345");
  assert.equal(extractYouTubeVideoId("https://example.com/watch?v=123"), null);
});

test("sumStatsTokens and formatTokenCount compute total tokens cleanly", () => {
  const total = sumStatsTokens({
    input: 24570,
    output: 111,
    reasoning: 86,
    cache: { read: 7936, write: 0 },
  });
  assert.equal(total, 32703);
  assert.equal(formatTokenCount(total), "32.7k");
  assert.equal(formatTokenCount(850), "850");
  assert.equal(formatTokenCount(1250000), "1.3m");

  const tracker = new IpTokenTracker();
  const s1 = tracker.update({ input: 1000, output: 200, reasoning: 50, cacheRead: 100, total: 1350 });
  assert.equal(s1.trackedIps, 1);
  assert.equal(s1.currentIp.total, 0);
  assert.equal(s1.pillLabel, "Total 1.4k · IP 0");

  tracker.update({ input: 1500, output: 300, reasoning: 50, cacheRead: 100, total: 1950 });
  const s2 = tracker.getSnapshot();
  assert.equal(s2.currentIp.total, 600);
  assert.equal(s2.pillLabel, "Total 1.9k · IP 600");

  const s3 = tracker.onIpRotated();
  assert.equal(s3.trackedIps, 2);
  assert.equal(s3.currentIp.total, 0);
});

test("buildUrnetworkProxyUrl and selectUrnetworkLocations format HTTP proxy and filter locations", () => {
  const url = buildUrnetworkProxyUrl({
    http_proxy_url: "http://by-us-fmt-5-edge-1.bringyour.com:7118",
    auth_token: "TOKEN123",
  });
  assert.equal(url, "http://TOKEN123:x@by-us-fmt-5-edge-1.bringyour.com:7118/");
  assert.equal(buildUrnetworkProxyUrl({}), "");

  const picked = selectUrnetworkLocations(
    [
      { location_id: "a", stable: true, provider_count: 50 },
      { location_id: "b", stable: true, provider_count: 100 },
      { location_id: "c", stable: false, provider_count: 200 },
      { location_id: "d", stable: true, provider_count: 3 },
    ],
    "a"
  );
  assert.deepEqual(
    picked.map((x) => x.location_id),
    ["b"]
  );
});

test("PsiphonManager skips burned IPs and cycles regions", async () => {
  assert.ok(DEFAULT_REGIONS.includes("JP"));
  const mgr = new PsiphonManager({
    dataDir: "C:\\nonexistent\\psiphon",
    port: 41892,
    probeFn: async () => ({ ok: true, statusLine: "HTTP/1.1 200 OK" }),
  });
  mgr.isAvailable = () => true;
  const seenRegions = [];
  let seq = 0;
  mgr.start = async ({ region }) => {
    seenRegions.push(region);
    seq += 1;
    if (seq === 1) return { ok: true, httpUrl: "http://127.0.0.1:41892", region: region || "auto", exitIp: "1.1.1.1" };
    return { ok: true, httpUrl: "http://127.0.0.1:41892", region: region || "auto", exitIp: "2.2.2.2" };
  };
  mgr.markBurned("1.1.1.1");
  const res = await mgr.rotate({ maxAttempts: 3 });
  assert.equal(res.ok, true);
  assert.equal(res.exitIp, "2.2.2.2");
  assert.equal(seenRegions.length, 2);
});

test("LocalProxyRelay parses http and socks5 upstream URLs", () => {
  const relay = new LocalProxyRelay();
  relay.setUpstream("socks5://user:pass@127.0.0.1:1080");
  assert.equal(relay.upstream.protocol, "socks5");
  assert.equal(relay.upstream.port, 1080);
  assert.equal(relay.upstream.username, "user");
  relay.setUpstream("socks4://127.0.0.1:1080");
  assert.equal(relay.upstream.protocol, "socks4");
  assert.equal(relay.upstream.port, 1080);
  relay.setUpstream("http://127.0.0.1:8080");
  assert.equal(relay.upstream.protocol, "http");
  assert.equal(relay.upstream.port, 8080);
  relay.setUpstream("");
  assert.equal(relay.upstream, null);
});

test("verifyProxyForOpenCode rejects empty or invalid proxy URLs", async () => {
  const empty = await verifyProxyForOpenCode("");
  assert.equal(empty.ok, false);
  const bad = await verifyProxyForOpenCode("not-a-url");
  assert.equal(bad.ok, false);
  const closed = await verifyProxyForOpenCode("http://127.0.0.1:1", 400);
  assert.equal(closed.ok, false);
});

test("checkGitAutoUpdate safely skips non-git directories", async () => {
  const res = await checkGitAutoUpdate("C:\\nonexistent\\repo-dir");
  assert.equal(res.updated, false);
  assert.equal(res.reason, "not-a-git-repo");
});

test("LocalProxyRelay handles abrupt client reset over HTTP CONNECT without uncaught ECONNRESET or false limit trigger", async () => {
  const http = require("node:http");
  const net = require("node:net");
  const upstreamSockets = [];
  const upstreamServer = http.createServer();
  upstreamServer.on("connect", (_req, upSock) => {
    upstreamSockets.push(upSock);
    upSock.on("error", () => {});
    upSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  });
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const upPort = upstreamServer.address().port;

  const logs = [];
  const relay = new LocalProxyRelay((line) => logs.push(line));
  assert.equal(relay.isOpenCodeTarget("opencode.ai:443"), true);
  assert.equal(relay.isOpenCodeTarget("ctsv.sgu.edu.vn:443"), false);

  try {
    const relayUrl = await relay.start(0);
    relay.setUpstream(`http://127.0.0.1:${upPort}`);
    const relayPort = Number(new URL(relayUrl).port);

    await new Promise((resolve, reject) => {
      const sock = net.connect(relayPort, "127.0.0.1", () => {
        sock.write("CONNECT ctsv.sgu.edu.vn:443 HTTP/1.1\r\nHost: ctsv.sgu.edu.vn:443\r\n\r\n");
      });
      sock.once("data", (buf) => {
        if (!buf.toString("utf8").includes("200 Connection Established")) {
          return reject(new Error(`unexpected relay response: ${buf.toString("utf8")}`));
        }
        sock.resetAndDestroy ? sock.resetAndDestroy() : sock.destroy();
        setTimeout(resolve, 60);
      });
      sock.on("error", reject);
    });

    assert.equal(logs.some((line) => line.includes("[relay] upstream-dead")), false);
  } finally {
    for (const s of upstreamSockets) {
      try { s.destroy(); } catch {}
    }
    relay.stop();
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
});

test("opencode-icon.ico exists with valid ICO header for Windows shortcuts and window icon", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const icoPath = path.join(__dirname, "..", "src", "renderer", "assets", "opencode-icon.ico");
  assert.equal(fs.existsSync(icoPath), true);
  const buf = fs.readFileSync(icoPath);
  assert.ok(buf.length > 64);
  assert.equal(buf.readUInt16LE(0), 0);
  assert.equal(buf.readUInt16LE(2), 1);
  assert.ok(buf.readUInt16LE(4) >= 1);
});

test("buildServerAuthUrl encodes ?auth_token base64url(opencode:password) and #token", () => {
  const { buildServerAuthUrl } = require("../src/main/opencodeManager");
  const pw = "pw-test+123/=";
  const raw = buildServerAuthUrl("http://127.0.0.1:28900/", pw);
  const parsed = new URL(raw);
  assert.equal(parsed.origin, "http://127.0.0.1:28900");
  assert.equal(parsed.pathname, "/");
  const authToken = parsed.searchParams.get("auth_token");
  assert.ok(authToken && !authToken.includes("=") && !authToken.includes("+") && !authToken.includes("/"));
  const norm = authToken.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.padEnd(norm.length + ((4 - (norm.length % 4)) % 4), "=");
  const decoded = Buffer.from(pad, "base64").toString("utf8");
  assert.equal(decoded, `opencode:${pw}`);
  assert.equal(parsed.hash, `#token=${encodeURIComponent(pw)}`);
  assert.equal(buildServerAuthUrl("http://127.0.0.1:28900/", ""), "http://127.0.0.1:28900");
});

test("renderer dom-ready webview.executeJavaScript returns a clonable primitive instead of a Function", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "renderer.js"), "utf8");
  const match = src.match(/webview\.addEventListener\("dom-ready",\s*\(\)\s*=>\s*\{\s*webview\s*\.executeJavaScript\(`([\s\S]*?)`\)/);
  assert.ok(match, "dom-ready executeJavaScript block not found");
  const ctx = vm.createContext({
    window: {
      addEventListener: () => {},
      getComputedStyle: () => ({ cursor: "auto" }),
    },
    document: {
      body: {},
      documentElement: {},
      addEventListener: () => {},
      querySelectorAll: () => [],
    },
    MutationObserver: class {
      observe() {}
    },
    console: { log: () => {}, error: () => {} },
    setTimeout,
  });
  const firstRun = vm.runInContext(match[1], ctx);
  assert.equal(firstRun, true);
  const secondRun = vm.runInContext(match[1], ctx);
  assert.equal(secondRun, true);
  assert.equal(typeof ctx.window.__studioSelectRegisteredProject, "function");
});

test("LocalProxyRelay blocks opencode.ai DIRECT leaks and holds CONNECT during rotation until clean upstream attaches", async () => {
  const net = require("node:net");
  const http = require("node:http");
  const logs = [];
  const relay = new LocalProxyRelay((line) => logs.push(line));
  relay.setAllowDirect(false);

  const upstreamRequests = [];
  const upstreamProxy = http.createServer();
  upstreamProxy.on("connect", (req, clientSock) => {
    upstreamRequests.push(req.url);
    clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    clientSock.write("PROXY_OK");
    clientSock.end();
  });
  await new Promise((resolve) => upstreamProxy.listen(0, "127.0.0.1", resolve));
  const upPort = upstreamProxy.address().port;

  try {
    const relayUrl = await relay.start(0);
    const relayPort = Number(new URL(relayUrl).port);

    // 1. With allowDirect=false and no upstream, opencode.ai CONNECT must return 503 instead of DIRECT.
    const blockedRes = await new Promise((resolve, reject) => {
      const sock = net.connect(relayPort, "127.0.0.1", () => {
        sock.write("CONNECT opencode.ai:443 HTTP/1.1\r\nHost: opencode.ai:443\r\n\r\n");
      });
      let out = "";
      sock.on("data", (d) => { out += d.toString("utf8"); });
      sock.on("close", () => resolve(out));
      sock.on("error", reject);
    });
    assert.match(blockedRes, /^HTTP\/1\.1 503 No Clean Proxy/);

    // 2. While setRotating(true), incoming CONNECT opencode.ai:443 queues and forwards once upstream attaches.
    relay.setRotating(true);
    const heldPromise = new Promise((resolve, reject) => {
      const sock = net.connect(relayPort, "127.0.0.1", () => {
        sock.write("CONNECT opencode.ai:443 HTTP/1.1\r\nHost: opencode.ai:443\r\n\r\n");
      });
      let out = "";
      sock.on("data", (d) => { out += d.toString("utf8"); });
      sock.on("close", () => resolve(out));
      sock.on("error", reject);
    });
    setTimeout(() => relay.setUpstream(`http://127.0.0.1:${upPort}`), 120);
    const heldRes = await heldPromise;
    assert.match(heldRes, /^HTTP\/1\.1 200 Connection Established/);
    assert.ok(heldRes.includes("PROXY_OK"));
    assert.deepEqual(upstreamRequests, ["opencode.ai:443"]);
  } finally {
    relay.stop();
    await new Promise((resolve) => upstreamProxy.close(resolve));
  }
});

test("UrnetworkManager tracks and expires burned location cooldowns cleanly", () => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const { UrnetworkManager } = require("../src/main/urnetwork");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ur-burn-"));
  try {
    const ur = new UrnetworkManager({ profileRoot: tmp, onLog: () => {} });
    assert.equal(ur.isLocationBurned("loc-us"), false);
    ur.markLocationBurned("loc-us", 5000);
    assert.equal(ur.isLocationBurned("loc-us"), true);
    ur.burnedLocations.set("loc-expired", Date.now() - 10);
    assert.equal(ur.isLocationBurned("loc-expired"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("mergeStudioSettings preserves proxiesRaw, port, and autoRotateSeconds across partial patches", () => {
  const { mergeStudioSettings } = require("../src/main/ipRotator");
  const base = {
    port: 29500,
    autoRotateSeconds: 90,
    proxyEnabled: true,
    proxiesRaw: "160.22.172.238:30910:anhsoi:anhsoi\n160.250.182.24:11848:anhsoi:anhsoi\n157.15.38.228:30114:anhsoi:anhsoi",
    videoTime: 10,
  };

  const partial = mergeStudioSettings(base, { videoTime: 145 });
  assert.equal(partial.hasProxiesUpdate, false);
  assert.equal(partial.settings.port, 29500);
  assert.equal(partial.settings.autoRotateSeconds, 90);
  assert.equal(partial.settings.videoTime, 145);
  assert.equal(partial.settings.proxiesRaw, base.proxiesRaw);
  assert.equal(partial.parsed.valid.length, 3);

  const explicitClear = mergeStudioSettings(base, { proxiesRaw: "", port: 28900 });
  assert.equal(explicitClear.hasProxiesUpdate, true);
  assert.equal(explicitClear.settings.port, 28900);
  assert.deepEqual(explicitClear.parsed.valid, []);
});

test("resolveSessionAlias resolves handoff chains and breaks cycles safely", () => {
  const { resolveSessionAlias } = require("../src/main/ipRotator");
  const aliases = new Map([
    ["ses_old", "ses_mid"],
    ["ses_mid", "ses_cur"],
  ]);
  assert.equal(resolveSessionAlias(aliases, "ses_old"), "ses_cur");
  assert.equal(resolveSessionAlias(aliases, "ses_other"), "ses_other");

  aliases.set("ses_cycle_a", "ses_cycle_b");
  aliases.set("ses_cycle_b", "ses_cycle_a");
  assert.equal(resolveSessionAlias(aliases, "ses_cycle_a"), "ses_cycle_a");
});

test("sessionHandoff persists aliases and extracts SQLite context across ancestor sessions", () => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const { DatabaseSync } = require("node:sqlite");
  const {
    loadHandoffAliases,
    saveHandoffAliases,
    extractSessionHandoffContext,
  } = require("../src/main/sessionHandoff");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ses-handoff-"));
  try {
    const aliasPath = path.join(tmp, "session-handoffs.json");
    const savedMap = new Map([["ses_a", "ses_b"], ["ses_b", "ses_c"]]);
    saveHandoffAliases(aliasPath, savedMap);
    const loaded = loadHandoffAliases(aliasPath);
    assert.equal(loaded.get("ses_a"), "ses_b");
    assert.equal(loaded.get("ses_b"), "ses_c");

    const dbPath = path.join(tmp, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)").run(
      "m1", "ses_a", 1000, JSON.stringify({ text: "Build Minecraft 1.12.2 inventory probe tool" })
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)").run(
      "m2", "ses_b", 2000, JSON.stringify({ text: "tiep tuc" })
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)").run(
      "m3", "ses_b", 3000, JSON.stringify({ finish: "tool-calls", content: [] })
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?)").run(
      "m4", "ses_b", 4000, JSON.stringify({ finish: "error", error: { status: 429 } })
    );
    db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?)").run(
      "p1", "ses_b", "m3", 3100,
      JSON.stringify({ type: "tool", name: "write", state: { status: "completed", input: { filePath: "src/tools/probe.js" } } })
    );
    db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?, ?)").run(
      "p2", "ses_b", "m3", 3200,
      JSON.stringify({ type: "text", text: "Probe script written to src/tools/probe.js and ready to run." })
    );
    db.close();

    const digest = extractSessionHandoffContext(dbPath, "ses_b", { ancestorIds: ["ses_a"] });
    assert.ok(digest.includes("Build Minecraft 1.12.2 inventory probe tool"));
    assert.ok(digest.includes("src/tools/probe.js"));
    assert.ok(!digest.includes("tiep tuc"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("routeHealth persists active cooldowns and prunes expired entries across restarts", () => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const { loadRouteHealth, saveRouteHealth } = require("../src/main/ipRotator");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "route-health-"));
  try {
    const filePath = path.join(tmp, "route-health.json");
    const now = 1_700_000_000_000;
    const burned = new Map([
      ["http://expired:1000", now - 5000],
      ["http://active:2000", now + 60000],
    ]);
    saveRouteHealth(filePath, burned, now + 120000, now);
    const loaded = loadRouteHealth(filePath, now + 1000);
    assert.equal(loaded.burnedProxies.has("http://expired:1000"), false);
    assert.equal(loaded.burnedProxies.get("http://active:2000"), now + 60000);
    assert.equal(loaded.warpCooldownUntil, now + 120000);

    const afterExpiry = loadRouteHealth(filePath, now + 200000);
    assert.equal(afterExpiry.burnedProxies.size, 0);
    assert.equal(afterExpiry.warpCooldownUntil, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("isMeaningfulUserText skips synthetic server/catalog/handoff boilerplate and isSessionLikelyCapped detects repeated caps", () => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const { DatabaseSync } = require("node:sqlite");
  const { isMeaningfulUserText, isSessionLikelyCapped } = require("../src/main/sessionHandoff");

  assert.equal(isMeaningfulUserText("The server restarted while you were working. Continue from where you left off."), false);
  assert.equal(isMeaningfulUserText("Code Mode catalog updated. Namespaces no longer available"), false);
  assert.equal(isMeaningfulUserText("Phien cu (ses_abc) da cham gioi han moi phien cua gateway mien phi."), false);
  assert.equal(isMeaningfulUserText("làm tool bug đồ minecraft 1.12.2 dc ko ?"), true);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cap-detect-"));
  try {
    const dbPath = path.join(tmp, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, tokens_input INTEGER DEFAULT 0);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare("INSERT INTO session_v2 VALUES (?, ?)").run("ses_single", 50000);
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "m1", "ses_single", "assistant", 1000, JSON.stringify({ error: { type: "provider.free-limit" } })
    );
    assert.equal(isSessionLikelyCapped(dbPath, "ses_single"), false);

    db.prepare("INSERT INTO session_v2 VALUES (?, ?)").run("ses_capped", 65000);
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "c1", "ses_capped", "assistant", 1000, JSON.stringify({ finish: "stop" })
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "c2", "ses_capped", "assistant", 2000, JSON.stringify({ error: { type: "provider.free-limit" } })
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "c3", "ses_capped", "assistant", 3000, JSON.stringify({ error: { message: "Free usage limit reached" } })
    );
    assert.equal(isSessionLikelyCapped(dbPath, "ses_capped"), true);

    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "c4", "ses_capped", "assistant", 4000, JSON.stringify({ finish: "stop" })
    );
    assert.equal(isSessionLikelyCapped(dbPath, "ses_capped"), false);
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkPublicIp reports waiting-clean-route when relay blocks DIRECT with 503", async () => {
  const http = require("node:http");
  const { checkPublicIp } = require("../src/main/ipRotator");
  const mockRelay = http.createServer((_req, res) => {
    res.writeHead(503);
    res.end("No Clean Proxy");
  });
  mockRelay.on("connect", (_req, clientSocket) => {
    clientSocket.write("HTTP/1.1 503 No Clean Proxy\r\n\r\n");
    clientSocket.destroy();
  });
  await new Promise((resolve) => mockRelay.listen(0, "127.0.0.1", resolve));
  try {
    const port = mockRelay.address().port;
    const res = await checkPublicIp(`http://127.0.0.1:${port}`);
    assert.equal(res.ok, false);
    assert.equal(res.error, "waiting-clean-route");
  } finally {
    await new Promise((resolve) => mockRelay.close(resolve));
  }
});

test("buildServerAuthUrl preserves ?session= deep-link and renderer builds Rune ?session= target URLs", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");
  const { buildServerAuthUrl } = require("../src/main/opencodeManager");
  const { isMeaningfulUserText } = require("../src/main/sessionHandoff");

  const withSid = buildServerAuthUrl("http://127.0.0.1:28900/", "pw-1", "ses_target123");
  const parsed = new URL(withSid);
  assert.equal(parsed.searchParams.get("session"), "ses_target123");
  assert.ok(parsed.searchParams.get("auth_token"));
  assert.equal(parsed.hash, "#token=pw-1");

  const noPwWithSid = buildServerAuthUrl("http://127.0.0.1:28900/", "", "ses_target123");
  assert.equal(noPwWithSid, "http://127.0.0.1:28900/?session=ses_target123");

  assert.equal(isMeaningfulUserText("tiept uc"), false);
  assert.equal(isMeaningfulUserText("tiếp tục đi"), false);

  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "renderer.js"), "utf8");
  const fnMatch = src.match(/function buildSessionTargetUrl\([\s\S]*?\n\}/);
  assert.ok(fnMatch, "buildSessionTargetUrl helper missing in renderer.js");
  assert.ok(src.includes("loadedBaseServerUrl !== currentServerUrl"), "renderServerStatus must track loadedBaseServerUrl separately");

  const ctx = vm.createContext({ URL, currentServerUrl: "http://127.0.0.1:28900/?auth_token=abc#token=xyz" });
  vm.runInContext(fnMatch[0], ctx);
  const built = ctx.buildSessionTargetUrl("http://127.0.0.1:28900/?auth_token=abc#token=xyz", "ses_next99");
  const u = new URL(built);
  assert.equal(u.searchParams.get("session"), "ses_next99");
  assert.equal(u.searchParams.get("auth_token"), "abc");
  assert.equal(u.hash, "#token=xyz");
});

test("single-session mode tracks assistant progress cleanly without auto-switching sessions", () => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const { DatabaseSync } = require("node:sqlite");
  const { getSessionProgressState } = require("../src/main/sessionHandoff");
  const { LocalProxyRelay } = require("../src/main/urnetwork");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "single-ses-"));
  try {
    const dbPath = path.join(tmp, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, tokens_input INTEGER DEFAULT 0);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    `);
    db.prepare("INSERT INTO session_v2 VALUES (?, ?)").run("ses_one", 95000);
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "msg_ok_1", "ses_one", "assistant", 1000, JSON.stringify({ finish: "tool-calls" })
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "msg_err_1", "ses_one", "assistant", 2000, JSON.stringify({ finish: "error", error: { type: "provider.free-limit" } })
    );
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "msg_err_2", "ses_one", "assistant", 3000, JSON.stringify({ finish: "error", error: { message: "Free usage limit reached" } })
    );

    const st1 = getSessionProgressState(dbPath, "ses_one");
    assert.equal(st1.latestNonErrorAssistantId, "msg_ok_1");
    assert.equal(st1.tailQuotaErrors, 2);
    assert.equal(st1.lastAssistantWasError, true);

    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "msg_ok_2", "ses_one", "assistant", 4000, JSON.stringify({ finish: "stop" })
    );
    const st2 = getSessionProgressState(dbPath, "ses_one");
    assert.equal(st2.latestNonErrorAssistantId, "msg_ok_2");
    assert.equal(st2.tailQuotaErrors, 0);
    assert.equal(st2.lastAssistantWasError, false);
    db.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const mainSrc = fs.readFileSync(path.join(__dirname, "..", "src", "main", "main.js"), "utf8");
  assert.equal(mainSrc.includes("handoffOverLimitSession"), false, "main.js must not auto-handoff/switch sessions");
  assert.equal(mainSrc.includes("archiveRetiredSessionBestEffort"), false, "main.js must not archive active user sessions");
  assert.ok(mainSrc.includes("MAX_IMMEDIATE_CLEAN_IP_RETRIES"), "main.js should guard against infinite clean-IP loops");

  const urSrc = fs.readFileSync(path.join(__dirname, "..", "src", "main", "urnetwork.js"), "utf8");
  assert.ok(urSrc.includes('OPENCODE_DISABLE_MODELS_FETCH: "1"'), "probeOpencodeCliQuota should skip 13.8MB models fetch");

  const relay = new LocalProxyRelay(() => {});
  let dropped = false;
  relay.activeSockets.add({
    destroyed: false,
    destroy() {
      dropped = true;
    },
  });
  relay.setUpstream("http://127.0.0.1:8080");
  assert.equal(dropped, true, "setUpstream must drop active direct sockets when switching to a proxy");
});

test("sessionRecovery drainSseBlocks handles split multibyte UTF-8 across chunks", () => {
  const full = Buffer.from('data: {"text":"ti\u1ebfp t\u1ee5c \u00f1"}\n\n', "utf8");
  const split = full.indexOf(0xc3) + 1; // split inside 2-byte UTF-8 sequence
  const r1 = drainSseBlocks(full.subarray(0, split));
  assert.equal(r1.blocks.length, 0);
  const combined = Buffer.concat([r1.remainder, full.subarray(split)]);
  const r2 = drainSseBlocks(combined);
  assert.equal(r2.blocks.length, 1);
  assert.equal(r2.remainder.length, 0);
  const parsed = parseSseEventBlock(r2.blocks[0]);
  assert.equal(parsed.text, "ti\u1ebfp t\u1ee5c \u00f1");
});

test("sessionRecovery extractLimitFromSseEvent matches free-limit events and respects freshness/resumedAt", () => {
  const resumedAt = new Map([["ses_a", 50_000]]);
  const now = 60_000;
  const stale = extractLimitFromSseEvent(
    {
      type: "session.step.failed",
      created: 45_000,
      data: { sessionID: "ses_a", error: { type: LIMIT_ERROR } },
    },
    { now, resumedAt }
  );
  assert.equal(stale, null, "events created before resumedAt should be suppressed");

  const valid = extractLimitFromSseEvent(
    {
      type: "session.execution.failed",
      created: 55_000,
      data: { sessionID: "ses_a", error: { type: LIMIT_ERROR, message: "Free usage limit reached." } },
    },
    { now, resumedAt }
  );
  assert.equal(valid.kind, "failed");
  assert.equal(valid.sessionID, "ses_a");

  const retryEv = extractLimitFromSseEvent(
    {
      type: "session.retry.scheduled",
      created: 58_000,
      data: { sessionID: "ses_b", error: { type: LIMIT_ERROR } },
    },
    { now, resumedAt }
  );
  assert.equal(retryEv.kind, "retry");
  assert.equal(retryEv.sessionID, "ses_b");

  assert.equal(isProbeSession("ses_probe_12345"), true);
  assert.equal(isProbeSession("ses_real", "IP probe"), true);
  assert.equal(isProbeSession("ses_real", "Minecraft"), false);
});

test("sessionRecovery findTrailingBarrenResumeId strips trailing barren resumes and keeps real work", () => {
  const msgs = [
    { id: "msg_1", type: "user", text: "Fix bug" },
    { id: "msg_2", type: "assistant", tokens: { output: 42 }, finish: "tool-calls" },
    { id: "msg_3", type: "assistant", finish: "error", error: { type: LIMIT_ERROR }, tokens: { output: 0 } },
    { id: "msg_4", type: "idle", outcome: "failed", error: { type: LIMIT_ERROR } },
    { id: "msg_5", type: "synthetic", text: AUTO_RESUME_TEXT, metadata: { autoResume: true } },
    { id: "msg_6", type: "assistant", finish: "error", error: { type: LIMIT_ERROR }, tokens: { output: 0 } },
    { id: "msg_7", type: "user", text: "tiep tuc" },
    { id: "msg_8", type: "assistant", finish: "error", error: { type: LIMIT_ERROR }, tokens: { output: 0 } },
    { id: "msg_9", type: "idle", outcome: "failed", error: { type: LIMIT_ERROR } },
  ];
  assert.equal(findTrailingBarrenResumeId(msgs), "msg_5");
  assert.equal(findTrailingBarrenResumeId([...msgs].reverse()), "msg_5");

  const withRealOutputAfterResume = [
    ...msgs,
    { id: "msg_10", type: "assistant", finish: "stop", tokens: { output: 120 }, content: [{ type: "text", text: "Done!" }] },
  ];
  assert.equal(findTrailingBarrenResumeId(withRealOutputAfterResume), null);
});

test("sessionRecovery blockingActiveSessions excludes probes, pending, and retry sessions", () => {
  const blocking = blockingActiveSessions(
    ["ses_probe_1", "ses_pending", "ses_retrying", "ses_other_active"],
    new Set(["ses_pending"]),
    new Set(["ses_retrying"])
  );
  assert.deepEqual(blocking, ["ses_other_active"]);
});

test("SessionRecoveryCoordinator watches SSE, cleans trailing retries, and resumes via /synthetic", async () => {
  const http = require("node:http");
  const calls = [];
  let sseRes = null;

  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      calls.push({ method: req.method, url: req.url, body: bodyStr ? JSON.parse(bodyStr) : null });

      if (req.url === "/api/event") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        sseRes = res;
        res.write('data: {"type":"server.connected"}\n\n');
        return;
      }
      if (req.url === "/api/session/ses_chat1/message?limit=100&order=desc") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          data: [
            { id: "msg_u1", type: "user", text: "Help", time: { created: 1000 } },
            { id: "msg_syn1", type: "synthetic", text: AUTO_RESUME_TEXT, metadata: { autoResume: true }, time: { created: 2000 } },
            { id: "msg_e1", type: "assistant", finish: "error", error: { type: LIMIT_ERROR }, time: { created: 3000 } },
          ].reverse(),
        }));
        return;
      }
      if (req.url === "/api/session/ses_chat1/revert/stage") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { messageID: "msg_syn1" } }));
        return;
      }
      if (req.url === "/api/session/ses_chat1/revert/commit") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === "/api/session/ses_chat1/synthetic") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { id: "msg_syn2" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const detected = [];

  const coord = new SessionRecoveryCoordinator({
    getEndpoint: () => ({ baseUrl, headers: { Authorization: "Basic dGVzdA==" } }),
    onLimitFailed: (info) => detected.push(info),
  });

  try {
    coord.start();
    for (let i = 0; i < 40 && !sseRes; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(sseRes, "SSE client should connect to /api/event");

    // Emit probe failure (must be ignored) and real chat failure (must be captured)
    sseRes.write(
      `data: ${JSON.stringify({ type: "session.step.failed", created: Date.now(), data: { sessionID: "ses_probe_tmp", error: { type: LIMIT_ERROR } } })}\n\n`
    );
    sseRes.write(
      `data: ${JSON.stringify({ type: "session.step.failed", created: Date.now(), data: { sessionID: "ses_chat1", error: { type: LIMIT_ERROR } } })}\n\n`
    );

    for (let i = 0; i < 40 && detected.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(detected.length, 1);
    assert.equal(detected[0].sessionID, "ses_chat1");
    assert.equal(coord.pendingSize(), 1);

    const resumeRes = await coord.resumeSession("ses_chat1");
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.mode, "synthetic");
    assert.equal(coord.pendingSize(), 0);

    const stageCall = calls.find((c) => c.url === "/api/session/ses_chat1/revert/stage");
    assert.deepEqual(stageCall.body, { messageID: "msg_syn1", files: false });
    const commitCall = calls.find((c) => c.url === "/api/session/ses_chat1/revert/commit");
    assert.ok(commitCall, "revert/commit should run after revert/stage");
    const synCall = calls.find((c) => c.url === "/api/session/ses_chat1/synthetic");
    assert.deepEqual(synCall.body, { text: AUTO_RESUME_TEXT, metadata: { autoResume: true } });

    const fs = require("node:fs");
    const path = require("node:path");
    const mainSrc = fs.readFileSync(path.join(__dirname, "..", "src", "main", "main.js"), "utf8");
    assert.ok(mainSrc.includes("SessionRecoveryCoordinator"), "main.js should integrate SessionRecoveryCoordinator");
    assert.ok(mainSrc.includes("waitForOtherActiveSessions"), "main.js should check active sessions before cutting sockets");
  } finally {
    coord.stop();
    if (sseRes) sseRes.end();
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("resolveOpenCodeCliPath ignores OpenCode Rune directories and prefers OpenCode-Infinite when present", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const os = require("node:os");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oc-cli-res-"));
  const prevLocal = process.env.LOCALAPPDATA;
  const prevAppData = process.env.APPDATA;
  const prevCliEnv = process.env.OPENCODE_CLI_PATH;
  try {
    const programs = path.join(tmp, "Programs");
    fs.mkdirSync(path.join(programs, "OpenCode Rune"), { recursive: true });
    fs.writeFileSync(path.join(programs, "OpenCode Rune", "opencode-cli.exe"), "rune");
    process.env.LOCALAPPDATA = tmp;
    process.env.APPDATA = tmp;
    delete process.env.OPENCODE_CLI_PATH;

    const { resolveOpenCodeCliPath } = require("../src/main/opencodeManager");
    const pickedNoInf = resolveOpenCodeCliPath("");
    assert.equal(pickedNoInf.includes("OpenCode Rune"), false, "must not auto-pick OpenCode Rune");

    fs.mkdirSync(path.join(programs, "OpenCode-Infinite"), { recursive: true });
    fs.writeFileSync(path.join(programs, "OpenCode-Infinite", "opencode-cli.exe"), "inf");
    const pickedInf = resolveOpenCodeCliPath("");
    assert.equal(pickedInf.includes("OpenCode-Infinite"), true, "should prefer OpenCode-Infinite when installed");

    const mgrSrc = fs.readFileSync(path.join(__dirname, "..", "src", "main", "opencodeManager.js"), "utf8");
    assert.ok(mgrSrc.includes("String(meta.cliPath || \"\") === String(this.cliPath || \"\")"), "warm attach must check cliPath");
    assert.ok(mgrSrc.includes("_enqueueLifecycle"), "OpenCodeServerManager should serialize start/stop lifecycle calls");
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    if (prevCliEnv === undefined) delete process.env.OPENCODE_CLI_PATH;
    else process.env.OPENCODE_CLI_PATH = prevCliEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("egressPlugin writes valid plugin, registers opencode.json without clobbering providers, and rotates epoch", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const os = require("node:os");
  const { pathToFileURL } = require("node:url");
  const { ensureEgressPlugin, bumpEgressEpoch } = require("../src/main/egressPlugin");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oc-egress-test-"));
  const prevEpoch = process.env.OPENCODE_EGRESS_EPOCH_FILE;
  try {
    const cfgDir = path.join(tmp, "config");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, "opencode.json"), JSON.stringify({
      providers: { deepai: { name: "DeepAI" } },
      plugin: ["file:///other/plugin.js"],
    }));

    const res = ensureEgressPlugin(cfgDir);
    assert.ok(fs.existsSync(res.pluginPath));
    const savedCfg = JSON.parse(fs.readFileSync(res.configPath, "utf8"));
    assert.equal(savedCfg.providers.deepai.name, "DeepAI");
    assert.ok(savedCfg.plugin.includes("file:///other/plugin.js"));
    assert.ok(savedCfg.plugin.includes(res.pluginHref));

    const epochFile = path.join(tmp, "egress-epoch");
    process.env.OPENCODE_EGRESS_EPOCH_FILE = epochFile;
    assert.equal(bumpEgressEpoch(epochFile), "1");

    const mod = await import(pathToFileURL(res.pluginPath).href);
    const hooks = new Map();
    await mod.default.setup({
      session: {
        hook(name, fn) { hooks.set(name, fn); },
      },
    });
    assert.ok(hooks.has("model.request"));
    assert.ok(hooks.has("http.request"));
    assert.ok(hooks.has("http.response"));

    const h1 = {
      "x-opencode-session-id": "ses_raw_123",
      "x-session-affinity": "ses_raw_123",
      "x-opencode-project": "63527df15625540b073f80fb5f1787a8d825d078",
    };
    hooks.get("model.request")({ sessionID: "ses_raw_123", model: { providerID: "opencode" }, headers: h1 });
    assert.match(h1["x-opencode-session-id"], /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assert.equal(h1["x-session-affinity"], h1["x-opencode-session-id"]);
    assert.notEqual(h1["x-opencode-project"], "63527df15625540b073f80fb5f1787a8d825d078");
    assert.match(h1["x-opencode-project"], /^[0-9a-f]{40}$/);

    // Bumping epoch rotates session and project IDs immediately
    assert.equal(bumpEgressEpoch(epochFile), "2");
    const h2 = {
      "x-opencode-session-id": "ses_raw_123",
      "x-session-affinity": "ses_raw_123",
      "x-opencode-project": "63527df15625540b073f80fb5f1787a8d825d078",
    };
    hooks.get("model.request")({ sessionID: "ses_raw_123", model: { providerID: "opencode" }, headers: h2 });
    assert.notEqual(h2["x-opencode-session-id"], h1["x-opencode-session-id"]);
    assert.notEqual(h2["x-opencode-project"], h1["x-opencode-project"]);
  } finally {
    if (prevEpoch === undefined) delete process.env.OPENCODE_EGRESS_EPOCH_FILE;
    else process.env.OPENCODE_EGRESS_EPOCH_FILE = prevEpoch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseProxyList applies defaultProtocol to bare entries while preserving explicit schemes", () => {
  const res = parseProxyList(
    "113.190.254.123:26914:V46Zws:r1Q4kt\nhttp://anhsoi:anhsoi@160.22.172.238:30910\n10.0.0.2:1080",
    "socks5"
  );
  assert.deepEqual(res.invalid, []);
  assert.deepEqual(res.valid, [
    "socks5://V46Zws:r1Q4kt@113.190.254.123:26914",
    "http://anhsoi:anhsoi@160.22.172.238:30910",
    "socks5://10.0.0.2:1080",
  ]);
});

test("buildProxyCandidateUrl normalizes bare host:port:user:pass and preserves explicit schemes", () => {
  const { buildProxyCandidateUrl } = require("../src/main/publicProxyPool");
  assert.equal(
    buildProxyCandidateUrl("160.191.240.152:23332:wjudaY:oVURcE", "http"),
    "http://wjudaY:oVURcE@160.191.240.152:23332"
  );
  assert.equal(
    buildProxyCandidateUrl("113.190.254.123:26914:V46Zws:r1Q4kt", "socks5"),
    "socks5://V46Zws:r1Q4kt@113.190.254.123:26914"
  );
  assert.equal(
    buildProxyCandidateUrl("socks5://user:pass@1.2.3.4:1080", "http"),
    "socks5://user:pass@1.2.3.4:1080"
  );
});
