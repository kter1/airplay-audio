import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

export const PLAYLIST_NAME = "live.m3u8";
const SEGMENT_PATTERN = "segment_%03d.ts";
const HLS_SEGMENT_SECONDS = 2;

export function ensurePathWithinRoot(rootDir, candidatePath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (
    resolvedCandidate !== resolvedRoot &&
    !resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new Error("Resolved path escapes runtime root");
  }
  return resolvedCandidate;
}

export async function createSessionDirectory(runtimeRoot, sessionId) {
  const sessionDir = ensurePathWithinRoot(runtimeRoot, path.join(runtimeRoot, sessionId));
  await fs.mkdir(sessionDir, { recursive: true, mode: 0o700 });
  return sessionDir;
}

export async function removeSessionDirectory(runtimeRoot, sessionId) {
  const sessionDir = ensurePathWithinRoot(runtimeRoot, path.join(runtimeRoot, sessionId));
  await fs.rm(sessionDir, { recursive: true, force: true });
}

/** WebM/Opus from MediaRecorder on stdin -> AAC in a sliding-window live HLS playlist. */
export function buildFfmpegArgs(sessionDir) {
  return [
    "-hide_banner",
    "-loglevel", "error",
    "-fflags", "+genpts",
    "-f", "webm",
    "-i", "pipe:0",
    "-vn",
    "-acodec", "aac",
    "-b:a", "128k",
    "-f", "hls",
    "-hls_time", String(HLS_SEGMENT_SECONDS),
    "-hls_list_size", "6",
    "-hls_flags", "delete_segments+omit_endlist",
    "-hls_segment_filename", path.resolve(sessionDir, SEGMENT_PATTERN),
    path.resolve(sessionDir, PLAYLIST_NAME)
  ];
}

/** Starts ffmpeg; rejects if the process cannot be launched. */
export async function startTranscoder({ ffmpegPath, sessionDir, logger }) {
  const child = spawn(ffmpegPath, buildFfmpegArgs(sessionDir), {
    stdio: ["pipe", "ignore", "pipe"],
    shell: false
  });

  // Without these listeners a spawn failure or a write after ffmpeg exits (EPIPE)
  // would be an unhandled 'error' event and crash the whole backend.
  child.on("error", (error) => {
    logger.error({ event: "ffmpeg-error", error: error.message }, "ffmpeg process error");
  });
  child.stdin.on("error", (error) => {
    logger.warn({ event: "ffmpeg-stdin-error", error: error.message }, "ffmpeg stdin closed");
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    logger.warn({ event: "ffmpeg-stderr", chunk: chunk.trim() }, "ffmpeg emitted stderr output");
  });

  // Settles exactly once, whether ffmpeg exits or never manages to start.
  const exited = once(child, "exit").then(
    ([code, signal]) => ({ code, signal }),
    (error) => ({ code: null, signal: null, error })
  );

  await once(child, "spawn").catch((error) => {
    throw new Error(`ffmpeg could not be started (${error.code ?? error.message})`, { cause: error });
  });

  function isRunning() {
    return child.exitCode === null && child.signalCode === null;
  }

  function write(frame) {
    if (!isRunning() || child.stdin.destroyed) {
      return false;
    }
    return child.stdin.write(frame);
  }

  async function waitForExit(timeoutMs) {
    // An unref'd timer so a pending timeout never keeps the process alive.
    const timer = delay(timeoutMs, "timeout", { ref: false });
    return (await Promise.race([exited, timer])) !== "timeout";
  }

  async function stop(reason) {
    if (!isRunning()) {
      return;
    }
    // Closing stdin lets ffmpeg flush its last segment and exit on its own.
    child.stdin.end();
    if (await waitForExit(1_000)) {
      return;
    }
    child.kill("SIGTERM");
    if (await waitForExit(1_500)) {
      return;
    }
    logger.warn({ event: "ffmpeg-force-kill", reason }, "forcing ffmpeg shutdown");
    child.kill("SIGKILL");
    await exited;
  }

  return {
    child,
    exited,
    playlistPath: path.resolve(sessionDir, PLAYLIST_NAME),
    write,
    stop
  };
}

export function countPlaylistSegments(playlistText) {
  return (playlistText.match(/^#EXTINF:/gm) ?? []).length;
}

/**
 * Resolves true once the playlist lists `minSegments` segments, false on timeout or
 * abort. RFC 8216 §6.3.3 says players start at least three target durations from the
 * live edge, so asking a receiver to play before then makes it stall or give up.
 */
export async function waitForPlaylist(playlistPath, { minSegments = 3, timeoutMs = 20_000, intervalMs = 250, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      return false;
    }
    try {
      const text = await fs.readFile(playlistPath, "utf8");
      if (countPlaylistSegments(text) >= minSegments) {
        return true;
      }
    } catch {
      // ffmpeg writes the playlist only after the first segment is complete.
    }
    try {
      await delay(intervalMs, undefined, { signal });
    } catch {
      return false;
    }
  }
  return false;
}
