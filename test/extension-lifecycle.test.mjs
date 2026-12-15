/**
 * Runs the real service worker and capture page against a small fake of the Chrome APIs,
 * to check timings a browser test cannot reproduce reliably: cancelling at each step of a
 * start, and two starts at once.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { Phase } from "../extension/lib/cast-state.js";

const RECEIVER = "192.168.1.77";

function deferred() {
  let settle;
  const promise = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { promise, ...settle };
}

async function waitFor(predicate, message) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${message}`);
}

/** Replaces globals for one test. */
function setGlobals(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => (original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]));
  }
}

let moduleCopies = 0;
/** Loads a fresh copy of an extension script and returns a function that messages it. */
async function load(script, setListener) {
  let listener;
  setListener((fn) => {
    listener = fn;
  });
  moduleCopies += 1;
  await import(`../extension/${script}?copy=${moduleCopies}`);
  return (message) => new Promise((resolve) => listener(message, {}, resolve));
}

async function loadServiceWorker(t) {
  const world = {
    stored: {},
    documentOpen: false,
    closes: 0,
    offscreenMessages: [],
    getStreamId: async () => "stream-id",
    startCapture: async () => ({ ok: true })
  };
  let addListener;
  setGlobals(t, {
    chrome: {
      storage: {
        session: {
          get: async (key) => structuredClone({ [key]: world.stored[key] }),
          set: async (values) => void Object.assign(world.stored, structuredClone(values))
        }
      },
      tabCapture: { getMediaStreamId: () => world.getStreamId() },
      offscreen: {
        createDocument: async () => {
          world.documentOpen = true;
        },
        closeDocument: async () => {
          assert.ok(world.documentOpen, "closed a page that was not open");
          world.documentOpen = false;
          world.closes += 1;
        }
      },
      runtime: {
        getURL: (path) => path,
        getContexts: async () => (world.documentOpen ? [{}] : []),
        sendMessage: async (message) => {
          world.offscreenMessages.push(message.type);
          return message.type === "start" ? world.startCapture() : { ok: true };
        },
        onMessage: { addListener: (fn) => addListener(fn) }
      }
    }
  });
  const send = await load("service-worker.js", (register) => {
    addListener = register;
  });
  return {
    world,
    phase: () => world.stored.cast?.phase,
    start: (tabId = 1) => send({ target: "service-worker", type: "start-cast", tabId, receiverIp: RECEIVER }),
    stop: () => send({ target: "service-worker", type: "stop-cast" })
  };
}

test("cancelling while Chrome prepares the capture really cancels the cast", async (t) => {
  const { world, phase, start, stop } = await loadServiceWorker(t);
  const streamId = deferred();
  world.getStreamId = () => streamId.promise;

  const starting = start();
  await waitFor(() => phase() === Phase.STARTING, "the cast to start");
  assert.deepEqual(await stop(), { ok: true });
  assert.equal(phase(), Phase.IDLE);

  streamId.resolve("stream-id");
  const reply = await starting;
  assert.equal(reply.cancelled, true);
  assert.equal(phase(), Phase.IDLE, "cancelling is not reported as an error");
  assert.deepEqual(world.offscreenMessages, [], "nothing was captured");
  assert.equal(world.documentOpen, false);
});

test("two starts at once produce one cast, and the second leaves it alone", async (t) => {
  const { world, phase, start } = await loadServiceWorker(t);
  const [first, second] = await Promise.all([start(1), start(2)]);
  assert.deepEqual(first, { ok: true });
  assert.match(second.error, /Already casting/);
  assert.deepEqual(world.offscreenMessages, ["start"]);
  assert.equal(world.stored.cast.tabId, 1);
  assert.equal(phase(), Phase.STARTING);
  assert.equal(world.documentOpen, true);
  assert.equal(world.closes, 0);
});

test("a cancelled start does not disturb the cast that follows it", async (t) => {
  const { world, start, stop } = await loadServiceWorker(t);
  const slow = deferred();
  world.getStreamId = () => slow.promise;
  const cancelled = start(1);
  await waitFor(() => world.stored.cast?.phase === Phase.STARTING, "the first cast to start");
  await stop();

  world.getStreamId = async () => "stream-id";
  assert.deepEqual(await start(2), { ok: true });
  slow.reject(new Error("tab closed"));
  assert.equal((await cancelled).cancelled, true);
  assert.equal(world.stored.cast.tabId, 2);
  assert.equal(world.stored.cast.phase, Phase.STARTING);
  assert.equal(world.documentOpen, true, "the second cast keeps its capture page");
});

test("a capture failure is reported and frees the capture page", async (t) => {
  const { world, phase, start } = await loadServiceWorker(t);
  world.startCapture = async () => ({ ok: false, error: "The backend is not running." });
  const reply = await start();
  assert.deepEqual(reply, { ok: false, cancelled: false, error: "The backend is not running." });
  assert.equal(phase(), Phase.ERROR);
  assert.equal(world.documentOpen, false);
});

test("stopping mid-start releases the backend session and the tab's audio", async (t) => {
  for (const step of ["backend", "capture"]) {
    await t.test(`while waiting for the ${step}`, async (t) => {
      const backend = deferred();
      const capture = deferred();
      const requests = [];
      const reportedPhases = [];
      let trackStopped = false;
      let sockets = 0;
      let addListener;
      setGlobals(t, {
        chrome: { runtime: { sendMessage: async ({ update }) => void reportedPhases.push(update.phase), onMessage: { addListener: (fn) => addListener(fn) } } },
        fetch: async (url) => {
          const { pathname } = new URL(url);
          requests.push(pathname);
          if (pathname === "/session/start") {
            await backend.promise;
          }
          return Response.json({ sessionId: "id", sessionToken: "token", session: {} });
        },
        navigator: { mediaDevices: { getUserMedia: () => capture.promise } },
        WebSocket: class {
          constructor() {
            sockets += 1;
          }
        }
      });
      const send = await load("offscreen.js", (register) => {
        addListener = register;
      });

      const track = { stop: () => (trackStopped = true), addEventListener() {} };
      const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
      const starting = send({ target: "offscreen", type: "start", streamId: "s", receiverIp: RECEIVER });
      if (step === "capture") {
        backend.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const stopping = send({ target: "offscreen", type: "stop" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      backend.resolve();
      capture.resolve(stream);

      assert.deepEqual(await stopping, { ok: true });
      assert.equal((await starting).ok, false);
      assert.deepEqual(requests, ["/session/start", "/session/stop"]);
      assert.equal(sockets, 0, "no audio stream was opened");
      assert.ok(!reportedPhases.includes(Phase.IDLE), "the worker is not told it is idle before cleanup is done");
      assert.equal(trackStopped, step === "capture", "any captured track is stopped");
    });
  }
});
