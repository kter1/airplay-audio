<div align="center">

<img src="extension/icons/icon128.png" width="84" alt="">

# AirPlay Audio

**Cast a Chrome tab's sound to an AirPlay receiver, through a local backend built as if it has an attack surface (because it does).**

[![CI](https://github.com/kter1/airplay-audio/actions/workflows/ci.yml/badge.svg)](https://github.com/kter1/airplay-audio/actions/workflows/ci.yml)
![Node.js 22.13+](https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=nodedotjs&logoColor=white)
![Chrome MV3](https://img.shields.io/badge/chrome-manifest%20v3-4285F4?logo=googlechrome&logoColor=white)
![Coverage gate](https://img.shields.io/badge/coverage%20gate-85%25%20lines-2b9348)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

<img src="docs/images/popup-playing.png" width="290" alt="The extension popup casting a tab to a receiver">
&nbsp;&nbsp;
<img src="docs/images/popup-playing-dark.png" width="290" alt="The same popup in dark mode">

<sub>Real screenshots, captured by the browser test while it casts a tab to the bundled receiver simulator.</sub>

</div>

## What it does

A Chrome extension captures the audio of the current tab and streams it to a small Node.js service on your machine. The service transcodes it to HLS with ffmpeg and asks an AirPlay receiver on your network, such as an Apple TV, to play it.

```
Chrome tab ──tab capture──▶ extension ──WebSocket──▶ local backend ──ffmpeg──▶ HLS ◀──pulls── Apple TV
```

## Highlights

- **Casting survives the popup.** Chrome closes extension popups as soon as you click elsewhere, so capture runs in a Manifest V3 [offscreen document](https://developer.chrome.com/docs/extensions/reference/api/offscreen). The service worker orchestrates it and the popup is a stateless view. A browser test proves the cast keeps running with the popup closed.
- **Split control plane and media plane.** The API that starts and stops sessions listens on `127.0.0.1` only. The receiver still has to fetch the stream from the LAN, so each session opens a separate read-only HLS server. That server binds to the one interface on the receiver's subnet, answers only the receiver's IP, and serves only that session's unguessable URL. It shuts down when the session ends.
- **Defense in depth, each layer backed by a test:**
  - Host-header validation (blocks DNS rebinding).
  - Origin allowlisting (blocks cross-site WebSocket hijacking).
  - Session tokens carried in the WebSocket subprotocol, so they never land in URLs or logs, and compared in constant time.
  - Private-network-only receivers.
  - ffmpeg spawned without a shell.
  - A strict extension CSP.
  - CI policy checks that fail the build if any of these regress.
- **A real protocol client.** It speaks the AirPlay 1 HTTP media API: `POST /play` with a `text/parameters` body, `/playback-info` polling, and `/stop`. It uses one persistent connection, because receivers tie a playback session to the connection that started it. It waits for three HLS segments before asking the receiver to play, following [RFC 8216 §6.3.3](https://www.rfc-editor.org/rfc/rfc8216#section-6.3.3).
- **Tested end to end, for real:**
  - 113 tests across unit, integration (`fastify.inject`), and end-to-end levels.
  - The backend end-to-end test streams a real Opus tone through ffmpeg. It then decodes a segment the receiver pulled and asserts the segment is audible, not silence.
  - The browser test loads the extension into Chromium and casts a tab.
  - 93% line coverage, with thresholds enforced in CI.
- **No Apple TV required to try it.** A bundled receiver simulator implements the same API and pulls the stream like a real device. With `--play`, it plays the audio through `ffplay`.

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant P as Popup
    participant W as Service worker
    participant O as Offscreen document
    participant B as Backend (127.0.0.1:8090)
    participant M as Media plane (LAN IP:8091)
    participant R as AirPlay receiver

    P->>W: start-cast(tabId, receiver IP)
    W->>W: tabCapture.getMediaStreamId(tabId)
    W->>O: create document, start(streamId)
    O->>B: POST /session/start
    B->>M: bind to the interface on the receiver's subnet
    B-->>O: sessionId + token
    O->>B: WebSocket /stream/audio (token in subprotocol)
    loop every 500 ms
        O->>B: WebM/Opus chunk
        B->>B: ffmpeg → AAC HLS segments
    end
    B->>R: POST /play (after 3 segments)
    R->>M: GET live.m3u8, segment_N.ts …
    B->>R: GET /playback-info (every 2 s)
    B-->>O: state frames: buffering → playing
    O-->>W: cast-update → storage.session → popup re-renders
```

[ARCHITECTURE.md](ARCHITECTURE.md) has the component breakdown, the session state machine, the threat model mapped to tests, and the design decisions with their trade-offs.

## Quick start

**Requirements:** Node.js 22.13+ (or 24+), [ffmpeg](https://ffmpeg.org/download.html), Chrome 116+, macOS or Linux.

```bash
git clone https://github.com/kter1/airplay-audio.git
cd airplay-audio
npm ci && npm ci --prefix backend
```

Load the extension: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the `extension/` folder.

### Try it without an Apple TV

Run the receiver simulator and the backend in simulator mode, in two terminals:

```bash
npm run simulator -- --play
```

```bash
npm run backend:demo
```

Play something in a tab, open the extension, enter `127.0.0.1`, and click **Cast this tab**. The simulator logs each HLS segment it pulls. With `--play` (which needs `ffplay`, part of ffmpeg) you hear the tab after the usual HLS delay.

### Cast to an Apple TV

```bash
npm run backend:start
```

Enter the receiver's IP address (on an Apple TV: **Settings → Network**) and click **Cast this tab**. Your computer must be on the same subnet, and the receiver must accept AirPlay without a password or on-screen code.

## Testing and quality gates

| Command | What it runs |
| --- | --- |
| `npm test` | Extension and script tests, then all backend tests |
| `npm run backend:coverage` | Backend tests with coverage, failing below 85% lines or 75% branches |
| `npm run test:browser` | Loads the extension into Chromium and casts a tab end to end (needs Playwright's Chromium) |
| `npm run lint` | ESLint over the backend, extension, scripts and tests |
| `npm run scan:secrets` | Credential-pattern scan of every tracked text file |
| `npm run scan:policy` | Security invariants: no `innerHTML`/`eval`/shell exec, no wildcard binds, pinned manifest permissions and CSP |
| `npm run ci:verify` | Lint, scans, extension and script tests, backend coverage and the dependency audit |

CI runs `ci:verify` on Node 22 and 24 and checks that installing leaves the lockfiles unchanged. A separate job runs `test:browser` and uploads the screenshots above as build artifacts.

## Project structure

```
extension/                 Chrome extension (Manifest V3)
  service-worker.js        orchestrates casts, owns state in chrome.storage.session
  offscreen.js             tab capture → MediaRecorder → WebSocket, for the life of a cast
  popup.{html,css,js}      stateless view of the cast state
  lib/                     pure modules shared by all three (and unit-tested in Node)
backend/
  src/app.js               control plane: Fastify routes, security hooks, WebSocket ingest
  src/session-manager.js   session lifecycle state machine and idempotent teardown
  src/transcoder.js        ffmpeg process supervision and HLS readiness
  src/media-server.js      per-session, read-only, receiver-only HLS server
  src/airplay-client.js    AirPlay 1 HTTP client
  src/network.js           picks the interface on the receiver's subnet
  tools/receiver-simulator.js   stand-in AirPlay receiver for demos and tests
  test/                    unit, integration and real-ffmpeg end-to-end tests
test/                      extension, contract, script and real-Chromium tests
scripts/                   CI security gates (secret scan, policy check, env-file check)
```

## Configuration

The backend is configured with environment variables. It validates them at startup and fails fast with a message naming the bad variable.

| Variable | Default | Purpose |
| --- | --- | --- |
| `BACKEND_PORT` | `8090` | Control plane port (always bound to `127.0.0.1`). The extension only connects to `8090`, so change this only when using the API directly |
| `MEDIA_PORT` | `8091` | Media plane port, bound to the LAN interface for each session |
| `MEDIA_HOST` | auto | Pin the media plane to one private address on a multi-homed machine |
| `AIRPLAY_PORT` | `7000` | Receiver's AirPlay HTTP port |
| `SESSION_IDLE_TIMEOUT_MS` | `20000` | End a session when no audio arrives for this long |
| `SESSION_MAX_DURATION_MS` | `3600000` | Hard cap on session length |
| `FFMPEG_PATH` | auto | Absolute path to ffmpeg if it is not in a standard location |
| `ALLOW_LOOPBACK_RECEIVER` | off | Simulator mode: accept `127.0.0.1` as the receiver |

## Limitations and roadmap

This is a working prototype, and its known limits are stated plainly here:

- **Hardware validation is pending.** The AirPlay client implements the documented AirPlay 1 HTTP media API (Apple TV 2nd/3rd generation and compatible receivers). It is verified against the bundled simulator, not yet on a physical device. AirPlay 2, HomeKit pairing, and password-protected receivers are not supported; the backend reports them with a specific message.
- **Latency is HLS latency.** Expect several seconds of delay. That's fine for music and podcasts, but not for watching video in sync. The next step is streaming over RAOP (AirPlay's RTSP audio protocol) instead of handing the receiver a playlist.
- **Scope.** One session at a time, IPv4 only, macOS/Linux. The tab is muted locally while it is being cast, which is how Chrome's tab capture behaves.

## License

[MIT](LICENSE)
