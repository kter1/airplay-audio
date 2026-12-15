import assert from "node:assert/strict";
import test from "node:test";

import { AirPlayError } from "../src/airplay-client.js";
import { SessionError, SessionManager, SessionState, viewSession } from "../src/session-manager.js";
import { createFakeDeps, silentLogger, testConfig, waitForState } from "./helpers.js";

function setup({ config = {}, overrideDeps = () => ({}), ...fakeOptions } = {}) {
  const fakes = createFakeDeps(fakeOptions);
  fakes.manager = new SessionManager({ config: testConfig(config), logger: silentLogger, deps: { ...fakes.deps, ...overrideDeps(fakes.deps) } });
  return fakes;
}

/** Resolves once a session has ended and its cleanup has finished. */
function endedWith(manager, { timeoutMs = 2_000 } = {}) {
  return new Promise((resolve, reject) => {
    // A ref'd timer keeps the event loop alive; session timers are unref'd by design.
    const timer = setTimeout(() => reject(new Error("timed out waiting for the session to end")), timeoutMs);
    manager.once("ended", (session) => {
      clearTimeout(timer);
      manager.end(session, "test").then(() => resolve(session), reject);
    });
  });
}

test("start creates a session waiting for audio with fresh credentials", async () => {
  const { manager } = setup();
  const session = await manager.start("192.168.1.77");

  assert.equal(session.state, SessionState.AWAITING_AUDIO);
  assert.match(session.id, /^[a-f0-9]{24}$/);
  assert.match(session.token, /^[a-f0-9]{48}$/);
  assert.equal(session.mediaUrl, `http://192.168.1.20:8091/hls/${session.id}/live.m3u8`);
  assert.equal(manager.active, session);
  assert.ok(!("token" in viewSession(session)), "the public view never includes the token");
  await manager.shutdown();
});

test("start fails cleanly without ffmpeg or a route to the receiver", async () => {
  const noFfmpeg = setup({ config: { ffmpegPath: null } });
  await assert.rejects(noFfmpeg.manager.start("192.168.1.77"), (error) => {
    assert.ok(error instanceof SessionError);
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, "ffmpeg_missing");
    return true;
  });

  const noRoute = setup({ selectMediaHostError: new Error("no local network interface shares a subnet") });
  await assert.rejects(noRoute.manager.start("172.16.0.9"), { statusCode: 409, code: "no_route_to_receiver" });
  assert.equal(noRoute.manager.active, null);
});

test("authenticate requires the exact session id and token", async () => {
  const { manager } = setup();
  const session = await manager.start("192.168.1.77");
  assert.equal(manager.authenticate(session.id, session.token), session);
  assert.equal(manager.authenticate(session.id, "0".repeat(48)), null);
  assert.equal(manager.authenticate("0".repeat(24), session.token), null);
  await manager.shutdown();
  assert.equal(manager.authenticate(session.id, session.token), null);
});

test("a session accepts exactly one audio stream", async () => {
  const { manager } = setup();
  const session = await manager.start("192.168.1.77");
  assert.equal(manager.attachStream(session), true);
  assert.equal(manager.attachStream(session), false);
  await manager.shutdown();
});

test("first audio triggers buffering, then playback on the receiver", async () => {
  const { manager, calls } = setup();
  const session = await manager.start("192.168.1.77");
  const playing = waitForState(manager, SessionState.PLAYING);
  const seen = [];
  manager.on("state", (changed) => seen.push(changed.state));

  assert.equal(manager.ingest(session, Buffer.from([1, 2, 3])), true);
  await playing;

  assert.deepEqual(seen.slice(0, 3), [SessionState.BUFFERING, SessionState.STARTING_PLAYBACK, SessionState.PLAYING]);
  assert.deepEqual(calls.play, [session.mediaUrl]);
  assert.equal(session.receiver.model, "AppleTV3,2");
  assert.equal(session.bytesReceived, 3);
  assert.equal(calls.frames.length, 1);

  // Receiver polling updates playback details.
  await waitForState(manager, SessionState.PLAYING);
  assert.equal(session.receiver.rate, 1);
  assert.equal(session.receiver.readyToPlay, true);
  await manager.shutdown();
});

test("stopping releases the receiver, media plane, ffmpeg and files exactly once", async () => {
  const { manager, calls } = setup();
  const session = await manager.start("192.168.1.77");
  const playing = waitForState(manager, SessionState.PLAYING);
  manager.ingest(session, Buffer.from([1]));
  await playing;

  await Promise.all([manager.end(session, "client-stop"), manager.end(session, "client-stop")]);
  await manager.end(session, "again");

  assert.equal(session.state, SessionState.ENDED);
  assert.equal(session.endReason, "client-stop");
  assert.equal(manager.active, null);
  assert.equal(manager.ingest(session, Buffer.from([1])), false);
  assert.deepEqual(
    [calls.receiverStops, calls.clientCloses, calls.mediaCloses, calls.transcoderStops, calls.dirRemovals],
    [1, 1, 1, 1, 1]
  );
});

