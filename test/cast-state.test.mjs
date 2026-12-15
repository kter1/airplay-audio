import assert from "node:assert/strict";
import test from "node:test";

import {
  IDLE_STATE,
  Phase,
  describeCast,
  describeEndReason,
  formatBytes,
  formatElapsed,
  isActivePhase,
  receiverLabel
} from "../extension/lib/cast-state.js";

const playing = {
  ...IDLE_STATE,
  phase: Phase.CASTING,
  receiverIp: "192.168.1.40",
  session: { state: "playing", receiver: { name: "Living Room", model: "AppleTV3,2", readyToPlay: true } }
};

test("active phases are the ones with a cast in flight", () => {
  assert.deepEqual(
    Object.values(Phase).filter(isActivePhase),
    [Phase.STARTING, Phase.CASTING, Phase.STOPPING]
  );
});

test("the status line follows the backend's session state", () => {
  assert.deepEqual(describeCast(IDLE_STATE), { tone: "idle", label: "Ready", detail: null });
  assert.deepEqual(describeCast(playing), { tone: "live", label: "Playing", detail: "on Living Room" });

  const buffering = { ...playing, session: { ...playing.session, state: "buffering" } };
  assert.equal(describeCast(buffering).label, "Buffering");

  const receiverBuffering = {
    ...playing,
    session: { ...playing.session, receiver: { ...playing.session.receiver, readyToPlay: false } }
  };
  assert.equal(describeCast(receiverBuffering).tone, "busy");

  assert.deepEqual(describeCast({ ...IDLE_STATE, phase: Phase.ERROR, message: "play refused" }), {
    tone: "error",
    label: "Couldn't cast",
    detail: "play refused"
  });
});

test("receivers are labelled by name, then model, then address", () => {
  assert.equal(receiverLabel(playing), "Living Room");
  assert.equal(receiverLabel({ ...playing, session: { receiver: { model: "AppleTV3,2" } } }), "AppleTV3,2");
  assert.equal(receiverLabel({ ...playing, session: null }), "192.168.1.40");
});

test("end reasons become readable messages", () => {
  assert.equal(describeEndReason({ endReason: "idle-timeout" }), "Stopped: no audio reached the backend.");
  assert.equal(
    describeEndReason({ endReason: "playback-failed", error: { message: "play refused: password protected" } }),
    "play refused: password protected"
  );
  assert.equal(describeEndReason({ endReason: "something-new" }), "Casting ended.");
});

test("sizes and durations are formatted for humans", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
  assert.equal(formatElapsed(65_000), "1:05");
  assert.equal(formatElapsed(3_725_000), "1:02:05");
  assert.equal(formatElapsed(-5), "0:00");
});
