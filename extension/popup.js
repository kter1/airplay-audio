// The popup is a stateless view: it renders the cast state the service worker keeps in
// chrome.storage.session and sends start/stop requests. Closing it never affects a cast.

import { IDLE_STATE, Phase, describeCast, formatBytes, formatElapsed, isActivePhase, receiverLabel } from "./lib/cast-state.js";
import { BACKEND_URL } from "./lib/config.js";
import { validateReceiverAddress } from "./lib/receiver-ip.js";

const HEALTH_TIMEOUT_MS = 1_500;

const elements = {
  status: document.getElementById("status"),
  statusLabel: document.getElementById("status-label"),
  statusDetail: document.getElementById("status-detail"),
  form: document.getElementById("cast-form"),
  input: document.getElementById("receiver-ip"),
  hint: document.getElementById("field-hint"),
  primary: document.getElementById("primary"),
  details: document.getElementById("details"),
  receiver: document.getElementById("detail-receiver"),
  stream: document.getElementById("detail-stream"),
  sent: document.getElementById("detail-sent"),
  elapsed: document.getElementById("detail-elapsed"),
  backend: document.getElementById("backend"),
  backendText: document.getElementById("backend-text")
};

const DEFAULT_HINT = elements.hint.textContent;
let state = IDLE_STATE;

function sendToWorker(message) {
  return chrome.runtime.sendMessage({ target: "service-worker", ...message });
}

function showFieldError(message) {
  elements.hint.textContent = message ?? DEFAULT_HINT;
  elements.hint.dataset.error = String(Boolean(message));
  elements.input.setAttribute("aria-invalid", String(Boolean(message)));
}

const BUTTON = {
  [Phase.IDLE]: { text: "Cast this tab", variant: "start", disabled: false },
  [Phase.STARTING]: { text: "Cancel", variant: "neutral", disabled: false },
  [Phase.CASTING]: { text: "Stop casting", variant: "stop", disabled: false },
  [Phase.STOPPING]: { text: "Stopping…", variant: "neutral", disabled: true },
  [Phase.ERROR]: { text: "Dismiss", variant: "neutral", disabled: false }
};

function render() {
  const view = describeCast(state);
  elements.status.dataset.tone = view.tone;
  elements.statusLabel.textContent = view.label;
  elements.statusDetail.textContent = view.detail ?? "";

  const button = BUTTON[state.phase] ?? BUTTON[Phase.IDLE];
  elements.primary.textContent = button.text;
  elements.primary.dataset.variant = button.variant;
  elements.primary.disabled = button.disabled;
  elements.input.disabled = state.phase !== Phase.IDLE;

  const showDetails = state.phase === Phase.CASTING;
  elements.details.hidden = !showDetails;
  if (showDetails) {
    const receiver = state.session?.receiver;
    elements.receiver.textContent = receiver?.name ? `${receiver.name} (${state.receiverIp})` : receiverLabel(state);
    elements.stream.textContent = state.session?.state === "playing" ? "AAC · HLS" : (state.session?.state ?? "starting");
    elements.sent.textContent = formatBytes(state.bytesSent);
    elements.elapsed.textContent = formatElapsed(Date.now() - (state.startedAt ?? Date.now()));
  }
}

async function checkBackend() {
  try {
    const response = await fetch(`${BACKEND_URL}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    const health = await response.json();
    if (!health.ffmpegAvailable) {
      elements.backend.dataset.health = "warn";
      elements.backendText.textContent = "Backend online · ffmpeg not found";
      return;
    }
    elements.backend.dataset.health = "ok";
    elements.backendText.textContent = health.loopbackReceiverAllowed
      ? "Backend online · simulator mode"
      : "Backend online";
  } catch {
    elements.backend.dataset.health = "down";
    elements.backendText.textContent = "Backend offline · run npm run backend:start";
  }
}

async function onSubmit(event) {
  event.preventDefault();

  if (state.phase !== Phase.IDLE) {
    await sendToWorker({ type: "stop-cast" });
    return;
  }

  const validation = validateReceiverAddress(elements.input.value);
  if (!validation.valid) {
    showFieldError(validation.message);
    elements.input.focus();
    return;
  }
  showFieldError(null);
  elements.input.value = validation.normalized;
  await chrome.storage.local.set({ receiverIp: validation.normalized });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const reply = await sendToWorker({ type: "start-cast", tabId: tab?.id, receiverIp: validation.normalized });
  if (!reply?.ok && !reply?.cancelled && !isActivePhase(state.phase) && state.phase !== Phase.ERROR) {
    showFieldError(reply?.error ?? "Could not start casting.");
  }
}

async function init() {
  const { receiverIp } = await chrome.storage.local.get("receiverIp");
  if (receiverIp) {
    elements.input.value = receiverIp;
  }

  let updatedSinceOpen = false;
  chrome.storage.session.onChanged.addListener((changes) => {
    if (changes.cast) {
      updatedSinceOpen = true;
      state = changes.cast.newValue ?? IDLE_STATE;
      render();
    }
  });
  const synced = await sendToWorker({ type: "sync" });
  if (!updatedSinceOpen) {
    // Otherwise the listener already has something newer than this reply.
    state = synced ?? IDLE_STATE;
  }
  render();

  elements.form.addEventListener("submit", (event) => void onSubmit(event));
  elements.input.addEventListener("input", () => showFieldError(null));
  setInterval(() => state.phase === Phase.CASTING && render(), 1_000);
  void checkBackend();
}

void init();
