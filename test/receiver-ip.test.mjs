import assert from "node:assert/strict";
import test from "node:test";

import { validateReceiverIp } from "../backend/src/validation.js";
import { validateReceiverAddress } from "../extension/lib/receiver-ip.js";

const VECTORS = [
  "192.168.1.105",
  " 10.0.0.1 ",
  "172.16.0.1",
  "172.31.255.255",
  "172.32.0.1",
  "172.15.0.1",
  "192.169.1.1",
  "8.8.8.8",
  "127.0.0.1",
  "127.0.0.2",
  "0.0.0.0",
  "255.255.255.255",
  "169.254.10.10",
  "01.2.3.4",
  "1.2.3",
  "1.2.3.4.5",
  "256.1.1.1",
  "0x0a.0.0.1",
  "192.168.1.1/24",
  "",
  "abc"
];

test("the popup accepts exactly what the backend accepts", () => {
  // The extension cannot know whether the backend runs in simulator mode, so it
  // offers 127.0.0.1 and lets the backend decide; compare against that mode.
  for (const input of VECTORS) {
    const client = validateReceiverAddress(input);
    const server = validateReceiverIp(input, { allowLoopback: true });
    assert.equal(client.valid, server.valid, `disagreement on ${JSON.stringify(input)}`);
    if (client.valid) {
      assert.equal(client.normalized, server.normalized);
    }
  }
});

test("the popup explains why an address is rejected", () => {
  assert.match(validateReceiverAddress("nope").message, /IPv4 address/);
  assert.match(validateReceiverAddress("8.8.8.8").message, /private LAN address/);
  assert.deepEqual(validateReceiverAddress("192.168.1.5"), { valid: true, normalized: "192.168.1.5" });
});
