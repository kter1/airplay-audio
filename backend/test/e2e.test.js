/**
 * End to end, with nothing faked: WebM/Opus audio over the authenticated WebSocket,
 * real ffmpeg transcoding to HLS, the media plane serving it, and the receiver
 * simulator driven over the AirPlay HTTP API pulling the segments like an Apple TV.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createApp } from "../src/app.js";
import { resolveFfmpegPath } from "../src/config.js";
import { SessionState } from "../src/session-manager.js";
import { SIMULATOR_MODEL, createReceiverSimulator } from "../tools/receiver-simulator.js";
import { makeTempDir, testConfig, waitFor } from "./helpers.js";

const ffmpegPath = resolveFfmpegPath(process.env.FFMPEG_PATH);

async function makeTestAudio(dir, seconds) {
  const file = path.join(dir, "tone.webm");
  const result = spawnSync(
    ffmpegPath,
    ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`, "-c:a", "libopus", "-f", "webm", file],
    { encoding: "utf8" }
  );
  assert.equal(result.status, 0, result.stderr);
  return fs.readFile(file);
}

test("tab audio reaches the receiver as HLS and every resource is released on stop", {
  skip: !ffmpegPath && "ffmpeg not installed",
  timeout: 30_000
}, async (t) => {
  const workDir = await makeTempDir();
  const runtimeRoot = path.join(workDir, "runtime");
  t.after(() => fs.rm(workDir, { recursive: true, force: true }));

  const receiver = await createReceiverSimulator({ port: 0, fetchIntervalMs: 200 }).listen();
  t.after(() => receiver.close());

  const app = await createApp({
    logger: false,
    config: testConfig({
      ffmpegPath,
      runtimeRoot,
      allowLoopbackReceiver: true,
      airplayPort: receiver.port,
      mediaPort: 0,
      receiverPollIntervalMs: 200,
      playlistReadyTimeoutMs: 15_000
    })
  });
  t.after(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  const backend = `127.0.0.1:${app.server.address().port}`;

  // 1. The extension asks the control plane for a session.
  const startResponse = await fetch(`http://${backend}/session/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ receiverIp: "127.0.0.1" })
  });
  assert.equal(startResponse.status, 201);
  const { sessionId, sessionToken, session } = await startResponse.json();

  // 2. It streams MediaRecorder-style WebM chunks over the authenticated socket.
  const ws = new WebSocket(`ws://${backend}/stream/audio?sessionId=${sessionId}`, [
    "airplay-audio.v1",
    `token.${sessionToken}`
  ]);
  const states = [];
  ws.addEventListener("message", (event) => states.push(JSON.parse(event.data).session));
  await once(ws, "open");

  const audio = await makeTestAudio(workDir, 10);
  for (let offset = 0; offset < audio.length; offset += 8 * 1024) {
    ws.send(audio.subarray(offset, offset + 8 * 1024));
  }

  // 3. Once segments exist, the backend tells the receiver to play, and it pulls them.
  await waitFor(() => receiver.state.segmentsFetched >= 3, { timeoutMs: 20_000, message: "receiver to fetch segments" });
  await waitFor(() => states.some((s) => s.state === SessionState.PLAYING && s.receiver.readyToPlay), {
    timeoutMs: 5_000,
    message: "playback confirmation from the receiver"
  });

  assert.equal(receiver.state.contentUrl, session.mediaUrl);
  assert.equal(receiver.state.lastError, null);
  assert.ok(receiver.state.bytesFetched > 10_000, "segments carry real audio");
  const playing = states.findLast((s) => s.state === SessionState.PLAYING);
  assert.equal(playing.receiver.model, SIMULATOR_MODEL);
  assert.ok(playing.receiver.position > 0);

  const order = [...new Set(states.map((s) => s.state))];
  assert.deepEqual(order, [
    SessionState.AWAITING_AUDIO,
    SessionState.BUFFERING,
    SessionState.STARTING_PLAYBACK,
    SessionState.PLAYING
  ]);

  // What the receiver gets is the tone, not silence: decode a live segment and measure it.
  const playlist = await (await fetch(session.mediaUrl)).text();
  const segmentName = playlist.split("\n").find((line) => line.endsWith(".ts"));
  const segmentPath = path.join(workDir, "received.ts");
  await fs.writeFile(segmentPath, Buffer.from(await (await fetch(new URL(segmentName, session.mediaUrl))).arrayBuffer()));
  const levels = spawnSync(ffmpegPath, ["-hide_banner", "-i", segmentPath, "-af", "volumedetect", "-f", "null", "-"], {
    encoding: "utf8"
  });
  const maxVolume = Number(/max_volume: (-?[\d.]+) dB/.exec(levels.stderr)?.[1]);
  assert.ok(maxVolume > -20, `expected an audible tone in the received segment, got ${maxVolume} dB`);

  // The AirPlay requests look like a real sender's.
  const airplayRequests = receiver.state.requests;
  assert.ok(airplayRequests.every((request) => request.userAgent === "MediaControl/1.0"));
  assert.equal(new Set(airplayRequests.map((request) => request.sessionId)).size, 1);

  // 4. Stopping releases everything: receiver, socket, media plane, files.
  const mediaUrl = new URL(session.mediaUrl);
  const closed = once(ws, "close");
  const stopResponse = await fetch(`http://${backend}/session/stop`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId, sessionToken })
  });
  assert.equal(stopResponse.status, 200);
  const [closeEvent] = await closed;
  assert.equal(closeEvent.code, 4000);
  assert.equal(closeEvent.reason, "client-stop");

  assert.equal(receiver.state.playing, false, "the receiver was told to stop");
  assert.ok(airplayRequests.some((request) => request.url === "/stop"));
  await assert.rejects(fetch(mediaUrl), "the media plane is closed");
  await assert.rejects(fs.stat(path.join(runtimeRoot, sessionId)), { code: "ENOENT" });
});
