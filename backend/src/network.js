import os from "node:os";

import { parseIpv4 } from "./validation.js";

function toUint32(ip) {
  const octets = parseIpv4(ip);
  if (!octets) {
    return null;
  }
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

function isIpv4Family(family) {
  // Node 18.0-18.3 reported the family as a number; later versions use "IPv4".
  return family === "IPv4" || family === 4;
}

function listIpv4Addresses(interfaces) {
  const addresses = [];
  for (const [name, entries] of Object.entries(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (isIpv4Family(entry.family) && !entry.internal) {
        addresses.push({ name, address: entry.address, netmask: entry.netmask });
      }
    }
  }
  return addresses;
}

export function isSameSubnet(addressA, addressB, netmask) {
  const a = toUint32(addressA);
  const b = toUint32(addressB);
  const mask = toUint32(netmask);
  if (a === null || b === null || mask === null) {
    return false;
  }
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

/**
 * Picks the address the media plane should bind to: the one local interface that
 * shares a subnet with the receiver. Binding to that single address (never all
 * interfaces) keeps the HLS listener off every other network the machine is on.
 */
export function selectMediaHost(receiverIp, { override = null, interfaces = os.networkInterfaces() } = {}) {
  if (receiverIp === "127.0.0.1") {
    return { address: "127.0.0.1", interfaceName: "loopback" };
  }

  const candidates = listIpv4Addresses(interfaces);

  if (override) {
    const match = candidates.find((candidate) => candidate.address === override);
    if (!match) {
      throw new Error(`MEDIA_HOST ${override} is not assigned to any local network interface`);
    }
    return { address: match.address, interfaceName: match.name };
  }

  const match = candidates.find((candidate) =>
    isSameSubnet(candidate.address, receiverIp, candidate.netmask)
  );
  if (!match) {
    throw new Error(
      `no local network interface shares a subnet with receiver ${receiverIp}; ` +
        "connect to the receiver's network or set MEDIA_HOST"
    );
  }
  return { address: match.address, interfaceName: match.name };
}
