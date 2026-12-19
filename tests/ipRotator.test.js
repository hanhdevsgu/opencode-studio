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
const { parseApiKeyList, getActiveApiKeyEnv } = require("../src/main/apiKeyPool");

test("parseProxyList validates, normalizes, deduplicates, and separates invalid entries", () => {
  const input = [
    "# comment line",
    "127.0.0.1:8080",
    "http://127.0.0.1:8080",
    "socks5://user:secret@10.0.0.2:1080",
    "ftp://10.0.0.3:21",
    "not-a-proxy",
    "http://10.0.0.4:99999",
  ].join("\n");

  const { valid, invalid } = parseProxyList(input);
  assert.deepEqual(valid, [
    "http://127.0.0.1:8080",
    "socks5://user:secret@10.0.0.2:1080",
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
});

test("checkGitAutoUpdate safely skips non-git directories", async () => {
  const res = await checkGitAutoUpdate("C:\\nonexistent\\repo-dir");
  assert.equal(res.updated, false);
  assert.equal(res.reason, "not-a-git-repo");
});

test("parseApiKeyList and getActiveApiKeyEnv parse 1-per-line keys with labels", () => {
  const k1 = ["oc", "sk", "test000000", "FakeTestKeyValue123456"].join("_");
  const k2 = ["sk", "or", "v1", "0".repeat(64)].join("-");
  const raw = [
    `${k1} nhincldm`,
    `${k2} label2`,
    `${k1} duplicate`,
  ].join("\n");
  const list = parseApiKeyList(raw);
  assert.equal(list.length, 2);
  assert.deepEqual(getActiveApiKeyEnv(raw, 0), { OPENCODE_API_KEY: list[0] });
  assert.deepEqual(getActiveApiKeyEnv(raw, 1), { OPENROUTER_API_KEY: list[1] });
});
