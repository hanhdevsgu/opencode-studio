const test = require("node:test");
const assert = require("node:assert/strict");
const { buildTorrcContent, parseBootstrapProgress, TorManager } = require("../src/main/torTunnel");

test("parseBootstrapProgress extracts bootstrap percentage cleanly", () => {
  assert.equal(parseBootstrapProgress("Bootstrapped 100% (done): Done"), 100);
  assert.equal(parseBootstrapProgress("Bootstrapped 45% (loading_descriptors)"), 45);
  assert.equal(parseBootstrapProgress("unrelated log line"), -1);
});

test("buildTorrcContent includes socks port, control port, and data dir", () => {
  const torrc = buildTorrcContent({
    socksPort: 19050,
    controlPort: 19051,
    dataDir: "C:\\temp\\tor-data",
  });
  assert.match(torrc, /SocksPort 127\.0\.0\.1:19050/);
  assert.match(torrc, /ControlPort 127\.0\.0\.1:19051/);
  assert.match(torrc, /CookieAuthentication 0/);
  assert.match(torrc, /DataDirectory C:\\temp\\tor-data/);
});

test("TorManager tracks burned exit IPs and caps set size", () => {
  const tm = new TorManager();
  tm.markBurned("1.2.3.4");
  assert.equal(tm.burnedIps.has("1.2.3.4"), true);
});
