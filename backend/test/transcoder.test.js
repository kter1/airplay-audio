import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { resolveFfmpegPath } from "../src/config.js";
import {
  buildFfmpegArgs,
  countPlaylistSegments,
  createSessionDirectory,
  ensurePathWithinRoot,
  removeSessionDirectory,
  startTranscoder,
  waitForPlaylist
} from "../src/transcoder.js";
import { makeTempDir, silentLogger } from "./helpers.js";

const ffmpegPath = resolveFfmpegPath(process.env.FFMPEG_PATH);

test("ensurePathWithinRoot blocks traversal out of the runtime root", () => {
  assert.equal(ensurePathWithinRoot("/tmp/root", "/tmp/root/a/b"), "/tmp/root/a/b");
  assert.equal(ensurePathWithinRoot("/tmp/root", "/tmp/root"), "/tmp/root");
  assert.throws(() => ensurePathWithinRoot("/tmp/root", "/tmp/root/../etc/passwd"), /escapes runtime root/);
  assert.throws(() => ensurePathWithinRoot("/tmp/root", "/tmp/rootsibling/file"), /escapes runtime root/);
});

test("session directories are private and removed completely", async () => {
  const root = await makeTempDir();
  const dir = await createSessionDirectory(root, "a".repeat(24));
  const stats = await fs.stat(dir);
  assert.equal(stats.mode & 0o777, 0o700);
  await fs.writeFile(path.join(dir, "segment_000.ts"), "x");

  await removeSessionDirectory(root, "a".repeat(24));
  await assert.rejects(fs.stat(dir), { code: "ENOENT" });
  await assert.rejects(createSessionDirectory(root, "../escape"), /escapes runtime root/);
  await fs.rm(root, { recursive: true, force: true });
});

test("ffmpeg arguments read stdin and write only inside the session directory", () => {
  const args = buildFfmpegArgs("/tmp/session");
  assert.equal(args[args.indexOf("-i") + 1], "pipe:0");
  assert.equal(args.at(-1), "/tmp/session/live.m3u8");
  assert.equal(args[args.indexOf("-hls_segment_filename") + 1], "/tmp/session/segment_%03d.ts");
});

test("countPlaylistSegments counts EXTINF entries", () => {
  const playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.0,\na.ts\n#EXTINF:2.0,\nb.ts\n";
  assert.equal(countPlaylistSegments(playlist), 2);
  assert.equal(countPlaylistSegments("#EXTM3U\n"), 0);
});

test("waitForPlaylist resolves once enough segments are listed", async () => {
  const dir = await makeTempDir();
  const playlistPath = path.join(dir, "live.m3u8");
  setTimeout(() => void fs.writeFile(playlistPath, "#EXTINF:2,\na.ts\n"), 30);
  setTimeout(() => void fs.writeFile(playlistPath, "#EXTINF:2,\na.ts\n#EXTINF:2,\nb.ts\n"), 80);

  assert.equal(await waitForPlaylist(playlistPath, { minSegments: 2, timeoutMs: 2_000, intervalMs: 10 }), true);
  await fs.rm(dir, { recursive: true, force: true });
});

test("waitForPlaylist gives up on timeout and on abort", async (t) => {
  const dir = await makeTempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const missing = path.join(dir, "live.m3u8");
  assert.equal(await waitForPlaylist(missing, { timeoutMs: 60, intervalMs: 10 }), false);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const started = Date.now();
  assert.equal(await waitForPlaylist(missing, { timeoutMs: 5_000, intervalMs: 10, signal: controller.signal }), false);
  assert.ok(Date.now() - started < 1_000, "abort should return promptly");
});

test("transcoder survives ffmpeg rejecting its input", { skip: !ffmpegPath && "ffmpeg not installed" }, async () => {
  const dir = await makeTempDir();
  const transcoder = await startTranscoder({ ffmpegPath, sessionDir: dir, logger: silentLogger });
  transcoder.write(Buffer.from("this is not webm"));
  transcoder.child.stdin.end();

  const { code } = await transcoder.exited;
  assert.notEqual(code, 0);
  // Writing after exit must not throw or crash the process (EPIPE is handled).
  assert.equal(transcoder.write(Buffer.from("late frame")), false);
  await transcoder.stop("test");
  await fs.rm(dir, { recursive: true, force: true });
});

test("transcoder stops a running ffmpeg promptly", { skip: !ffmpegPath && "ffmpeg not installed" }, async () => {
  const dir = await makeTempDir();
  const transcoder = await startTranscoder({ ffmpegPath, sessionDir: dir, logger: silentLogger });
  const started = Date.now();
  await transcoder.stop("test");
  assert.ok(Date.now() - started < 3_000);
  assert.notEqual(transcoder.child.exitCode ?? transcoder.child.signalCode, null);
  await fs.rm(dir, { recursive: true, force: true });
});

test("starting reports an ffmpeg that cannot be launched", async () => {
  const dir = await makeTempDir();
  await assert.rejects(
    startTranscoder({ ffmpegPath: path.join(dir, "missing-ffmpeg"), sessionDir: dir, logger: silentLogger }),
    /ffmpeg could not be started \(ENOENT\)/
  );
  await fs.rm(dir, { recursive: true, force: true });
});
