import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

import { WS_CLOSE_SESSION_ENDED, WS_CLOSE_SESSION_FAILED, createApp } from "../src/app.js";
import { SessionState } from "../src/session-manager.js";
import { createFakeDeps, testConfig, waitFor, waitForState } from "./helpers.js";

const HOST = "127.0.0.1:8090";
const EXTENSION_ORIGIN = `chrome-extension://${"a".repeat(32)}`;

async function buildApp(t, { config = {}, ...fakeOptions } = {}) {
  const fakes = createFakeDeps(fakeOptions);
  const app = await createApp({ config: testConfig(config), logger: false, sessionDeps: fakes.deps });
  t.after(() => app.close());
  return { app, fakes };
}

function post(app, url, body, headers = {}) {
  return app.inject({
    method: "POST",
    url,
    headers: { host: HOST, "content-type": "application/json", ...headers },
    payload: JSON.stringify(body)
  });
}

async function startSession(app, receiverIp = "192.168.1.77") {
  const response = await post(app, "/session/start", { receiverIp });
  assert.equal(response.statusCode, 201, response.body);
  return response.json();
}

function connect(app, { sessionId, token, protocols, headers = {}, onMessage } = {}) {
  const query = sessionId ? `?sessionId=${sessionId}` : "";
  return app.injectWS(
    `/stream/audio${query}`,
    {
      socket: { remoteAddress: "127.0.0.1" },
      headers: {
        host: HOST,
        "sec-websocket-protocol": protocols ?? `airplay-audio.v1, token.${token}`,
        ...headers
      }
    },
    // Attach the listener before the handshake so the first state frame is not missed.
    { onInit: (ws) => onMessage && ws.on("message", (data) => onMessage(JSON.parse(data.toString()))) }
  );
}

async function nextClose(ws) {
  const [code, reason] = await once(ws, "close");
  return { code, reason: reason.toString() };
}

test("GET /health reports readiness without secrets", async (t) => {
  const { app } = await buildApp(t);
  const idle = await app.inject({ method: "GET", url: "/health", headers: { host: HOST } });
  assert.equal(idle.statusCode, 200);
  assert.deepEqual(idle.json(), {
    status: "ok",
    localOnly: true,
    ffmpegAvailable: true,
    loopbackReceiverAllowed: false,
    activeSession: null
  });

  const { sessionToken } = await startSession(app);
  const active = await app.inject({ method: "GET", url: "/health", headers: { host: HOST } });
  assert.equal(active.json().activeSession.state, SessionState.AWAITING_AUDIO);
  assert.ok(!active.body.includes(sessionToken), "health must never expose the session token");
});

test("every route rejects non-loopback peers, foreign Host headers and web origins", async (t) => {
  const { app } = await buildApp(t);

  const remote = await app.inject({ method: "GET", url: "/health", headers: { host: HOST }, remoteAddress: "192.168.1.50" });
  assert.equal(remote.statusCode, 403);

  // DNS rebinding: attacker.example resolves to 127.0.0.1 but keeps its own Host header.
  const rebound = await app.inject({ method: "GET", url: "/health", headers: { host: "attacker.example:8090" } });
  assert.equal(rebound.statusCode, 403);

  const crossSite = await post(app, "/session/start", { receiverIp: "192.168.1.77" }, { origin: "https://attacker.example" });
  assert.equal(crossSite.statusCode, 403);
  assert.equal(app.sessions.active, null);

  const fromExtension = await app.inject({
    method: "GET",
    url: "/health",
    headers: { host: HOST, origin: EXTENSION_ORIGIN }
  });
  assert.equal(fromExtension.statusCode, 200);
});

test("POST /session/start validates its input", async (t) => {
  const { app } = await buildApp(t);

  const plain = await app.inject({
    method: "POST",
    url: "/session/start",
    headers: { host: HOST, "content-type": "text/plain" },
    payload: "receiverIp=192.168.1.77"
  });
  assert.equal(plain.statusCode, 415);

  for (const receiverIp of ["8.8.8.8", "127.0.0.1", "192.168.1", "", undefined]) {
    const response = await post(app, "/session/start", { receiverIp });
    assert.equal(response.statusCode, 400, String(receiverIp));
    assert.equal(response.json().error, "invalid_receiver_ip");
  }
});

test("POST /session/start returns credentials and the session view", async (t) => {
  const { app } = await buildApp(t);
  const body = await startSession(app);
  assert.match(body.sessionId, /^[a-f0-9]{24}$/);
  assert.match(body.sessionToken, /^[a-f0-9]{48}$/);
  assert.equal(body.session.receiverIp, "192.168.1.77");
  assert.equal(body.session.mediaUrl, `http://192.168.1.20:8091/hls/${body.sessionId}/live.m3u8`);
});