test("a receiver refusing playback ends the session with the reason", async () => {
  const { manager, calls } = setup({
    playError: new AirPlayError("play refused: the receiver may require device verification", { status: 403 })
  });
  const session = await manager.start("192.168.1.77");
  const ended = endedWith(manager);
  manager.ingest(session, Buffer.from([1]));
  await ended;

  assert.equal(session.endReason, "playback-failed");
  assert.deepEqual(session.error, {
    code: "playback_failed",
    message: "play refused: the receiver may require device verification"
  });
  assert.equal(calls.receiverStops, 0, "no /stop is sent for playback that never started");
  assert.equal(calls.mediaCloses, 1);
  assert.equal(calls.transcoderStops, 1);
});

test("a playlist that never fills ends the session", async () => {
  const { manager } = setup({ playlistReady: false });
  const session = await manager.start("192.168.1.77");
  const ended = endedWith(manager);
  manager.ingest(session, Buffer.from([1]));
  await ended;
  assert.equal(session.endReason, "no-playable-audio");
});

test("a receiver that stops answering ends the session after repeated failures", async () => {
  const { manager } = setup({ playbackInfoError: new AirPlayError("cannot reach receiver") });
  const session = await manager.start("192.168.1.77");
  const ended = endedWith(manager);
  manager.ingest(session, Buffer.from([1]));
  await ended;
  assert.equal(session.endReason, "receiver-unreachable");
  assert.equal(session.error.code, "receiver_unreachable");
});

test("ffmpeg exiting on its own ends the session", async () => {
  const fakes = setup();
  const { manager } = fakes;
  const session = await manager.start("192.168.1.77");
  const ended = endedWith(manager);
  fakes.transcoder.crash(1);
  await ended;
  assert.equal(session.endReason, "transcoder-exited");
  assert.match(session.error.message, /code 1/);
});

test("starting a new session replaces the previous one", async () => {
  const { manager } = setup();
  const first = await manager.start("192.168.1.77");
  const second = await manager.start("192.168.1.78");
  assert.equal(first.endReason, "replaced-by-new-session");
  assert.equal(manager.active, second);
  await manager.shutdown();
});

test("concurrent starts are serialized and leave one active session", async () => {
  const { manager } = setup();
  const [a, b] = await Promise.all([manager.start("192.168.1.77"), manager.start("192.168.1.78")]);
  assert.equal(a.ended, true);
  assert.equal(manager.active, b);
  await manager.shutdown();
});

test("sessions end when the extension stops sending audio", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const { manager } = setup({ config: { sessionIdleTimeoutMs: 10_000 } });
  const session = await manager.start("192.168.1.77");

  t.mock.timers.tick(8_000);
  assert.equal(session.ended, false);
  t.mock.timers.tick(4_000);
  assert.equal(session.endReason, "idle-timeout");
});

test("sessions end at the configured maximum duration", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const { manager } = setup({ config: { sessionMaxDurationMs: 60_000, sessionIdleTimeoutMs: 600_000 } });
  const session = await manager.start("192.168.1.77");

  t.mock.timers.tick(59_000);
  assert.equal(session.ended, false);
  t.mock.timers.tick(1_000);
  assert.equal(session.endReason, "max-duration-reached");
});

/** A promise that the test settles by hand. */
function deferred() {
  let settle;
  const promise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { promise, ...settle };
}

test("a start that cannot reach its receiver leaves the current cast running", async () => {
  const { manager } = setup({
    overrideDeps: (deps) => ({
      selectMediaHost(receiverIp) {
        if (receiverIp === "172.16.0.9") {
          throw new Error("no local network interface shares a subnet");
        }
        return deps.selectMediaHost(receiverIp);
      }
    })
  });
  const current = await manager.start("192.168.1.77");
  await assert.rejects(manager.start("172.16.0.9"), { statusCode: 409, code: "no_route_to_receiver" });
  assert.equal(manager.active, current);
  assert.equal(current.ended, false);
  await manager.shutdown();
});

