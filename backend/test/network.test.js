import assert from "node:assert/strict";
import test from "node:test";

import { isSameSubnet, selectMediaHost } from "../src/network.js";

const interfaces = {
  lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", internal: true }],
  en0: [
    { address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", internal: false },
    { address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", internal: false }
  ],
  utun3: [{ address: "10.8.0.2", netmask: "255.255.0.0", family: 4, internal: false }]
};

test("isSameSubnet compares masked network addresses", () => {
  assert.equal(isSameSubnet("192.168.1.20", "192.168.1.77", "255.255.255.0"), true);
  assert.equal(isSameSubnet("192.168.1.20", "192.168.2.77", "255.255.255.0"), false);
  assert.equal(isSameSubnet("10.8.0.2", "10.8.200.9", "255.255.0.0"), true);
  assert.equal(isSameSubnet("bad", "10.8.200.9", "255.255.0.0"), false);
});

test("selectMediaHost binds to the interface on the receiver's subnet", () => {
  assert.deepEqual(selectMediaHost("192.168.1.77", { interfaces }), {
    address: "192.168.1.20",
    interfaceName: "en0"
  });
  // Older Node versions report family as the number 4.
  assert.deepEqual(selectMediaHost("10.8.3.4", { interfaces }), { address: "10.8.0.2", interfaceName: "utun3" });
});

test("selectMediaHost refuses receivers no local interface can reach", () => {
  assert.throws(() => selectMediaHost("172.16.0.9", { interfaces }), /no local network interface shares a subnet/);
});

test("selectMediaHost honours a MEDIA_HOST override only if it is a local address", () => {
  assert.equal(selectMediaHost("172.16.0.9", { interfaces, override: "192.168.1.20" }).address, "192.168.1.20");
  assert.throws(() => selectMediaHost("192.168.1.77", { interfaces, override: "192.168.1.99" }), /not assigned/);
});

test("selectMediaHost keeps the simulator on loopback", () => {
  assert.deepEqual(selectMediaHost("127.0.0.1", { interfaces: {} }), {
    address: "127.0.0.1",
    interfaceName: "loopback"
  });
});
