// The cast state the service worker keeps in chrome.storage.session and the popup
// renders. Pure functions only, so they run (and are tested) outside the browser.

export const Phase = Object.freeze({
  IDLE: "idle",
  STARTING: "starting",
  CASTING: "casting",
  STOPPING: "stopping",
  ERROR: "error"
});

export const IDLE_STATE = Object.freeze({
  phase: Phase.IDLE,
  startId: null,
  receiverIp: null,
  tabId: null,
  startedAt: null,
  session: null,
  bytesSent: 0,
  message: null
});

export function isActivePhase(phase) {
  return phase === Phase.STARTING || phase === Phase.CASTING || phase === Phase.STOPPING;
}

const END_REASONS = {
  "client-stop": "Casting stopped.",
  "idle-timeout": "Stopped: no audio reached the backend.",
  "max-duration-reached": "Stopped: the maximum session length was reached.",
  "receiver-unreachable": "The receiver stopped responding.",
  "transcoder-exited": "The audio transcoder stopped unexpectedly.",
  "no-playable-audio": "No playable audio was produced in time.",
  "replaced-by-new-session": "Another cast replaced this one.",
  "server-shutdown": "The backend shut down.",
  "stream-closed": "The audio stream closed."
};

/** Explains why the backend ended a session, preferring its specific error message. */
export function describeEndReason(session) {
  if (session?.error?.message) {
    return session.error.message;
  }
  return END_REASONS[session?.endReason] ?? "Casting ended.";
}

const BACKEND_STATES = {
  "awaiting-audio": { label: "Connecting", detail: "Waiting for tab audio" },
  buffering: { label: "Buffering", detail: "Preparing the stream" },
  "starting-playback": { label: "Starting", detail: "Asking the receiver to play" },
  playing: { label: "Playing", detail: null },
  ended: { label: "Ending", detail: null }
};

export function receiverLabel(state) {
  const receiver = state.session?.receiver;
  return receiver?.name || receiver?.model || state.receiverIp || "receiver";
}

/** Maps the cast state to what the popup's status line shows. */
export function describeCast(state) {
  switch (state.phase) {
    case Phase.STARTING:
      return { tone: "busy", label: "Connecting", detail: state.message ?? "Starting a session" };
    case Phase.CASTING: {
      const backend = BACKEND_STATES[state.session?.state] ?? BACKEND_STATES["awaiting-audio"];
      if (state.session?.state === "playing") {
        const buffering = state.session.receiver?.readyToPlay === false;
        return {
          tone: buffering ? "busy" : "live",
          label: buffering ? "Buffering" : "Playing",
          detail: `on ${receiverLabel(state)}`
        };
      }
      return { tone: "busy", label: backend.label, detail: backend.detail };
    }
    case Phase.STOPPING:
      return { tone: "busy", label: "Stopping", detail: null };
    case Phase.ERROR:
      return { tone: "error", label: "Couldn't cast", detail: state.message ?? "Something went wrong" };
    default:
      return { tone: "idle", label: "Ready", detail: state.message };
  }
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, Math.round(bytes || 0))} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatElapsed(milliseconds) {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}
