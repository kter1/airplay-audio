import assert from "node:assert/strict";
import test from "node:test";

import {
  ensureJsonRequest,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackAddress,
  normalizeRemoteAddress,
  parseIpv4,
  parseWsProtocols,
  tokensMatch,
  validateReceiverIp,
  validateSessionId,
  validateSessionToken
} from "../src/validation.js";

test("parseIpv4 returns octets for valid IPv4", () => {
  assert.deepEqual(parseIpv4("192.168.1.12"), [192, 168, 1, 12]);
  assert.deepEqual(parseIpv4("  10.0.0.1  "), [10, 0, 0, 1]);
});

test("parseIpv4 rejects malformed and ambiguous input", () => {
  for (const input of [
    "",
    "1.2.3",
    "1.2.3.4.5",
    "256.1.1.1",
    "1.2.3.-1",
    "01.2.3.4", // leading zero: octal in some parsers
    "0x7f.0.0.1", // hex notation
    "1e2.0.0.1",
    "a.b.c.d",
    "192.168.1.1/24",
    "::1",
    null,
    undefined,
    42,
    ["192", "168", "1", "1"]
  ]) {
    assert.equal(parseIpv4(input), null, `expected ${JSON.stringify(input)} to be rejected`);
  }
});

test("validateReceiverIp rejects public IPv4", () => {
  const result = validateReceiverIp("8.8.8.8");
  assert.equal(result.valid, false);
});

test("validateReceiverIp accepts RFC1918 IPv4", () => {
  const result = validateReceiverIp("10.24.11.7");
  assert.equal(result.valid, true);
  assert.equal(result.normalized, "10.24.11.7");
});

test("validateReceiverIp enforces the exact RFC 1918 boundaries", () => {
  const cases = {
    "10.0.0.0": true,
    "10.255.255.255": true,
    "172.15.255.255": false,
    "172.16.0.0": true,
    "172.31.255.255": true,
    "172.32.0.0": false,
    "192.167.255.255": false,
    "192.168.0.1": true,
    "192.169.0.1": false,
    "169.254.1.1": false, // link-local
    "100.64.0.1": false, // carrier-grade NAT
    "0.0.0.0": false
  };
  for (const [ip, expected] of Object.entries(cases)) {
    assert.equal(validateReceiverIp(ip).valid, expected, ip);
  }
});

test("validateReceiverIp allows loopback only when the simulator flag is on", () => {
  assert.equal(validateReceiverIp("127.0.0.1").valid, false);
  assert.deepEqual(validateReceiverIp("127.0.0.1", { allowLoopback: true }), {
    valid: true,
    normalized: "127.0.0.1"
  });
  assert.equal(validateReceiverIp("127.0.0.2", { allowLoopback: true }).valid, false);
});

test("ensureJsonRequest enforces JSON content type", () => {
  assert.equal(ensureJsonRequest("application/json"), true);
  assert.equal(ensureJsonRequest("application/json; charset=utf-8"), true);
  assert.equal(ensureJsonRequest("text/plain"), false);
  assert.equal(ensureJsonRequest(undefined), false);
});

test("loopback validation handles IPv4 and IPv6 loopback", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("192.168.1.10"), false);
  assert.equal(isLoopbackAddress(undefined), false);
});

test("normalizeRemoteAddress strips the IPv4-mapped IPv6 prefix", () => {
  assert.equal(normalizeRemoteAddress("::ffff:192.168.1.9"), "192.168.1.9");
  assert.equal(normalizeRemoteAddress("192.168.1.9"), "192.168.1.9");
  assert.equal(normalizeRemoteAddress(undefined), null);
});

test("session token and id validators enforce expected shape", () => {
  assert.equal(validateSessionId("a".repeat(24)), true);
  assert.equal(validateSessionId("A".repeat(24)), false);
  assert.equal(validateSessionToken("b".repeat(48)), true);
  assert.equal(validateSessionToken("1".repeat(47)), false);
});

test("tokensMatch compares exactly and tolerates bad input", () => {
  const token = "ab".repeat(24);
  assert.equal(tokensMatch(token, token), true);
  assert.equal(tokensMatch(token, `${token.slice(0, -1)}c`), false);
  assert.equal(tokensMatch(token, token.slice(1)), false);
  assert.equal(tokensMatch(token, undefined), false);
});

test("isAllowedHost accepts only the local backend address", () => {
  assert.equal(isAllowedHost("127.0.0.1:8090", 8090), true);
  assert.equal(isAllowedHost("localhost:8090", 8090), true);
  assert.equal(isAllowedHost("LOCALHOST:8090", 8090), true);
  assert.equal(isAllowedHost("attacker.example:8090", 8090), false);
  assert.equal(isAllowedHost("127.0.0.1.attacker.example:8090", 8090), false);
  assert.equal(isAllowedHost("127.0.0.1:9999", 8090), false);
  assert.equal(isAllowedHost("127.0.0.1", 8090), false);
  assert.equal(isAllowedHost(undefined, 8090), false);
});

test("isAllowedHost accepts an omitted port only on port 80", () => {
  assert.equal(isAllowedHost("127.0.0.1", 80), true);
  assert.equal(isAllowedHost("localhost:80", 80), true);
  assert.equal(isAllowedHost("attacker.example", 80), false);
});

test("isAllowedHost can be scoped to a specific bound address", () => {
  assert.equal(isAllowedHost("192.168.1.20:8091", 8091, ["192.168.1.20"]), true);
  assert.equal(isAllowedHost("localhost:8091", 8091, ["192.168.1.20"]), false);
});

test("isAllowedOrigin admits the extension and non-browser clients only", () => {
  assert.equal(isAllowedOrigin(undefined), true);
  assert.equal(isAllowedOrigin(`chrome-extension://${"a".repeat(32)}`), true);
  assert.equal(isAllowedOrigin("https://attacker.example"), false);
  assert.equal(isAllowedOrigin("null"), false);
  assert.equal(isAllowedOrigin("chrome-extension://short"), false);
  assert.equal(isAllowedOrigin(`chrome-extension://${"a".repeat(32)}.attacker.example`), false);
});

test("parseWsProtocols extracts the version and token subprotocols", () => {
  const token = "c".repeat(48);
  assert.deepEqual(parseWsProtocols(`airplay-audio.v1, token.${token}`), { versionOk: true, token });
  assert.deepEqual(parseWsProtocols(`token.${token}`), { versionOk: false, token });
  assert.deepEqual(parseWsProtocols("airplay-audio.v1"), { versionOk: true, token: null });
  assert.deepEqual(parseWsProtocols(undefined), { versionOk: false, token: null });
});
