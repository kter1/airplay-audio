// Orchestrates casting. The popup closes as soon as the user clicks elsewhere, and this
// service worker is suspended when idle, so neither can own a long-lived media stream.
// Capture therefore runs in an offscreen document (offscreen.js); this worker starts
// and stops it and keeps the cast state in chrome.storage.session for the popup.
//
// Messages (all carry a `target` so each context ignores the others' traffic):
//   popup     -> worker     { type: "start-cast", tabId, receiverIp } | { type: "stop-cast" } | { type: "sync" }
//   worker    -> offscreen  { type: "start", streamId, receiverIp } | { type: "stop" }
//   offscreen -> worker     { type: "cast-update", update }

import { IDLE_STATE, Phase, isActivePhase } from "./lib/cast-state.js";
import { validateReceiverAddress } from "./lib/receiver-ip.js";

const OFFSCREEN_PATH = "offscreen.html";
const STATE_KEY = "cast";

async function readState() {
  const { [STATE_KEY]: state } = await chrome.storage.session.get(STATE_KEY);
  return state ?? IDLE_STATE;
}

// State updates arrive from several contexts at once; apply them one at a time so a
// read-modify-write never loses another update.
let stateQueue = Promise.resolve();
function updateState(change) {
  const run = stateQueue.then(async () => {
    const next = { ...change(await readState()), updatedAt: Date.now() };
    await chrome.storage.session.set({ [STATE_KEY]: next });
    return next;
  });
  stateQueue = run.catch((error) => console.error("cast state update failed", error));
  return run;
}

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)]
  });
  return contexts.length > 0;
}

let creatingOffscreen = null;
async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    return;
  }
  creatingOffscreen ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ["USER_MEDIA"],
      justification: "Capture the tab's audio and stream it to the local AirPlay backend."
    })
    .finally(() => {
      creatingOffscreen = null;
    });
  await creatingOffscreen;
}

async function closeOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    await chrome.offscreen.closeDocument().catch(async (error) => {
      // Fine if another caller closed it first.
      if (await hasOffscreenDocument()) {
        throw error;
      }
    });
  }
}

async function startCast({ tabId, receiverIp }) {
  const validation = validateReceiverAddress(receiverIp);
  if (!validation.valid) {
    return { ok: false, error: validation.message };
  }
  if (!Number.isInteger(tabId)) {
    return { ok: false, error: "No tab to cast." };
  }

  // Check and reserve in one queued step, so two starts can never both see an idle state.
  const startId = crypto.randomUUID();
  const reserved = await updateState((state) =>
    isActivePhase(state.phase)
      ? state
      : {
          ...IDLE_STATE,
          phase: Phase.STARTING,
          startId,
          receiverIp: validation.normalized,
          tabId,
          startedAt: Date.now()
        }
  );
  if (reserved.startId !== startId) {
    return { ok: false, error: "Already casting. Stop the current cast first." };
  }

  // False once the user cancels, or if a later cast has taken over.
  const isCurrent = (state) => state.startId === startId && state.phase === Phase.STARTING;
  const checkNotCancelled = async () => {
    if (!isCurrent(await readState())) {
      throw new Error("Casting was cancelled.");
    }
  };

  try {
    // Valid because opening the popup on this tab invoked the extension for it.
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    await checkNotCancelled();
    await ensureOffscreenDocument();
    await checkNotCancelled();
    const reply = await chrome.runtime.sendMessage({
      target: "offscreen",
      type: "start",
      streamId,
      receiverIp: validation.normalized
    });
    if (!reply?.ok) {
      throw new Error(reply?.error ?? "The capture page did not respond.");
    }
    return { ok: true };
  } catch (error) {
    let cancelled = false;
    const next = await updateState((state) => {
      cancelled = !isCurrent(state);
      return cancelled ? state : { ...state, phase: Phase.ERROR, message: error.message };
    });
    // Leave the capture page alone if another cast is using it.
    if (!isActivePhase(next.phase)) {
      await closeOffscreenDocument();
    }
    return { ok: false, cancelled, error: error.message };
  }
}

async function stopCast() {
  const state = await readState();
  if (isActivePhase(state.phase)) {
    await updateState((current) => ({ ...current, phase: Phase.STOPPING }));
    if (await hasOffscreenDocument()) {
      await chrome.runtime.sendMessage({ target: "offscreen", type: "stop" }).catch(() => {});
    }
  }
  await closeOffscreenDocument();
  await updateState(() => ({ ...IDLE_STATE }));
  return { ok: true };
}

async function applyUpdate(update) {
  const next = await updateState((state) => ({ ...state, ...update }));
  if (next.phase === Phase.IDLE || next.phase === Phase.ERROR) {
    // The cast is over; free the capture page (and the tab's capture indicator).
    await closeOffscreenDocument();
  }
  return { ok: true };
}

/** Repairs state left behind if the capture page disappeared without reporting. */
async function sync() {
  const state = await readState();
  if ((state.phase === Phase.CASTING || state.phase === Phase.STOPPING) && !(await hasOffscreenDocument())) {
    return updateState(() => ({ ...IDLE_STATE, message: "The previous cast ended." }));
  }
  return state;
}

const handlers = {
  "start-cast": startCast,
  "stop-cast": stopCast,
  "cast-update": (message) => applyUpdate(message.update),
  sync
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handler = message?.target === "service-worker" ? handlers[message.type] : undefined;
  if (!handler) {
    return false;
  }
  handler(message).then(sendResponse, (error) => sendResponse({ ok: false, error: error.message }));
  return true; // Respond asynchronously.
});