test("POST /session/start maps setup failures to HTTP errors", async (t) => {
  const { app: noFfmpeg } = await buildApp(t, { config: { ffmpegPath: null } });
  const missing = await post(noFfmpeg, "/session/start", { receiverIp: "192.168.1.77" });
  assert.equal(missing.statusCode, 503);
  assert.equal(missing.json().error, "ffmpeg_missing");

  const { app: noRoute } = await buildApp(t, { selectMediaHostError: new Error("no local network interface") });
  const unreachable = await post(noRoute, "/session/start", { receiverIp: "172.16.0.9" });
  assert.equal(unreachable.statusCode, 409);
  assert.equal(unreachable.json().error, "no_route_to_receiver");
});

test("loopback receivers are accepted only in simulator mode", async (t) => {
  const { app } = await buildApp(t, { config: { allowLoopbackReceiver: true } });
  const body = await startSession(app, "127.0.0.1");
  assert.equal(body.session.receiverIp, "127.0.0.1");
});

test("POST /session/stop requires the session's credentials", async (t) => {
  const { app } = await buildApp(t);

  const malformed = await post(app, "/session/stop", { sessionId: "x", sessionToken: "y" });
  assert.equal(malformed.statusCode, 400);

  const none = await post(app, "/session/stop", { sessionId: "a".repeat(24), sessionToken: "b".repeat(48) });
  assert.equal(none.statusCode, 404);

  const { sessionId, sessionToken } = await startSession(app);
  const wrongToken = await post(app, "/session/stop", { sessionId, sessionToken: "0".repeat(48) });
  assert.equal(wrongToken.statusCode, 403);
  assert.notEqual(app.sessions.active, null);

  const stopped = await post(app, "/session/stop", { sessionId, sessionToken });
  assert.equal(stopped.statusCode, 200);
  assert.equal(app.sessions.active, null);
});

test("the audio WebSocket authenticates with the token subprotocol", async (t) => {
  const { app } = await buildApp(t);
  const { sessionId, sessionToken } = await startSession(app);

  const noProtocol = await connect(app, { sessionId, protocols: `token.${sessionToken}` });
  assert.equal((await nextClose(noProtocol)).code, 1002);

  const badToken = await connect(app, { sessionId, token: "0".repeat(48) });
  assert.deepEqual(await nextClose(badToken), { code: 1008, reason: "Unauthorized session credentials" });

  const missingId = await connect(app, { token: sessionToken });
  assert.deepEqual(await nextClose(missingId), { code: 1008, reason: "Invalid session" });

  await assert.rejects(
    connect(app, { sessionId, token: sessionToken, headers: { origin: "https://attacker.example" } }),
    /403/,
    "cross-site WebSocket hijacking is refused at the handshake"
  );

  assert.notEqual(app.sessions.active, null, "failed attempts do not disturb the session");
});

test("streams audio, pushes state updates, and closes when the session ends", async (t) => {
  const { app, fakes } = await buildApp(t);
  const { sessionId, sessionToken } = await startSession(app);
  const states = [];
  const ws = await connect(app, {
    sessionId,
    token: sessionToken,
    onMessage: (message) => states.push(message.session.state)
  });

  const second = await connect(app, { sessionId, token: sessionToken });
  assert.deepEqual(await nextClose(second), { code: 1008, reason: "Session already has an audio stream" });

  const playing = waitForState(app.sessions, SessionState.PLAYING);
  ws.send(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  await playing;
  assert.equal(fakes.calls.frames.length, 1);

  const closed = nextClose(ws);
  const stop = await post(app, "/session/stop", { sessionId, sessionToken });
  assert.equal(stop.statusCode, 200);
  assert.deepEqual(await closed, { code: WS_CLOSE_SESSION_ENDED, reason: "client-stop" });

  for (const state of [SessionState.AWAITING_AUDIO, SessionState.BUFFERING, SessionState.PLAYING, SessionState.ENDED]) {
    assert.ok(states.includes(state), `client should have been told about ${state}`);
  }
});

test("a failed session closes the socket with the failure code", async (t) => {
  const { app } = await buildApp(t, { playError: new Error("play refused") });
  const { sessionId, sessionToken } = await startSession(app);
  const messages = [];
  const ws = await connect(app, { sessionId, token: sessionToken, onMessage: (message) => messages.push(message) });
  const closed = nextClose(ws);
  ws.send(Buffer.from([1]));

  assert.deepEqual(await closed, { code: WS_CLOSE_SESSION_FAILED, reason: "playback-failed" });
  assert.deepEqual(messages.at(-1).session.error, { code: "playback_failed", message: "play refused" });
});

test("over a real socket: text frames are refused and the session ends with its stream", async (t) => {
  const { app } = await buildApp(t);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${app.server.address().port}`;

  const startResponse = await fetch(`http://${base}/session/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ receiverIp: "192.168.1.77" })
  });
  const { sessionId, sessionToken } = await startResponse.json();

  const ws = new WebSocket(`ws://${base}/stream/audio?sessionId=${sessionId}`, [
    "airplay-audio.v1",
    `token.${sessionToken}`
  ]);
  await once(ws, "open");
  assert.equal(ws.protocol, "airplay-audio.v1", "the server selects the versioned subprotocol");

  const closed = once(ws, "close");
  ws.send("not audio");
  const [event] = await closed;
  assert.equal(event.code, 1003);

  await waitFor(() => app.sessions.active === null, { message: "the session to end with its stream" });
});
