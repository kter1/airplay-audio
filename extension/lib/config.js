// The extension talks to exactly one place: the loopback control plane. This value is
// pinned (and checked by scripts/policy-check.mjs) to match manifest host_permissions.
export const BACKEND_URL = "http://127.0.0.1:8090";

// Versioned WebSocket subprotocol; the session token travels as a second subprotocol.
export const WS_PROTOCOL = "airplay-audio.v1";
