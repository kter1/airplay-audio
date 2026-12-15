// Runs for the lifetime of a cast, independent of the popup: captures the tab's audio,
// encodes it with MediaRecorder (WebM/Opus), and streams it to the backend over an
// authenticated WebSocket. Offscreen documents can only use chrome.runtime, so all
// progress goes to the service worker as "cast-update" messages.

import { Phase, describeEndReason } from "./lib/cast-state.js";
import { BACKEND_URL, WS_PROTOCOL } from "./lib/config.js";

const MIME_TYPE = "audio/webm;codecs=opus";
const CHUNK_INTERVAL_MS = 500;
const PROGRESS_INTERVAL_MS = 1_000;

let current = null;

function report(update) {
  chrome.runtime.sendMessage({ target: "service-worker", type: "cast-update", update }).catch(() => {
    // The worker restarts on demand; a dropped progress update is harmless.
  });
}

async function callBackend(path, body) {
  let response;
  try {
    response = await fetch(`${BACKEND_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch {
    throw new Error(`The backend is not running at ${BACKEND_URL}. Start it with npm run backend:start.`);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.message ?? `The backend answered HTTP ${response.status}.`);
  }
  return payload;
}

function captureTab(streamId) {
  return navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } },
    video: false
  });
}

function openSocket({ sessionId, sessionToken }) {
  const url = new URL("/stream/audio", BACKEND_URL);
  url.protocol = "ws:";
  url.searchParams.set("sessionId", sessionId);
  // The token rides in the subprotocol list, not the URL, so it never reaches logs.
  const socket = new WebSocket(url, [WS_PROTOCOL, `token.${sessionToken}`]);
  return new Promise((resolve, reject) => {
    const onClose = (event) => reject(new Error(event.reason || "Could not open the audio stream."));
    socket.addEventListener("close", onClose, { once: true });
    socket.addEventListener(
      "open",
      () => {
        socket.removeEventListener("close", onClose);
        resolve(socket);
      },
      { once: true }
    );
  });
}

/** Releases whatever the cast holds right now. Safe to call again if it acquires more. */
async function release(cast) {
  clearInterval(cast.progressTimer);
  if (cast.recorder && cast.recorder.state !== "inactive") {
    cast.recorder.stop();
  }
  for (const track of cast.stream?.getTracks() ?? []) {
    track.stop();
  }
  // Stop through the API first so the backend records a clean "client-stop". If the
  // socket already closed, the backend has ended the session on its own.
  const { credentials } = cast;
  cast.credentials = null;
  if (credentials && !cast.socketClosed) {
    await callBackend("/session/stop", credentials).catch(() => {});
  }
  if (cast.socket && cast.socket.readyState <= WebSocket.OPEN) {
    cast.socket.close(1000, "client-stop");
  }
}

async function finish(cast, finalUpdate) {
  if (cast.ended) {
    return;
  }
  cast.ended = true;
  if (current === cast) {
    current = null;
  }
  await release(cast);
  if (finalUpdate) {
    report(finalUpdate);
  }
}

function watchSocket(cast) {
  cast.socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "state") {
      cast.lastSession = message.session;
      report({ session: message.session, bytesSent: cast.bytesSent });
    }
  });
  cast.socket.addEventListener("close", (event) => {
    cast.socketClosed = true;
    const failed = event.code === 4001 || Boolean(cast.lastSession?.error);
    void finish(cast, {
      phase: failed ? Phase.ERROR : Phase.IDLE,
      message: cast.lastSession ? describeEndReason(cast.lastSession) : event.reason || "The audio stream closed."
    });
  });
}

function startRecorder(cast) {
  if (!MediaRecorder.isTypeSupported(MIME_TYPE)) {
    throw new Error("This browser cannot record WebM/Opus audio.");
  }
  const recorder = new MediaRecorder(cast.stream, { mimeType: MIME_TYPE, audioBitsPerSecond: 128_000 });
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size > 0 && cast.socket.readyState === WebSocket.OPEN) {
      // Sending the Blob directly preserves chunk order without extra copies.
      cast.socket.send(event.data);
      cast.bytesSent += event.data.size;
    }
  });
  recorder.addEventListener("error", () => {
    void finish(cast, { phase: Phase.ERROR, message: "The audio recorder failed." });
  });
  recorder.start(CHUNK_INTERVAL_MS);
  return recorder;
}

async function start({ streamId, receiverIp }) {
  if (current) {
    throw new Error("Already casting.");
  }
  const cast = {
    ended: false,
    socketClosed: false,
    bytesSent: 0,
    credentials: null,
    lastSession: null,
    stream: null,
    socket: null,
    recorder: null,
    starting: null
  };
  current = cast;
  cast.starting = begin(cast, { streamId, receiverIp });
  await cast.starting;
}

function checkNotCancelled(cast) {
  if (cast.ended) {
    throw new Error("Casting was cancelled.");
  }
}

async function begin(cast, { streamId, receiverIp }) {
  try {
    report({ phase: Phase.STARTING, message: "Starting a backend session" });
    const { sessionId, sessionToken, session } = await callBackend("/session/start", { receiverIp });
    cast.credentials = { sessionId, sessionToken };
    cast.lastSession = session;
    checkNotCancelled(cast);

    report({ message: "Capturing tab audio" });
    cast.stream = await captureTab(streamId);
    checkNotCancelled(cast);
    cast.stream.getAudioTracks()[0]?.addEventListener("ended", () => {
      void finish(cast, { phase: Phase.IDLE, message: "The tab stopped sharing audio." });
    });

    cast.socket = await openSocket(cast.credentials);
    checkNotCancelled(cast);
    watchSocket(cast);
    cast.recorder = startRecorder(cast);
    cast.progressTimer = setInterval(() => report({ bytesSent: cast.bytesSent }), PROGRESS_INTERVAL_MS);

    report({ phase: Phase.CASTING, session, message: null });
  } catch (error) {
    await finish(cast, null);
    // If the cast was cancelled while waiting, finish() ran before the last step completed.
    await release(cast);
    throw error;
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen") {
    return false;
  }
  if (message.type === "start") {
    start(message).then(
      () => sendResponse({ ok: true }),
      (error) => sendResponse({ ok: false, error: error.message })
    );
    return true;
  }
  if (message.type === "stop") {
    const cast = current;
    const stop = async () => {
      if (cast) {
        // The worker marks the cast idle itself once this page has released everything,
        // including whatever a start that was still in progress acquires late.
        await finish(cast, null);
        await cast.starting.catch(() => {});
      }
    };
    stop().then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