test("a start whose receiver does not answer leaves the current cast running", async () => {
  const { manager, calls } = setup({
    overrideDeps: (deps) => ({
      async checkReceiverReachable(options) {
        await deps.checkReceiverReachable(options);
        if (options.host === "192.168.1.99") {
          throw new AirPlayError("cannot reach receiver at 192.168.1.99:7000 (EHOSTUNREACH)");
        }
      }
    })
  });
  const current = await manager.start("192.168.1.77");
  await assert.rejects(manager.start("192.168.1.99"), (error) => {
    assert.equal(error.statusCode, 502);
    assert.equal(error.code, "receiver_unreachable");
    assert.match(error.message, /EHOSTUNREACH/);
    return true;
  });
  assert.equal(manager.active, current);
  assert.equal(current.ended, false);
  assert.equal(calls.mediaCloses, 0, "nothing was set up for the unreachable receiver");
  await manager.shutdown();
});

test("AirPlay traffic leaves from the address the media is served on", async () => {
  const { manager, calls } = setup();
  await manager.start("192.168.1.77");
  // The fake media host is 192.168.1.20, as selectMediaHost would pick on that subnet.
  assert.deepEqual(calls.receiverChecks.map(({ host, localAddress }) => ({ host, localAddress })), [
    { host: "192.168.1.77", localAddress: "192.168.1.20" }
  ]);
  assert.equal(calls.clients[0].localAddress, "192.168.1.20");
  await manager.shutdown();
});

test("a new session waits until the previous one has released the media port", async () => {
  const portReleased = deferred();
  let listening = 0;
  const { manager } = setup({
    overrideDeps: (deps) => ({
      async startMediaServer(options) {
        assert.equal(listening, 0, "the media port is still in use");
        listening += 1;
        const server = await deps.startMediaServer(options);
        return {
          ...server,
          async close() {
            await portReleased.promise;
            listening -= 1;
          }
        };
      }
    })
  });
  const first = await manager.start("192.168.1.77");
  const ending = manager.end(first, "client-stop");
  assert.equal(manager.active, null);

  const starting = manager.start("192.168.1.78");
  setTimeout(portReleased.resolve, 30);
  const second = await starting;
  assert.equal(manager.active, second);
  await ending;
  await manager.shutdown();
});

test("shutdown waits for a cleanup that is already running", async () => {
  const { manager, calls } = setup({
    overrideDeps: (deps) => ({
      async removeSessionDirectory(...args) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return deps.removeSessionDirectory(...args);
      }
    })
  });
  const session = await manager.start("192.168.1.77");
  void manager.end(session, "stream-closed");
  assert.equal(manager.active, null);
  await manager.shutdown();
  assert.equal(calls.dirRemovals, 1);
});

test("shutdown releases a session that was still being set up", async () => {
  const { manager, calls } = setup({
    overrideDeps: (deps) => ({
      async createSessionDirectory(...args) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return deps.createSessionDirectory(...args);
      }
    })
  });
  const starting = manager.start("192.168.1.77");
  await manager.shutdown();
  assert.equal((await starting).endReason, "server-shutdown");
  assert.equal(calls.dirRemovals, 1);
  assert.equal(manager.active, null);
});

test("the receiver is told to stop when a play request may have reached it", async () => {
  // Stopped while the receiver is still answering /play.
  const answer = deferred();
  const sent = deferred();
  const inFlight = setup({
    overrideDeps: (deps) => ({
      createAirPlayClient: () => ({
        ...deps.createAirPlayClient(),
        play() {
          sent.resolve();
          return answer.promise;
        }
      })
    })
  });
  const session = await inFlight.manager.start("192.168.1.77");
  inFlight.manager.ingest(session, Buffer.from([1]));
  await sent.promise;
  const ending = inFlight.manager.end(session, "client-stop");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(inFlight.calls.receiverStops, 0, "/stop waits for the answer to /play");
  answer.resolve();
  await ending;
  assert.equal(inFlight.calls.receiverStops, 1);

  // No answer at all: the request may still have taken effect.
  const timedOut = setup({ playError: new AirPlayError("receiver did not answer POST /play within 3000 ms") });
  const second = await timedOut.manager.start("192.168.1.77");
  const ended = endedWith(timedOut.manager);
  timedOut.manager.ingest(second, Buffer.from([1]));
  await ended;
  assert.equal(second.endReason, "playback-failed");
  assert.equal(timedOut.calls.receiverStops, 1);
});

test("ffmpeg failing to launch fails the start and releases everything", async () => {
  const { manager, calls } = setup({
    overrideDeps: () => ({
      async startTranscoder() {
        throw new Error("ffmpeg could not be started (EACCES)");
      }
    })
  });
  await assert.rejects(manager.start("192.168.1.77"), { statusCode: 503, code: "session_setup_failed", message: /EACCES/ });
  assert.equal(manager.active, null);
  assert.deepEqual([calls.mediaCloses, calls.dirRemovals], [1, 1]);
});
