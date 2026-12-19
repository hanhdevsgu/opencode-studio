const test = require("node:test");
const assert = require("node:assert/strict");
const { ProxyRotator, parseProxyList, maskProxyUrl } = require("../src/main/ipRotator");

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
