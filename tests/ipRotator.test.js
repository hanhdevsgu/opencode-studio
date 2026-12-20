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
