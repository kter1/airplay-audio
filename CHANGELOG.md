# Changelog

## Unreleased

### Fixed
- **A start no longer ends the current cast for a receiver that is off.** The backend checks that the receiver accepts a connection on its AirPlay port (3 s limit) before replacing anything, and answers `502 receiver_unreachable` otherwise.
- **Multi-homed senders work with the simulator.** AirPlay requests now leave from the address the media is served on, so they match the stream's URL even when the operating system would pick another source address.
- **The simulator's `--play` no longer lets ffplay fetch URLs.** It pipes the segments the simulator already fetched and checked into ffplay, which is limited to reading that pipe. Before, ffplay fetched the playlist itself and followed its segment URLs to any server.

## 0.2.0

### Fixed
- **Receivers can now reach the stream.** The HLS URL handed to the receiver was `127.0.0.1`, which on the receiver means the receiver itself. A per-session media plane now serves HLS on the LAN interface that shares the receiver's subnet.
- **Playback starts once there is something to play.** `/play` was sent before any audio existed; it now waits for three HLS segments.
- **The AirPlay requests follow the real protocol.** They now use the AirPlay 1 HTTP media API (`text/parameters` body, `/playback-info`, `/stop`) over one persistent connection, replacing JSON requests to endpoints receivers do not implement.
- **Casting no longer stops when the popup closes.** Capture moved to an MV3 offscreen document.
- **The backend no longer crashes when ffmpeg dies mid-stream** (unhandled `EPIPE` and spawn errors).
- **Teardown is idempotent and reentrancy-safe.** It also tells the receiver to stop and closes the WebSocket with a reason.
- **Cancelling works at every step of a start.** A cancelled start can no longer resume, and two starts at once no longer break each other.
- **Lost connections are handled.** A receiver that hangs up mid-answer is reported instead of stalling the session, every AirPlay request has a firm time limit, and interrupted downloads no longer leave files open.
- **Sessions hand over cleanly.** A new session, and backend shutdown, wait for the previous session's cleanup, and a start with no network route to its receiver leaves the current cast running.
- **The secret scanner detects real credential formats.** Its only patterns had been literals copied from another project.
- **The policy check flags fewer false positives.** It no longer flags `RegExp.prototype.exec`, and its failure output prints line breaks instead of a literal `\n`.
- **Correct icons.** The icons are square PNGs instead of a resized 1200×630 JPEG.

### Added
- Origin allowlisting on every route and the WebSocket handshake, blocking cross-site WebSocket hijacking.
- The session token travels in the WebSocket subprotocol instead of the URL, and is compared in constant time.
- Live session state pushed to the extension over the WebSocket, and a redesigned popup with light and dark themes.
- A receiver simulator (`npm run simulator`) and a simulator mode for the backend (`npm run backend:demo`).
- Unit, integration, real-ffmpeg end-to-end, and real-Chromium tests (113 in total), with coverage thresholds.
- ESLint, a Node 22/24 CI matrix, and a browser CI job that uploads popup screenshots.
- A strict extension CSP and manifest policy checks.

### Changed
- The extension moved to `extension/` and the backend was split into focused modules.
- The default maximum session length rose from 5 minutes to 60 minutes (configurable).

## 0.1.0

- Initial prototype: tab capture in the popup, loopback backend, ffmpeg HLS output, Host-header validation against DNS rebinding.
