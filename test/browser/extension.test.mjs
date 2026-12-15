/**
 * Loads the real extension into Chromium and casts a tab end to end: tab capture in
 * the offscreen document, MediaRecorder over the authenticated WebSocket, the real
 * backend and ffmpeg, and the receiver simulator pulling HLS segments.
 *
 * tabCapture normally requires the user to click the toolbar button; Chromium's
 * --allowlisted-extension-id test switch stands in for that click.
 *
 * Containers without an audio device capture silence, so this test checks the
 * extension's plumbing and lifecycle; backend/test/e2e.test.js checks that real audio
 * survives the pipeline. Set CAPTURE_SCREENSHOTS=<dir> to save popup screenshots.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { chromium } from "playwright";

import { createApp } from "../../backend/src/app.js";
import { loadConfig } from "../../backend/src/config.js";
import { createReceiverSimulator } from "../../backend/tools/receiver-simulator.js";

const EXTENSION_DIR = fileURLToPath(new URL("../../extension", import.meta.url));
const SCREENSHOT_DIR = process.env.CAPTURE_SCREENSHOTS;

/** Chromium derives an unpacked extension's id from its absolute path. */
function extensionIdFor(directory) {
  const hash = crypto.createHash("sha256").update(directory).digest("hex").slice(0, 32);
  return [...hash].map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16))).join("");
}

async function waitFor(predicate, message, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`timed out waiting for ${message}`);
}

async function screenshot(page, name, colorScheme = "light") {
  if (!SCREENSHOT_DIR) {
    return;
  }
  await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true });
  await page.locator("body").screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`) });
  await page.emulateMedia({ colorScheme: "light" });
}

test("casts a tab through the real extension, and keeps casting after the popup closes", { timeout: 90_000 }, async (t) => {
  const receiver = await createReceiverSimulator({ port: 0, fetchIntervalMs: 300 }).listen();
  t.after(() => receiver.close());

  // The extension is pinned to the control plane at 127.0.0.1:8090.
  const app = await createApp({
    logger: false,
    config: loadConfig({ ALLOW_LOOPBACK_RECEIVER: "1", AIRPLAY_PORT: String(receiver.port) })
  });
  t.after(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 8090 });

  const tonePage = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>Tone</title><script>
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      oscillator.connect(context.destination);
      oscillator.start();
    </script>`);
  });
  await new Promise((resolve) => tonePage.listen(0, "127.0.0.1", resolve));
  t.after(() => tonePage.close());

  const extensionId = extensionIdFor(EXTENSION_DIR);
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "airplay-audio-chromium-"));
  t.after(() => fs.rm(userDataDir, { recursive: true, force: true }));
  const browser = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    headless: true,
    viewport: { width: 340, height: 600 },
    deviceScaleFactor: 2,
    ignoreDefaultArgs: ["--mute-audio"],
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      `--allowlisted-extension-id=${extensionId}`,
      "--autoplay-policy=no-user-gesture-required"
    ]
  });
  t.after(() => browser.close());

  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"));
  assert.equal(new URL(worker.url()).host, extensionId);

  const audioTab = await browser.newPage();
  await audioTab.goto(`http://127.0.0.1:${tonePage.address().port}/`);
  for (const page of browser.pages()) {
    if (page !== audioTab) {
      await page.close();
    }
  }

  const popupUrl = `chrome-extension://${extensionId}/popup.html`;
  let popup = await browser.newPage();
  const pageErrors = [];
  popup.on("pageerror", (error) => pageErrors.push(error.message));
  await popup.goto(popupUrl);
  await waitFor(async () => (await popup.locator("#backend-text").textContent()).includes("simulator mode"), "backend health");
  await popup.locator("#receiver-ip").fill("127.0.0.1");
  await screenshot(popup, "popup-idle");

  // Start exactly as the popup does, but targeting the audio tab rather than itself.
  const reply = await popup.evaluate(async () => {
    const self = await chrome.tabs.getCurrent();
    const audio = (await chrome.tabs.query({})).find((tab) => tab.id !== self.id);
    return chrome.runtime.sendMessage({
      target: "service-worker",
      type: "start-cast",
      tabId: audio.id,
      receiverIp: "127.0.0.1"
    });
  });
  assert.deepEqual(reply, { ok: true });

  await waitFor(() => receiver.state.segmentsFetched >= 3, "the receiver to fetch segments");
  assert.equal(receiver.state.contentUrl, app.sessions.active.mediaUrl);
  await waitFor(async () => (await popup.locator("#status-label").textContent()) === "Playing", "the popup to show Playing");
  assert.equal(await popup.locator("#status-detail").textContent(), "on AirPlay Simulator");
  assert.equal(await popup.locator("#primary").textContent(), "Stop casting");
  await screenshot(popup, "popup-playing");
  await screenshot(popup, "popup-playing-dark", "dark");

  // The point of the offscreen document: closing the popup does not stop the cast.
  await popup.close();
  const fetchedWithPopupOpen = receiver.state.segmentsFetched;
  await waitFor(() => receiver.state.segmentsFetched >= fetchedWithPopupOpen + 2, "more segments with the popup closed");
  assert.notEqual(app.sessions.active, null);

  popup = await browser.newPage();
  popup.on("pageerror", (error) => pageErrors.push(error.message));
  await popup.goto(popupUrl);
  await waitFor(async () => (await popup.locator("#status-label").textContent()) === "Playing", "a reopened popup to show Playing");

  await popup.locator("#primary").click();
  await waitFor(async () => (await popup.locator("#status-label").textContent()) === "Ready", "the popup to return to Ready");
  await waitFor(() => app.sessions.active === null, "the backend session to end");
  assert.equal(receiver.state.playing, false, "the receiver was told to stop");
  const offscreenDocuments = await worker.evaluate(
    async () => (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length
  );
  assert.equal(offscreenDocuments, 0, "the capture page is closed after the cast");
  assert.deepEqual(pageErrors, []);
});
