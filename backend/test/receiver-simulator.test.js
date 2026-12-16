import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { createAirPlayClient, parsePlistDict } from "../src/airplay-client.js";
import {
  connectionHints,
  createPlayerFeed,
  createReceiverSimulator,
  isMediaFromSender,
  parsePlaylist,
  parseTextParameters,
  toPlist
} from "../tools/receiver-simulator.js";
import { waitFor } from "./helpers.js";

test("simulator parses text/parameters bodies with either line ending", () => {
  assert.deepEqual(parseTextParameters("Content-Location: http://h:1/a.m3u8\r\nStart-Position: 0.0\r\n"), {
    "Content-Location": "http://h:1/a.m3u8",
    "Start-Position": "0.0"
  });
});

test("simulator resolves playlist segments relative to the playlist URL", () => {
  const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.000000,\nsegment_004.ts\n#EXTINF:1.5,\nsegment_005.ts\n";
  assert.deepEqual(parsePlaylist(playlist, "http://10.0.0.2:8091/hls/abc/live.m3u8"), [
    { url: "http://10.0.0.2:8091/hls/abc/segment_004.ts", duration: 2 },
    { url: "http://10.0.0.2:8091/hls/abc/segment_005.ts", duration: 1.5 }
  ]);
});

test("simulator plists round-trip through the client's parser", () => {
  const dict = { model: "AirPlaySimulator1,1", rate: 1, position: 2.5, readyToPlay: true, name: "A & B" };
  assert.deepEqual(parsePlistDict(toPlist(dict)), dict);
});

async function listen(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function startSimulator(t, options = {}) {
  const simulator = await createReceiverSimulator({ port: 0, fetchIntervalMs: 20, ...options }).listen();
  const client = createAirPlayClient({ host: "127.0.0.1", port: simulator.port });
  t.after(async () => {
    client.close();
    await simulator.close();
  });
  return { simulator, client };
}

test("simulator only plays media served by the device that sent the request", async (t) => {
  assert.equal(isMediaFromSender("http://192.168.1.20:8091/hls/a/live.m3u8", "::ffff:192.168.1.20"), true);
  assert.equal(isMediaFromSender("http://192.168.1.1/admin", "192.168.1.20"), false);
  assert.equal(isMediaFromSender("file:///etc/passwd", "192.168.1.20"), false);
  assert.equal(isMediaFromSender(undefined, "192.168.1.20"), false);

  const { simulator, client } = await startSimulator(t);
  await assert.rejects(client.play("http://192.0.2.1/live.m3u8"), { status: 403 });
  assert.equal(simulator.state.playing, false);
});

test("simulator does not follow a playlist or redirect to another server", async (t) => {
  let otherRequests = 0;
  const other = await listen(t, (_req, res) => {
    otherRequests += 1;
    res.end("private");
  });
  const media = await listen(t, (req, res) => {
    if (req.url === "/redirect.m3u8") {
      res.writeHead(302, { location: `${other}/live.m3u8` }).end();
    } else {
      res.end(`#EXTM3U\n#EXTINF:2,\n${other}/segment_000.ts\n`);
    }
  });
  const { simulator, client } = await startSimulator(t);
  for (const playlist of ["/redirect.m3u8", "/live.m3u8"]) {
    await client.play(`${media}${playlist}`);
    await waitFor(() => simulator.state.lastError !== null, { message: "the fetch to be refused" });
  }
  assert.equal(otherRequests, 0);
});

test("simulator hands the player only segment bytes it fetched and checked", async (t) => {
  let otherRequests = 0;
  const other = await listen(t, (_req, res) => {
    otherRequests += 1;
    res.end("private");
  });
  const media = await listen(t, (req, res) => {
    if (req.url === "/live.m3u8") {
      res.end(`#EXTM3U\n#EXTINF:2,\none.ts\n#EXTINF:2,\ntwo.ts\n#EXTINF:2,\n${other}/three.ts\n`);
    } else {
      res.end(`audio ${req.url}`);
    }
  });
  const played = [];
  const { simulator, client } = await startSimulator(t, { onSegment: (bytes) => played.push(bytes.toString()) });
  await client.play(`${media}/live.m3u8`);
  await waitFor(() => simulator.state.lastError !== null, { message: "the foreign segment to be refused" });
  // Each segment is handed over once, in order, and nothing from another server is.
  assert.deepEqual(played, ["audio /one.ts", "audio /two.ts"]);
  assert.equal(otherRequests, 0);
});

test("a player that stops reading costs a bounded amount of memory", () => {
  // Stands in for ffplay's stdin: nothing is ever read until the test says so.
  const input = {
    writableLength: 0,
    written: [],
    write(bytes) {
      this.written.push(bytes.toString());
      this.writableLength += bytes.length;
    }
  };
  const logged = [];
  const feed = createPlayerFeed(input, { maxBacklogBytes: 10, log: (message) => logged.push(message) });

  assert.equal(feed(Buffer.from("seg-1")), true);
  assert.equal(feed(Buffer.from("seg-2")), true); // exactly 10 bytes unread: at the limit
  assert.equal(feed(Buffer.from("seg-3")), false);
  assert.equal(feed(Buffer.from("s")), false); // even one more byte would exceed it
  assert.equal(input.writableLength, 10, "the limit is never exceeded");
  assert.deepEqual(input.written, ["seg-1", "seg-2"]);
  assert.equal(logged.length, 1, "one message per stall, not one per skipped segment");

  assert.equal(feed(Buffer.alloc(11)), false, "a segment larger than the limit is never queued");
  input.writableLength = 0; // The player caught up.
  assert.equal(feed(Buffer.from("seg-6")), true);
  assert.deepEqual(input.written, ["seg-1", "seg-2", "seg-6"]);
});

test("simulator readiness belongs to the current playback", async (t) => {
  let releaseSlowSegment;
  const media = await listen(t, (req, res) => {
    if (req.url === "/broken.m3u8") {
      res.writeHead(404).end();
    } else if (req.url.endsWith(".m3u8")) {
      res.end("#EXTM3U\n#EXTINF:2,\nfast.ts\n#EXTINF:2,\nslow.ts\n");
    } else if (req.url === "/slow.ts") {
      releaseSlowSegment = () => res.end("late audio");
    } else {
      res.end("audio");
    }
  });
  const { simulator, client } = await startSimulator(t);
  await client.play(`${media}/live.m3u8`);
  await waitFor(() => releaseSlowSegment !== undefined, { message: "the slow segment request" });
  assert.equal((await client.playbackInfo()).readyToPlay, true);

  // The new playback never gets a segment, and the old one's late segment does not count.
  await client.play(`${media}/broken.m3u8`);
  releaseSlowSegment();
  await waitFor(() => simulator.state.lastError !== null, { message: "the new playlist to fail" });
  assert.deepEqual(await client.playbackInfo(), { rate: 0, position: 0, readyToPlay: false });
  assert.equal(simulator.state.segmentsFetched, 1);
});

test("simulator prints instructions that match where it listens", () => {
  assert.deepEqual(connectionHints("127.0.0.1", 7070), { backendCommand: "npm run backend:demo", receiver: "127.0.0.1" });
  assert.match(connectionHints("127.0.0.1", 7171).backendCommand, /ALLOW_LOOPBACK_RECEIVER=1 AIRPLAY_PORT=7171/);
  const lan = connectionHints("192.168.1.30", 7070);
  assert.deepEqual(lan, { backendCommand: "AIRPLAY_PORT=7070 npm run backend:start", receiver: "192.168.1.30" });
  assert.match(connectionHints("::", 7070).receiver, /LAN address/);
});
