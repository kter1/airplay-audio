import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { loadConfig, resolveFfmpegPath } from "../src/config.js";
import { makeTempDir } from "./helpers.js";

test("loadConfig applies safe defaults", () => {
  const config = loadConfig({});
  assert.equal(config.backendHost, "127.0.0.1");
  assert.equal(config.backendPort, 8090);
  assert.equal(config.mediaPort, 8091);
  assert.equal(config.mediaHost, null);
  assert.equal(config.airplayPort, 7000);
  assert.equal(config.allowLoopbackReceiver, false);
  assert.ok(Object.isFrozen(config));
});

test("loadConfig refuses to expose the control plane beyond loopback", () => {
  assert.throws(() => loadConfig({ BACKEND_HOST: "192.168.1.5" }), /BACKEND_HOST must remain 127\.0\.0\.1/);
  assert.throws(() => loadConfig({ BACKEND_HOST: "localhost" }), /BACKEND_HOST/);
});

test("loadConfig rejects out-of-range and non-integer numbers", () => {
  assert.throws(() => loadConfig({ BACKEND_PORT: "0" }), /BACKEND_PORT/);
  assert.throws(() => loadConfig({ BACKEND_PORT: "70000" }), /BACKEND_PORT/);
  assert.throws(() => loadConfig({ BACKEND_PORT: "80.5" }), /BACKEND_PORT/);
  assert.throws(() => loadConfig({ BACKEND_PORT: "abc" }), /BACKEND_PORT/);
  assert.throws(() => loadConfig({ SESSION_IDLE_TIMEOUT_MS: "100" }), /SESSION_IDLE_TIMEOUT_MS/);
  assert.throws(() => loadConfig({ MAX_WS_MESSAGE_BYTES: String(10 * 1024 * 1024) }), /MAX_WS_MESSAGE_BYTES/);
});

test("loadConfig keeps the media and control planes on different ports", () => {
  assert.throws(() => loadConfig({ MEDIA_PORT: "8090" }), /MEDIA_PORT must differ/);
  assert.equal(loadConfig({ MEDIA_PORT: "9000" }).mediaPort, 9000);
});

test("loadConfig only accepts a private MEDIA_HOST", () => {
  assert.equal(loadConfig({ MEDIA_HOST: "192.168.1.20" }).mediaHost, "192.168.1.20");
  assert.throws(() => loadConfig({ MEDIA_HOST: "8.8.8.8" }), /MEDIA_HOST/);
  assert.throws(() => loadConfig({ MEDIA_HOST: "not-an-ip" }), /MEDIA_HOST/);
});

test("loadConfig parses boolean flags strictly", () => {
  assert.equal(loadConfig({ ALLOW_LOOPBACK_RECEIVER: "1" }).allowLoopbackReceiver, true);
  assert.equal(loadConfig({ ALLOW_LOOPBACK_RECEIVER: "true" }).allowLoopbackReceiver, true);
  assert.equal(loadConfig({ ALLOW_LOOPBACK_RECEIVER: "0" }).allowLoopbackReceiver, false);
  assert.throws(() => loadConfig({ ALLOW_LOOPBACK_RECEIVER: "yes" }), /ALLOW_LOOPBACK_RECEIVER/);
});

test("resolveFfmpegPath only runs executables at absolute paths", async () => {
  const dir = await makeTempDir();
  const executable = path.join(dir, "ffmpeg");
  const notExecutable = path.join(dir, "not-ffmpeg");
  await fs.writeFile(executable, "#!/bin/sh\n", { mode: 0o755 });
  await fs.writeFile(notExecutable, "", { mode: 0o644 });

  assert.equal(resolveFfmpegPath(executable, []), executable);
  assert.equal(resolveFfmpegPath(notExecutable, []), null);
  assert.equal(resolveFfmpegPath("ffmpeg", []), null, "relative paths are never resolved via PATH");
  assert.equal(resolveFfmpegPath(undefined, [path.join(dir, "missing"), executable]), executable);

  await fs.rm(dir, { recursive: true, force: true });
});
