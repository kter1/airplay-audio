# Architecture and security notes

## Components

```mermaid
flowchart LR
  subgraph Chrome["Chrome (extension origin)"]
    POPUP["Popup<br/>stateless view"]
    SW["Service worker<br/>orchestration + state"]
    OFF["Offscreen document<br/>tab capture, MediaRecorder"]
  end

  subgraph Host["Your machine"]
    API["Control plane<br/>127.0.0.1:8090<br/>Fastify"]
    SM["Session manager<br/>state machine"]
    FF["ffmpeg<br/>WebM/Opus → AAC HLS"]
    MEDIA["Media plane<br/>LAN IP:8091<br/>read-only, per session"]
  end

  RX["AirPlay receiver<br/>(Apple TV)"]

  POPUP <-->|"runtime messages<br/>+ storage.session"| SW
  SW <-->|"runtime messages"| OFF
  OFF -->|"POST /session/start, /stop"| API
  OFF -->|"WS /stream/audio<br/>binary WebM chunks"| API
  API --> SM
  SM -->|"stdin pipe, no shell"| FF
  FF -->|"live.m3u8 + segments<br/>(temp dir, 0700)"| MEDIA
  SM -->|"AirPlay 1 HTTP: /play,<br/>/playback-info, /stop"| RX
  RX -->|"GET /hls/&lt;session&gt;/…"| MEDIA
```

| Component | File | Responsibility |
| --- | --- | --- |
| Popup | `extension/popup.js` | Renders the cast state; sends start/stop. Holds no state of its own, so closing it changes nothing. |
| Service worker | `extension/service-worker.js` | Gets the tab-capture stream ID, creates and closes the offscreen document, and serializes state updates into `chrome.storage.session`. |
| Offscreen document | `extension/offscreen.js` | Owns the `MediaStream`, `MediaRecorder`, and WebSocket for the whole cast. |
| Control plane | `backend/src/app.js` | Loopback-only HTTP and WebSocket API, with security hooks on every route. |
| Session manager | `backend/src/session-manager.js` | Lifecycle state machine; idempotent teardown of every resource. |
| Transcoder | `backend/src/transcoder.js` | Supervises ffmpeg; detects when the playlist has enough segments to play. |
| Media plane | `backend/src/media-server.js` | Per-session HLS file server reachable by the receiver, and nothing else. |
| AirPlay client | `backend/src/airplay-client.js` | AirPlay 1 HTTP media API over one persistent connection. |
| Receiver simulator | `backend/tools/receiver-simulator.js` | Implements the receiver side of that API and pulls HLS like a device does. |

## Session lifecycle

```mermaid
stateDiagram-v2
    [*] --> awaiting_audio: POST /session/start
    awaiting_audio --> buffering: first audio chunk
    buffering --> starting_playback: playlist has 3 segments
    starting_playback --> playing: receiver accepts /play
    playing --> playing: /playback-info every 2 s
    awaiting_audio --> ended: idle timeout, stop, stream closed
    buffering --> ended: no segments in time, ffmpeg exit
    starting_playback --> ended: receiver refuses or is unreachable
    playing --> ended: stop, receiver lost, max duration, ffmpeg exit
    ended --> [*]
```

Every path into `ended` goes through one idempotent teardown. Concurrent callers share the same promise. Teardown releases resources in dependency order: it tells the receiver to stop, closes the AirPlay connection, closes the media plane, stops ffmpeg (letting it flush, then `SIGTERM`, then `SIGKILL`), and finally deletes the session directory. A new session, and backend shutdown, wait for that cleanup to finish. The receiver is told to stop unless it definitely refused `/play`. The `ended` event fires before cleanup starts, so the extension learns why immediately. The WebSocket closes with `4000` (ended) or `4001` (failed), and the last state frame carries the reason.

## Trust boundaries

1. **Web pages ↔ the backend.** Any website the user visits can try to reach `127.0.0.1`. This is the most important boundary, because the attacker needs no access to the machine at all.
2. **The LAN ↔ the media plane.** Other devices on the network can reach the media plane's port while a session is active.
3. **The receiver ↔ the backend.** Responses from the receiver are untrusted input.
4. **Local processes ↔ the backend.** These are partially trusted. Anything running as the user can already capture audio, so the goal here is no escalation, not isolation.

## Threat model

