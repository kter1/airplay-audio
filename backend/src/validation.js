import crypto from "node:crypto";

const IPV4_SEGMENT_COUNT = 4;
const LOOPBACK_RECEIVER = "127.0.0.1";

export function parseIpv4(ip) {
  if (typeof ip !== "string") {
    return null;
  }

  const candidate = ip.trim();
  const segments = candidate.split(".");
  if (segments.length !== IPV4_SEGMENT_COUNT) {
    return null;
  }

  const octets = [];
  for (const segment of segments) {
    if (!/^\d{1,3}$/.test(segment)) {
      return null;
    }

    // Leading zeros are rejected because some parsers read them as octal.
    if (segment.length > 1 && segment.startsWith("0")) {
      return null;
    }

    const value = Number(segment);
    if (!Number.isInteger(value) || value < 0 || value > 255) {
      return null;
    }
    octets.push(value);
  }

  return octets;
}

export function isPrivateIpv4(octets) {
  if (!Array.isArray(octets) || octets.length !== IPV4_SEGMENT_COUNT) {
    return false;
  }

  const [first, second] = octets;
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

/**
 * Receivers must be on the private LAN. `allowLoopback` exists only for the local
 * receiver simulator and is off unless ALLOW_LOOPBACK_RECEIVER is set.
 */
export function validateReceiverIp(receiverIp, { allowLoopback = false } = {}) {
  const octets = parseIpv4(receiverIp);
  if (!octets) {
    return { valid: false, reason: "receiverIp must be a valid IPv4 address" };
  }

  const normalized = octets.join(".");
  if (allowLoopback && normalized === LOOPBACK_RECEIVER) {
    return { valid: true, normalized };
  }

  if (!isPrivateIpv4(octets)) {
    return {
      valid: false,
      reason: "receiverIp must be in a private LAN range (10.x, 172.16-31.x, or 192.168.x)"
    };
  }

  return { valid: true, normalized };
}

export function ensureJsonRequest(contentTypeHeader) {
  if (typeof contentTypeHeader !== "string") {
    return false;
  }

  return contentTypeHeader.toLowerCase().includes("application/json");
}

export function isLoopbackAddress(address) {
  if (typeof address !== "string") {
    return false;
  }

  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
}

/** Strips the IPv4-mapped IPv6 prefix Node reports for dual-stack sockets. */
export function normalizeRemoteAddress(address) {
  if (typeof address !== "string") {
    return null;
  }
  return address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
}

/**
 * A website can point its own domain at 127.0.0.1 (DNS rebinding) and then reach
 * this server from the visitor's browser. Its requests still carry that domain in
 * the Host header, so only the server's own local names are accepted.
 */
export function isAllowedHost(hostHeader, port, allowedNames = ["127.0.0.1", "localhost"]) {
  if (typeof hostHeader !== "string") {
    return false;
  }

  // Clients leave the port out of the Host header when it is HTTP's default, 80.
  const suffixes = port === 80 ? ["", ":80"] : [`:${port}`];
  const host = hostHeader.toLowerCase();
  return suffixes.some((suffix) => allowedNames.some((name) => host === `${name}${suffix}`));
}

/**
 * Browsers attach an Origin header to cross-origin fetches and to every WebSocket
 * handshake. Only the extension (chrome-extension://<32 a-p chars>) is a legitimate
 * browser caller; requests without an Origin come from non-browser local tools.
 * This blocks cross-site WebSocket hijacking, which CORS does not cover.
 */
export function isAllowedOrigin(originHeader) {
  if (originHeader === undefined) {
    return true;
  }
  return typeof originHeader === "string" && /^chrome-extension:\/\/[a-p]{32}$/.test(originHeader);
}

export function validateSessionToken(token) {
  return typeof token === "string" && /^[a-f0-9]{48}$/.test(token);
}

export function validateSessionId(sessionId) {
  return typeof sessionId === "string" && /^[a-f0-9]{24}$/.test(sessionId);
}

/** Constant-time comparison so response timing does not leak how much of a token matched. */
export function tokensMatch(expected, provided) {
  if (typeof expected !== "string" || typeof provided !== "string") {
    return false;
  }
  const expectedBuffer = Buffer.from(expected);
  const providedBuffer = Buffer.from(provided);
  if (expectedBuffer.length !== providedBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
}

export const WS_PROTOCOL = "airplay-audio.v1";
const WS_TOKEN_PREFIX = "token.";

/**
 * Browsers cannot set headers on a WebSocket handshake, so the session token travels
 * as a second subprotocol ("airplay-audio.v1, token.<hex>") instead of in the URL,
 * where it would end up in request logs.
 */
export function parseWsProtocols(protocolHeader) {
  if (typeof protocolHeader !== "string") {
    return { versionOk: false, token: null };
  }
  const offered = protocolHeader.split(",").map((value) => value.trim());
  const tokenEntry = offered.find((value) => value.startsWith(WS_TOKEN_PREFIX));
  return {
    versionOk: offered.includes(WS_PROTOCOL),
    token: tokenEntry ? tokenEntry.slice(WS_TOKEN_PREFIX.length) : null
  };
}
