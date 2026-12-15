import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const silentLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  fatal() {},
  child() {
    return silentLogger;
  }
};

export async function makeTempDir(prefix = "airplay-audio-test-") {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export function testConfig(overrides = {}) {
  return {
    backendHost: "127.0.0.1",
    backendPort: 8090,
    mediaHost: null,
    mediaPort: 0,
    airplayPort: 7000,
    allowLoopbackReceiver: false,
    bodyLimitBytes: 8 * 1024,
    maxWsMessageBytes: 512 * 1024,
    sessionIdleTimeoutMs: 20_000,
    sessionMaxDurationMs: 60 * 60_000,
    playlistReadyTimeoutMs: 2_000,
    receiverPollIntervalMs: 20,
    requestTimeoutMs: 10_000,
    connectionTimeoutMs: 5_000,
    runtimeRoot: path.join(os.tmpdir(), "airplay-audio-test-runtime"),
    ffmpegPath: "/usr/bin/ffmpeg",
    ...overrides
  };
}

/**
 * In-memory stand-ins for everything a session touches (filesystem, ffmpeg, media
 * plane, receiver), so session logic can be tested quickly and deterministically.
 */
export function createFakeDeps({
  playlistReady = true,
  playError = null,
  playbackInfoError = null,
  selectMediaHostError = null,
  receiverCheckError = null
} = {}) {
  const calls = {
    receiverChecks: [],
    clients: [],
    play: [],
    receiverStops: 0,
    clientCloses: 0,
    mediaCloses: 0,
    transcoderStops: 0,
    dirRemovals: 0,
    frames: []
  };

  const transcoders = [];
  function createFakeTranscoder() {
    let resolveExit;
    const transcoder = {
      playlistPath: "/fake/live.m3u8",
      exited: new Promise((resolve) => {
        resolveExit = resolve;
      }),
      write(frame) {
        calls.frames.push(frame);
        return true;
      },
      async stop() {
        calls.transcoderStops += 1;
        resolveExit({ code: 0, signal: null });
      },
      crash(code = 1) {
        resolveExit({ code, signal: null });
      }
    };
    transcoders.push(transcoder);
    return transcoder;
  }

  const deps = {
    selectMediaHost() {
      if (selectMediaHostError) {
        throw selectMediaHostError;
      }
      return { address: "192.168.1.20", interfaceName: "en0" };
    },
    async checkReceiverReachable(options) {
      calls.receiverChecks.push(options);
      if (receiverCheckError) {
        throw receiverCheckError;
      }
    },
    async createSessionDirectory(root, id) {
      return path.join(root, id);
    },
    async removeSessionDirectory() {
      calls.dirRemovals += 1;
    },
    async startMediaServer({ host, sessionId }) {
      return {
        urlFor: (fileName) => `http://${host}:8091/hls/${sessionId}/${fileName}`,
        async close() {
          calls.mediaCloses += 1;
        }
      };
    },
    startTranscoder() {
      return createFakeTranscoder();
    },
    async waitForPlaylist() {
      return playlistReady;
    },
    createAirPlayClient(options) {
      calls.clients.push(options);
      return {
        async serverInfo() {
          return { model: "AppleTV3,2", name: "Living Room" };
        },
        async play(url) {
          calls.play.push(url);
          if (playError) {
            throw playError;
          }
        },
        async playbackInfo() {
          if (playbackInfoError) {
            throw playbackInfoError;
          }
          return { rate: 1, position: 4, readyToPlay: true };
        },
        async stop() {
          calls.receiverStops += 1;
        },
        close() {
          calls.clientCloses += 1;
        }
      };
    }
  };

  return {
    deps,
    calls,
    get transcoder() {
      return transcoders.at(-1);
    }
  };
}

/** Resolves with the session once the manager reports it in `state`. */
export function waitForState(manager, state, { timeoutMs = 2_000 } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      manager.off("state", onState);
      reject(new Error(`timed out waiting for state ${state}`));
    }, timeoutMs);
    function onState(session) {
      if (session.state === state) {
        clearTimeout(timer);
        manager.off("state", onState);
        resolve(session);
      }
    }
    manager.on("state", onState);
  });
}

export async function waitFor(predicate, { timeoutMs = 5_000, intervalMs = 25, message = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`timed out waiting for ${message}`);
}
