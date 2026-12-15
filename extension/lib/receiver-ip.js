// Client-side receiver validation. This is a usability check only: the backend
// re-validates every address authoritatively (backend/src/validation.js), and a
// contract test keeps the two implementations in agreement.

export function parseIpv4(ip) {
  if (typeof ip !== "string") {
    return null;
  }
  const segments = ip.trim().split(".");
  if (segments.length !== 4) {
    return null;
  }
  const octets = [];
  for (const segment of segments) {
    if (!/^\d{1,3}$/.test(segment) || (segment.length > 1 && segment.startsWith("0"))) {
      return null;
    }
    const value = Number(segment);
    if (value > 255) {
      return null;
    }
    octets.push(value);
  }
  return octets;
}

export function isPrivateIpv4([first, second]) {
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

/**
 * Accepts RFC 1918 addresses, plus 127.0.0.1 for the local receiver simulator (the
 * backend only honours that when started in simulator mode).
 */
export function validateReceiverAddress(raw) {
  const octets = parseIpv4(raw);
  if (!octets) {
    return { valid: false, message: "Enter an IPv4 address, like 192.168.1.105." };
  }
  const normalized = octets.join(".");
  if (normalized !== "127.0.0.1" && !isPrivateIpv4(octets)) {
    return {
      valid: false,
      message: "Use the receiver's private LAN address (10.x, 172.16–31.x or 192.168.x)."
    };
  }
  return { valid: true, normalized };
}
