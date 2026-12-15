import crypto from "node:crypto";
import { EventEmitter } from "node:events";

import { checkReceiverReachable, createAirPlayClient } from "./airplay-client.js";
import { startMediaServer } from "./media-server.js";
import { selectMediaHost } from "./network.js";
import {
  PLAYLIST_NAME,
  createSessionDirectory,
  removeSessionDirectory,
  startTranscoder,
  waitForPlaylist
} from "./transcoder.js";
import { tokensMatch } from "./validation.js";

export const SessionState = Object.freeze({
  AWAITING_AUDIO: "awaiting-audio",
  BUFFERING: "buffering",
  STARTING_PLAYBACK: "starting-playback",
  PLAYING: "playing",
  ENDED: "ended"
});

/** An error with an HTTP status, raised when a session cannot be started. */
export class SessionError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.name = "SessionError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

const MIN_SEGMENTS_BEFORE_PLAY = 3;
const RECEIVER_FAILURE_LIMIT = 3;
const RECEIVER_CHECK_TIMEOUT_MS = 3_000;
const IDLE_CHECK_INTERVAL_MS = 2_000;

const defaultDeps = Object.freeze({
  checkReceiverReachable,
  createAirPlayClient,
  createSessionDirectory,
  removeSessionDirectory,
  selectMediaHost,
  startMediaServer,
  startTranscoder,
  waitForPlaylist
});

/** The JSON-safe, secret-free view of a session sent to clients. */
export function viewSession(session) {
  return {
    sessionId: session.id,
    receiverIp: session.receiverIp,
    state: session.state,
    startedAt: session.createdAt,
    mediaUrl: session.mediaUrl,
    bytesReceived: session.bytesReceived,
    receiver: { ...session.receiver },
    endReason: session.endReason,
    error: session.error
  };
}

function unref(timer) {
  timer?.unref?.();
  return timer;
}

/**
 * Owns the lifecycle of the (single) streaming session:
 *
 *   start ─► awaiting-audio ─► buffering ─► starting-playback ─► playing
 *                 │                │                │               │
 *                 └────────────────┴──── any failure, stop, ───────┴─► ended
 *                                        idle or max-duration timeout
 *
 * Every exit path goes through #teardown, which is idempotent and releases the
 * receiver, media plane, ffmpeg process, and session directory in that order. A new
 * session waits for that cleanup, because it reuses the media plane's port.
 * Emits "state" on every change and "ended" once, both with the session.
 */
export class SessionManager extends EventEmitter {
  #config;
  #logger;
  #deps;
  #active = null;
  #startQueue = Promise.resolve();
  #teardowns = new WeakMap();
  #cleanups = new Set();

  constructor({ config, logger, deps = {} }) {
    super();
    this.#config = config;
    this.#logger = logger;
    this.#deps = { ...defaultDeps, ...deps };
  }

  get active() {
    return this.#active;
  }

  /** Starts a session for a validated receiver IP. Concurrent calls run one at a time. */
  start(receiverIp) {
    const run = this.#startQueue.then(() => this.#start(receiverIp));
    this.#startQueue = run.catch(() => {});
    return run;
  }

  /** Returns the active session if the credentials match it, otherwise null. */
  authenticate(sessionId, token) {
    const session = this.#active;
    if (!session || session.id !== sessionId || !tokensMatch(session.token, token)) {
      return null;
    }
    return session;
  }

  /** Claims the session's single audio stream; false if one is already attached. */
  attachStream(session) {
    if (session.ended || session.streamAttached) {
      return false;
    }
    session.streamAttached = true;
    return true;
  }

  /** Feeds one chunk of WebM audio to ffmpeg; false if the session has ended. */
  ingest(session, frame) {
    if (session.ended) {
      return false;
    }
    session.lastChunkAt = Date.now();
    session.bytesReceived += frame.length;

    if (session.state === SessionState.AWAITING_AUDIO) {
      this.#setState(session, SessionState.BUFFERING);
      void this.#runPlayback(session);
    }

    if (!session.transcoder.write(frame) && !session.backpressureLogged) {
      session.backpressureLogged = true;
      this.#logger.warn({ event: "backpressure", sessionId: session.id }, "ffmpeg stdin backpressure");
    }
    return true;
  }

  end(session, reason, error = null) {
    return this.#teardown(session, reason, error);
  }

