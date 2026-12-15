import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { AirPlayError, buildPlayBody, createAirPlayClient, parsePlistDict } from "../src/airplay-client.js";
import { SIMULATOR_MODEL, createReceiverSimulator } from "../tools/receiver-simulator.js";

test("buildPlayBody produces an AirPlay text/parameters body", () => {
  assert.equal(
    buildPlayBody("http://192.168.1.20:8091/hls/abc/live.m3u8"),
    "Content-Location: http://192.168.1.20:8091/hls/abc/live.m3u8\nStart-Position: 0.000000\n"
  );
});

test("parsePlistDict reads top-level scalars and ignores nested arrays", () => {
  const xml = `<?xml version="1.0"?><plist version="1.0"><dict>
    <key>duration</key><real>1801</real>
    <key>loadedTimeRanges</key><array><dict><key>duration</key><real>51.5</real><key>start</key><real>18.1</real></dict></array>
    <key>position</key><real>18.04</real>
    <key>rate</key><integer>1</integer>
    <key>readyToPlay</key><true/>
    <key>playbackBufferEmpty</key><false/>
    <key>name</key><string>Living &amp; Dining</string>
  </dict></plist>`;
  assert.deepEqual(parsePlistDict(xml), {
    duration: 1801,
    position: 18.04,
    rate: 1,
    readyToPlay: true,
    playbackBufferEmpty: false,
    name: "Living & Dining"
  });
  assert.deepEqual(parsePlistDict(undefined), {});
});

test("client speaks the AirPlay 1 media API to a receiver", async (t) => {
  const receiver = await createReceiverSimulator({ port: 0, fetchIntervalMs: 60_000 }).listen();
  t.after(() => receiver.close());
  const client = createAirPlayClient({ host: "127.0.0.1", port: receiver.port });
  t.after(() => client.close());

  const info = await client.serverInfo();
  assert.equal(info.model, SIMULATOR_MODEL);
  assert.equal(info.name, "AirPlay Simulator");

  // The simulator will fail to fetch this URL; the request itself is what is under test.
  await client.play("http://127.0.0.1:9/hls/abc/live.m3u8");
  assert.equal(receiver.state.contentUrl, "http://127.0.0.1:9/hls/abc/live.m3u8");

  const playback = await client.playbackInfo();
  assert.equal(typeof playback.rate, "number");
  assert.equal(typeof playback.readyToPlay, "boolean");

  await client.stop();
  assert.equal(receiver.state.playing, false);

  const play = receiver.state.requests.find((request) => request.url === "/play");
  assert.equal(play.userAgent, "MediaControl/1.0");
  assert.equal(play.contentType, "text/parameters");
  const sessionIds = new Set(receiver.state.requests.map((request) => request.sessionId));
  assert.deepEqual([...sessionIds], [client.sessionId], "every request carries the same X-Apple-Session-ID");
});

test("client reuses one connection for the whole session", async (t) => {
  let connections = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.end());
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  const client = createAirPlayClient({ host: "127.0.0.1", port: server.address().port });
  t.after(() => client.close());
  await client.play("http://127.0.0.1/live.m3u8");
  await client.playbackInfo();
  await client.playbackInfo();
  await client.stop();
  assert.equal(connections, 1);
});

test("client explains why a receiver refused playback", async (t) => {
  for (const [status, pattern] of [
    [401, /password protected/],
    [403, /device verification/],
    [500, /HTTP 500/]
  ]) {
    const receiver = await createReceiverSimulator({ port: 0, playStatus: status }).listen();
    const client = createAirPlayClient({ host: "127.0.0.1", port: receiver.port });
    await assert.rejects(client.play("http://127.0.0.1/live.m3u8"), (error) => {
      assert.ok(error instanceof AirPlayError);
      assert.equal(error.status, status);
      assert.match(error.message, pattern);
      return true;
    });
    client.close();
    await receiver.close();
  }
  t.diagnostic("401, 403 and 5xx each map to an actionable message");
});

test("client reports unreachable and unresponsive receivers", async (t) => {
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const unusedPort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));

  const unreachable = createAirPlayClient({ host: "127.0.0.1", port: unusedPort });
  await assert.rejects(unreachable.serverInfo(), /cannot reach receiver .*ECONNREFUSED/);
  unreachable.close();

  const silent = http.createServer(() => {
    // Never answers.
  });
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    silent.closeAllConnections();
    silent.close();
  });
  const slow = createAirPlayClient({ host: "127.0.0.1", port: silent.address().port, timeoutMs: 100 });
  await assert.rejects(slow.playbackInfo(), /did not answer GET \/playback-info within 100 ms/);
  slow.close();
});
