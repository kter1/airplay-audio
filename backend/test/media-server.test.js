import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";

import { startMediaServer } from "../src/media-server.js";
import { makeTempDir, silentLogger, waitFor } from "./helpers.js";

const SESSION_ID = "0123456789abcdef01234567";

function request(port, { method = "GET", pathname, host = `127.0.0.1:${port}` }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers: { host } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

async function setup(t, { allowedClientIp = "127.0.0.1" } = {}) {
  const sessionDir = await makeTempDir();
  await fs.writeFile(path.join(sessionDir, "live.m3u8"), "#EXTM3U\n#EXTINF:2,\nsegment_000.ts\n");
  await fs.writeFile(path.join(sessionDir, "segment_000.ts"), Buffer.alloc(188, 0x47));
  await fs.writeFile(path.join(sessionDir, "secret.txt"), "not media");
  const server = await startMediaServer({
    host: "127.0.0.1",
    port: 0,
    sessionId: SESSION_ID,
    sessionDir,
    allowedClientIp,
    logger: silentLogger
  });
  t.after(async () => {
    await server.close();
    await fs.rm(sessionDir, { recursive: true, force: true });
  });
  return server;
}

test("serves the session's playlist and segments with HLS content types", async (t) => {
  const server = await setup(t);
  assert.equal(server.urlFor("live.m3u8"), `http://127.0.0.1:${server.port}/hls/${SESSION_ID}/live.m3u8`);

  const playlist = await request(server.port, { pathname: `/hls/${SESSION_ID}/live.m3u8` });
  assert.equal(playlist.status, 200);
  assert.equal(playlist.headers["content-type"], "application/vnd.apple.mpegurl");
  assert.equal(playlist.headers["cache-control"], "no-store");
  assert.match(playlist.body, /segment_000\.ts/);

  const segment = await request(server.port, { pathname: `/hls/${SESSION_ID}/segment_000.ts` });
  assert.equal(segment.status, 200);
  assert.equal(segment.headers["content-type"], "video/mp2t");
  assert.equal(segment.body.length, 188);

  const head = await request(server.port, { method: "HEAD", pathname: `/hls/${SESSION_ID}/live.m3u8` });
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
});

test("serves nothing outside the session's HLS files", async (t) => {
  const server = await setup(t);
  const notFound = [
    `/hls/${"f".repeat(24)}/live.m3u8`, // another session id
    `/hls/${SESSION_ID}/secret.txt`, // not an HLS file
    `/hls/${SESSION_ID}/missing.ts`,
    `/hls/${SESSION_ID}/..%2f..%2fetc%2fpasswd`,
    `/hls/${SESSION_ID}/../live.m3u8`,
    "/health",
    "/"
  ];
  for (const pathname of notFound) {
    assert.equal((await request(server.port, { pathname })).status, 404, pathname);
  }
  assert.equal((await request(server.port, { method: "POST", pathname: `/hls/${SESSION_ID}/live.m3u8` })).status, 405);
  assert.equal((await request(server.port, { method: "DELETE", pathname: `/hls/${SESSION_ID}/live.m3u8` })).status, 405);
});

test("answers only the receiver, and only under its bound address", async (t) => {
  const forOtherClient = await setup(t, { allowedClientIp: "192.168.1.77" });
  const refused = await request(forOtherClient.port, { pathname: `/hls/${SESSION_ID}/live.m3u8` });
  assert.equal(refused.status, 403);

  const server = await setup(t);
  const rebound = await request(server.port, {
    pathname: `/hls/${SESSION_ID}/live.m3u8`,
    host: `attacker.example:${server.port}`
  });
  assert.equal(rebound.status, 403);
});

test("stops listening when closed", async (t) => {
  const server = await setup(t);
  const { port } = server;
  await server.close();
  await assert.rejects(request(port, { pathname: `/hls/${SESSION_ID}/live.m3u8` }), { code: "ECONNREFUSED" });
});

test("reports a clear error when the media port is taken", async (t) => {
  const first = await setup(t);
  await assert.rejects(
    startMediaServer({
      host: "127.0.0.1",
      port: first.port,
      sessionId: SESSION_ID,
      sessionDir: "/tmp",
      allowedClientIp: "127.0.0.1",
      logger: silentLogger
    }),
    /media plane cannot listen on 127\.0\.0\.1:\d+ \(EADDRINUSE\)/
  );
});

/** Wraps fs.open so a test can act between opening a file and reading it, and see which files stay open. */
function trackOpenFiles(t, { onOpen = async () => {} } = {}) {
  const tracker = { opened: 0, stillOpen: new Set() };
  const realOpen = fs.open;
  t.mock.method(fs, "open", async (...args) => {
    const file = await realOpen.apply(fs, args);
    tracker.opened += 1;
    tracker.stillOpen.add(file);
    const realClose = file.close.bind(file);
    file.close = async () => {
      await realClose();
      tracker.stillOpen.delete(file);
    };
    await onOpen(...args);
    return file;
  });
  return tracker;
}

test("a playlist replaced mid-request is still sent whole, with the right length", async (t) => {
  const server = await setup(t);
  const before = "#EXTM3U\n#EXTINF:2,\nsegment_000.ts\n";
  // ffmpeg updates the playlist by renaming a new file over it.
  trackOpenFiles(t, {
    onOpen: async (filePath) => {
      await fs.writeFile(`${filePath}.tmp`, `${before}#EXTINF:2,\nsegment_001.ts\n`);
      await fs.rename(`${filePath}.tmp`, filePath);
    }
  });

  const playlist = await request(server.port, { pathname: `/hls/${SESSION_ID}/live.m3u8` });
  assert.equal(playlist.body, before);
  assert.equal(Number(playlist.headers["content-length"]), before.length);
});

test("files are closed when the receiver drops its downloads", async (t) => {
  const sessionDir = await makeTempDir();
  await fs.writeFile(path.join(sessionDir, "segment_000.ts"), Buffer.alloc(20_000_000));
  const server = await startMediaServer({
    host: "127.0.0.1",
    port: 0,
    sessionId: SESSION_ID,
    sessionDir,
    allowedClientIp: "127.0.0.1",
    logger: silentLogger
  });
  t.after(async () => {
    await server.close();
    await fs.rm(sessionDir, { recursive: true, force: true });
  });
  const files = trackOpenFiles(t);

  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => {
      const req = http.get(server.urlFor("segment_000.ts"), { agent: false }, (res) => {
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", () => {});
    });
  }
  await waitFor(() => files.stillOpen.size === 0, { timeoutMs: 2_000, message: "every file to be closed" });
  assert.equal(files.opened, 5);
});