  /** Ends the active session and waits for every session's cleanup, including earlier ones. */
  async shutdown() {
    await this.#startQueue; // A session still being set up has to be released too.
    if (this.#active) {
      void this.#teardown(this.#active, "server-shutdown");
    }
    await this.#cleanupsDone();
  }

  async #cleanupsDone() {
    await Promise.allSettled(this.#cleanups);
  }

  async #start(receiverIp) {
    const config = this.#config;
    if (!config.ffmpegPath) {
      throw new SessionError(
        503,
        "ffmpeg_missing",
        "ffmpeg not found at approved local paths; install ffmpeg to start streaming"
      );
    }

    // Checked first, so a receiver that cannot be reached does not end the current cast.
    let mediaHost;
    try {
      mediaHost = this.#deps.selectMediaHost(receiverIp, { override: config.mediaHost });
    } catch (error) {
      throw new SessionError(409, "no_route_to_receiver", error.message);
    }
    // A route is not enough: a receiver that is off would otherwise fail only once audio
    // has buffered, after the current cast was already ended for it.
    try {
      await this.#deps.checkReceiverReachable({
        host: receiverIp,
        port: config.airplayPort,
        localAddress: mediaHost.address,
        timeoutMs: RECEIVER_CHECK_TIMEOUT_MS
      });
    } catch (error) {
      throw new SessionError(502, "receiver_unreachable", error.message);
    }

    if (this.#active) {
      void this.#teardown(this.#active, "replaced-by-new-session");
    }
    await this.#cleanupsDone();

    const session = {
      id: crypto.randomBytes(12).toString("hex"),
      token: crypto.randomBytes(24).toString("hex"),
      receiverIp,
      createdAt: new Date().toISOString(),
      state: SessionState.AWAITING_AUDIO,
      ended: false,
      endReason: null,
      error: null,
      streamAttached: false,
      playRequested: false,
      playAnswer: null,
      backpressureLogged: false,
      lastChunkAt: Date.now(),
      bytesReceived: 0,
      receiver: { model: null, name: null, rate: 0, position: null, readyToPlay: false },
      abort: new AbortController(),
      timers: {},
      sessionDir: null,
      mediaServer: null,
      mediaUrl: null,
      transcoder: null,
      airplay: null
    };

    try {
      session.sessionDir = await this.#deps.createSessionDirectory(config.runtimeRoot, session.id);
      session.mediaServer = await this.#deps.startMediaServer({
        host: mediaHost.address,
        port: config.mediaPort,
        sessionId: session.id,
        sessionDir: session.sessionDir,
        allowedClientIp: receiverIp,
        logger: this.#logger
      });
      session.mediaUrl = session.mediaServer.urlFor(PLAYLIST_NAME);
      session.transcoder = await this.#deps.startTranscoder({
        ffmpegPath: config.ffmpegPath,
        sessionDir: session.sessionDir,
        logger: this.#logger
      });
      session.airplay = this.#deps.createAirPlayClient({
        host: receiverIp,
        port: config.airplayPort,
        localAddress: mediaHost.address
      });
    } catch (error) {
      session.ended = true;
      this.#teardowns.set(session, Promise.resolve());
      await this.#releaseResources(session, "setup-failed");
      throw new SessionError(503, "session_setup_failed", error.message);
    }

    session.transcoder.exited.then(({ code, signal }) => {
      void this.#teardown(session, "transcoder-exited", {
        code: "transcoder_exited",
        message: `ffmpeg exited unexpectedly (code ${code}, signal ${signal})`
      });
    });

    session.timers.maxDuration = unref(
      setTimeout(() => void this.#teardown(session, "max-duration-reached"), config.sessionMaxDurationMs)
    );
    session.timers.idle = unref(
      setInterval(() => {
        if (Date.now() - session.lastChunkAt > config.sessionIdleTimeoutMs) {
          void this.#teardown(session, "idle-timeout", {
            code: "idle_timeout",
            message: "no audio received from the extension"
          });
        }
      }, IDLE_CHECK_INTERVAL_MS)
    );

    this.#active = session;
    this.#logger.info(
      { event: "session-started", sessionId: session.id, receiverIp, mediaUrl: session.mediaUrl },
      "session started"
    );
    this.#emitState(session);
    return session;
  }

  async #runPlayback(session) {
    try {
      const ready = await this.#deps.waitForPlaylist(session.transcoder.playlistPath, {
        minSegments: MIN_SEGMENTS_BEFORE_PLAY,
        timeoutMs: this.#config.playlistReadyTimeoutMs,
        signal: session.abort.signal
      });
      if (session.ended) {
        return;
      }
      if (!ready) {
        await this.#teardown(session, "no-playable-audio", {
          code: "no_playable_audio",
          message: "ffmpeg did not produce HLS segments in time"
        });
        return;
      }

      this.#setState(session, SessionState.STARTING_PLAYBACK);
      try {
        Object.assign(session.receiver, await session.airplay.serverInfo());
      } catch (error) {
        // Optional metadata; /play below reports any real connectivity problem.
        this.#logger.info({ event: "server-info-unavailable", error: error.message }, "receiver info unavailable");
      }
      if (session.ended) {
        return;
      }

      session.playRequested = true;
      try {
        session.playAnswer = session.airplay.play(session.mediaUrl);
        await session.playAnswer;
      } catch (error) {
        // An HTTP status is a definite refusal. After a timeout or a lost connection the
        // receiver may be playing anyway, so teardown still has to tell it to stop.
        session.playRequested = !error.status;
        throw error;
      }
      if (session.ended) {
        return;
      }
      this.#setState(session, SessionState.PLAYING);
      this.#pollReceiver(session);
    } catch (error) {
      await this.#teardown(session, "playback-failed", { code: "playback_failed", message: error.message });
    }
  }

  #pollReceiver(session) {
    let consecutiveFailures = 0;
    const poll = async () => {
      if (session.ended) {
        return;
      }
      try {
        Object.assign(session.receiver, await session.airplay.playbackInfo());
        consecutiveFailures = 0;
        this.#emitState(session);
      } catch (error) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= RECEIVER_FAILURE_LIMIT) {
          await this.#teardown(session, "receiver-unreachable", {
            code: "receiver_unreachable",
            message: error.message
          });
          return;
        }
      }
      if (!session.ended) {
        session.timers.poll = unref(setTimeout(poll, this.#config.receiverPollIntervalMs));
      }
    };
    session.timers.poll = unref(setTimeout(poll, this.#config.receiverPollIntervalMs));
  }

  #setState(session, state) {
    session.state = state;
    this.#emitState(session);
  }

  #emitState(session) {
    this.emit("state", session);
  }

  /** Idempotent: every caller gets the same promise, which settles once cleanup is done. */
  #teardown(session, reason, error = null) {
    let pending = this.#teardowns.get(session);
    if (!pending) {
      // Record the promise before running anything: "ended" listeners fire
      // synchronously and may call end() again, which must join this teardown.
      let settle;
      pending = new Promise((resolve, reject) => {
        settle = { resolve, reject };
      });
      this.#teardowns.set(session, pending);
      this.#cleanups.add(pending);
      this.#runTeardown(session, reason, error)
        .then(settle.resolve, settle.reject)
        .finally(() => this.#cleanups.delete(pending));
    }
    return pending;
  }

  async #runTeardown(session, reason, error) {
    session.ended = true;
    session.endReason = reason;
    session.error = error;
    session.state = SessionState.ENDED;
    if (this.#active === session) {
      this.#active = null;
    }
    session.abort.abort();
    clearTimeout(session.timers.maxDuration);
    clearInterval(session.timers.idle);
    clearTimeout(session.timers.poll);

    // Tell listeners first so the client learns why without waiting for cleanup.
    this.emit("state", session);
    this.emit("ended", session);

    await this.#releaseResources(session, reason);
    this.#logger.info({ event: "session-ended", sessionId: session.id, reason, error }, "session ended");
  }

  async #releaseResources(session, reason) {
    const steps = [
      async () => {
        // Requests share one connection, so let a pending /play finish (it has its own time
        // limit); otherwise /stop would spend its limit waiting behind it.
        await session.playAnswer?.catch(() => {});
        if (session.airplay && session.playRequested) {
          await session.airplay.stop();
        }
      },
      async () => session.airplay?.close(),
      async () => session.mediaServer?.close(),
      async () => session.transcoder?.stop(reason),
      async () => {
        if (session.sessionDir) {
          await this.#deps.removeSessionDirectory(this.#config.runtimeRoot, session.id);
        }
      }
    ];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        this.#logger.warn({ event: "cleanup-step-failed", sessionId: session.id, error: error.message }, "cleanup step failed");
      }
    }
  }
}
