import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isPrivateIpv4, parseIpv4 } from "./validation.js";

/** The control plane never listens anywhere but loopback. */
export const LOOPBACK_HOST = "127.0.0.1";

/** ffmpeg is only ever executed from one of these absolute paths (or an explicit FFMPEG_PATH). */
export const FFMPEG_CANDIDATES = Object.freeze([
  "/opt/homebrew/bin/ffmpeg",
  "/usr/local/bin/ffmpeg",
  "/usr/bin/ffmpeg"
]);

function readInteger(env, name, fallback, min, max) {
  const raw = env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function readFlag(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === "" || raw === "0" || raw === "false") {
    return false;
  }
  if (raw === "1" || raw === "true") {
    return true;
  }
  throw new Error(`${name} must be one of 0, 1, true, false`);
}

export function resolveFfmpegPath(explicitPath, candidates = FFMPEG_CANDIDATES) {
  const searchOrder = explicitPath ? [explicitPath, ...candidates] : candidates;
  for (const candidate of searchOrder) {
    if (!path.isAbsolute(candidate)) {
      continue;
    }
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not installed here; keep looking through the known-safe absolute paths.
    }
  }
  return null;
}

/**
 * Reads and validates configuration once at startup. Invalid values fail fast with a
 * message naming the variable, rather than surfacing later as confusing runtime errors.
 */
export function loadConfig(env = process.env) {
  const backendHost = env.BACKEND_HOST || LOOPBACK_HOST;
  if (backendHost !== LOOPBACK_HOST) {
    throw new Error("BACKEND_HOST must remain 127.0.0.1 for local-only security posture");
  }

  const backendPort = readInteger(env, "BACKEND_PORT", 8090, 1, 65535);
  const mediaPort = readInteger(env, "MEDIA_PORT", 8091, 1, 65535);
  if (mediaPort === backendPort) {
    throw new Error("MEDIA_PORT must differ from BACKEND_PORT");
  }

  const mediaHost = env.MEDIA_HOST || null;
  if (mediaHost !== null && !isPrivateIpv4(parseIpv4(mediaHost))) {
    throw new Error("MEDIA_HOST must be a private (RFC 1918) IPv4 address of this machine");
  }

  return Object.freeze({
    backendHost,
    backendPort,
    mediaHost,
    mediaPort,
    airplayPort: readInteger(env, "AIRPLAY_PORT", 7000, 1, 65535),
    allowLoopbackReceiver: readFlag(env, "ALLOW_LOOPBACK_RECEIVER"),
    bodyLimitBytes: readInteger(env, "BODY_LIMIT_BYTES", 8 * 1024, 1024, 1024 * 1024),
    maxWsMessageBytes: readInteger(env, "MAX_WS_MESSAGE_BYTES", 512 * 1024, 1024, 2 * 1024 * 1024),
    sessionIdleTimeoutMs: readInteger(env, "SESSION_IDLE_TIMEOUT_MS", 20_000, 5_000, 10 * 60_000),
    sessionMaxDurationMs: readInteger(env, "SESSION_MAX_DURATION_MS", 60 * 60_000, 30_000, 4 * 60 * 60_000),
    playlistReadyTimeoutMs: 20_000,
    receiverPollIntervalMs: 2_000,
    requestTimeoutMs: 10_000,
    connectionTimeoutMs: 5_000,
    runtimeRoot: path.resolve(os.tmpdir(), "airplay_audio_runtime"),
    ffmpegPath: resolveFfmpegPath(env.FFMPEG_PATH)
  });
}
