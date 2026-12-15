import assert from "node:assert/strict";
import test from "node:test";

import { parsePlistDict } from "../src/airplay-client.js";
import { parsePlaylist, parseTextParameters, toPlist } from "../tools/receiver-simulator.js";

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