| Threat | Mitigation | Verified by |
| --- | --- | --- |
| A website drives the API through DNS rebinding (`evil.example` → `127.0.0.1`) | Every request must carry `Host: 127.0.0.1:8090` or `localhost:8090` | `app.test.js`: "every route rejects non-loopback peers, foreign Host headers and web origins" |
| A website opens the audio WebSocket (cross-site WebSocket hijacking; CORS does not apply to WebSockets) | Origin must be absent (CLI tools) or `chrome-extension://<id>`; checked during the handshake | `app.test.js`: "the audio WebSocket authenticates with the token subprotocol" |
| A website sends a cross-site `POST` (CSRF) | Same Origin check, plus a required `application/json` content type, which forces a CORS preflight that the server never approves | `app.test.js`: the web-origins test above, and "POST /session/start validates its input" (415) |
| Another local process hijacks or stops a session | 192-bit random session token, compared in constant time; required for the WebSocket and for stop. It does not cover start: any local process can start its own session, which replaces the current one | `session-manager.test.js`: "authenticate requires the exact session id and token" |
| The token leaks through logs or history | The token travels as the WebSocket subprotocol `token.<hex>`, never in a URL; the public session view omits it | `app.test.js`: "GET /health reports readiness without secrets" |
| The control API is exposed to the LAN | The bind address is pinned to `127.0.0.1`: config validation rejects anything else, and the CI policy check rejects wildcard binds | `config.test.js`, `scripts.test.mjs` |
| A LAN device reads the stream or probes the media plane | Binds to one interface; answers only the receiver's IP; GET/HEAD only; only `.m3u8`/`.ts` files of the active session's 96-bit random path; exists only during a session | `media-server.test.js` |
| Path traversal through HLS file names | Strict filename pattern plus a resolved-path containment check | `media-server.test.js`: "serves nothing outside the session's HLS files"; `transcoder.test.js` |
| SSRF: the backend is pointed at arbitrary hosts | Receiver must be an RFC 1918 address (exact boundaries tested); the client also re-validates for UX | `validation.test.js`, `receiver-ip.test.mjs` (client/server contract) |
| The receiver simulator (a development tool) is used to make requests to other hosts | Listens on loopback unless told otherwise; plays only media served by the address that sent `/play`; segments must come from the playlist's server; no redirects. With `--play`, ffplay gets only the segment bytes the simulator fetched, on stdin, and is limited to the `pipe` protocol; at most 1 MiB waits unread for it | `receiver-simulator.test.js` |
| Command injection through ffmpeg | `spawn` with an argument array and `shell: false`; ffmpeg only from fixed absolute paths, never resolved through `PATH` | `config.test.js`: "resolveFfmpegPath only runs executables at absolute paths"; policy check |
| A malicious or broken receiver | 3 s limit on every request, 64 KiB response cap, plist parser that reads only top-level values; repeated failures end the session | `airplay-client.test.js` |
| Resource exhaustion | Body limit 8 KiB, WebSocket frame limit 512 KiB, one session at a time, idle timeout, max duration, temp files deleted on every exit path | `session-manager.test.js` (mocked timers), `e2e.test.js` |
| Extension compromise through injected markup or script | No `innerHTML`/`eval`; CSP `script-src 'self'`, `connect-src` limited to the backend; minimal permissions, no content scripts | `scripts.test.mjs`: manifest and source policy |

**Accepted risks.** Any installed extension that also holds `http://127.0.0.1:8090/*` host permission passes the Origin check, and the media plane is plain HTTP on the LAN. AirPlay 1 receivers do not accept HTTPS media URLs from senders without pairing. The stream is session-scoped and served only to the receiver's IP, but a device able to spoof that IP on the same LAN could read it.

## Design decisions

**Split the control plane from the media plane.** The first version served HLS from the loopback API and handed the receiver a `http://127.0.0.1/...` URL. On the receiver, `127.0.0.1` means the receiver itself, so playback could never work. Binding the whole API to the LAN would have fixed that but exposed session control to the network. Instead the control plane stays on loopback, and a second, minimal, read-only server exists only while a session runs, reachable only by the receiver. *Trade-off:* a second listener and an interface-selection step, in exchange for keeping control off the network.

**Let the receiver pull HLS rather than pushing audio over RAOP.** AirPlay 1's `/play` takes a URL. Pairing that with ffmpeg's HLS muxer made a full pipeline small enough to test end to end. *Trade-off:* several seconds of latency, which is acceptable for music and not for video. RAOP is the roadmap item that removes it.

**Don't call `/play` until three segments exist.** Players start at least three target durations behind the live edge (RFC 8216 §6.3.3). Calling `/play` earlier makes a receiver stall or give up on a nearly empty playlist. The first version called it before any audio existed.

**Capture in an offscreen document.** Chrome closes a popup the moment the user clicks elsewhere, and MV3 suspends idle service workers, so neither can hold a `MediaStream`. An offscreen document with the `USER_MEDIA` reason can. Only the service worker can create it, and offscreen documents can only use `chrome.runtime`, so state flows offscreen document → service worker → `chrome.storage.session` → popup.

**Keep one persistent connection to the receiver.** AirPlay receivers associate a playback session with the connection that started it. The client uses a keep-alive agent with `maxSockets: 1`, and a test asserts that `/play`, the polls, and `/stop` share one TCP connection. The connection also leaves from the address the media is served on, so on a machine with several addresses the receiver sees requests and media come from the same place.

**Inject dependencies into the session manager.** The session manager takes its collaborators (ffmpeg, media plane, AirPlay client, filesystem) as injectable functions. Lifecycle rules can then be tested in milliseconds with fakes, including timeouts under mocked timers, while one end-to-end test exercises the real versions together.

## Failure behavior

| What happens | Result |
| --- | --- |
| The user closes the popup | Nothing; the cast continues |
| The user closes the cast tab | The capture track ends → the offscreen document stops the session → the popup shows "The tab stopped sharing audio." |
| The receiver refuses `/play` (401/403) | The session ends with an actionable message, e.g. password protected or device verification required |
| The receiver disappears mid-stream | After 3 failed polls the session ends with "The receiver stopped responding." |
| ffmpeg crashes | The session ends; writes after exit are dropped (EPIPE handled, no crash) |
| The extension stops sending audio | Idle timeout (20 s) ends the session |
| The backend shuts down (Ctrl-C) | The active session is torn down, including `/stop` to the receiver and deleting temp files |
| No local interface shares the receiver's subnet | `409 no_route_to_receiver` before anything starts or a running cast is replaced; `MEDIA_HOST` can override |
| The receiver does not accept connections on its AirPlay port | `502 receiver_unreachable` once a 3 s connection check fails, before anything starts or a running cast is replaced. Starts run one at a time, so a start can also wait for the one before it |
