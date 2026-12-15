import assert from "node:assert/strict";
import test from "node:test";

import { AirPlayError } from "../src/airplay-client.js";
import { SessionError, SessionManager, SessionState, viewSession } from "../src/session-manager.js";
import { createFakeDeps, silentLogger, testConfig, waitForState } from "./helpers.js";

function setup({ config = {}, ...fakeOptions } = {}) {
  const fakes = createFakeDeps(fakeOptions);
  fakes.manager = new SessionManager({ config: testConfig(config), logger: silentLogger, deps: fakes.deps });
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
