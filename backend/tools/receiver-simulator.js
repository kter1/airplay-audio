#!/usr/bin/env node
/**
 * A stand-in AirPlay 1 receiver for development and end-to-end tests.
 *
 * It implements the slice of the receiver HTTP API the backend uses (/server-info,
 * /play, /playback-info, /stop) and, like a real receiver, pulls the HLS playlist and
 * segments it is told to play. With --play it also pipes those segments into ffplay so
 * you can hear them, which makes the whole pipeline demoable without an Apple TV.
 *
 *   node tools/receiver-simulator.js [--host 127.0.0.1] [--port 7070] [--play]
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { isLoopbackAddress, normalizeRemoteAddress } from "../src/validation.js";

export const SIMULATOR_MODEL = "AirPlaySimulator1,1";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_RECORDED_REQUESTS = 50;

function escapeXml(text) {
  return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function toPlist(dict) {
  const entries = Object.entries(dict).map(([key, value]) => {
    let node;
    if (typeof value === "boolean") {
      node = value ? "<true/>" : "<false/>";
    } else if (Number.isInteger(value)) {
      node = `<integer>${value}</integer>`;
    } else if (typeof value === "number") {
      node = `<real>${value}</real>`;
    } else {
      node = `<string>${escapeXml(value)}</string>`;
    }
    return `  <key>${escapeXml(key)}</key>\n  ${node}`;
  });
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    ...entries,
    "</dict>",
    "</plist>",
    ""
  ].join("\n");
}

/** Parses the "Key: value" lines of a text/parameters body. */
export function parseTextParameters(body) {
  const params = {};
  for (const line of body.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator > 0) {
      params[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
    }
  }
  return params;
}

/** Extracts segment URLs (resolved against the playlist URL) and durations. */
export function parsePlaylist(text, playlistUrl) {
  const segments = [];
  let pendingDuration = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("#EXTINF:")) {
      pendingDuration = Number.parseFloat(line.slice("#EXTINF:".length)) || 0;
    } else if (line && !line.startsWith("#")) {
      segments.push({ url: new URL(line, playlistUrl).toString(), duration: pendingDuration });
      pendingDuration = 0;
    }
  }
  return segments;
}

/**
 * Media must come from the device that asked for playback, as it does with the backend.
 * Otherwise anyone who can reach the simulator could make it fetch arbitrary URLs.
 */
export function isMediaFromSender(contentUrl, senderAddress) {
  const url = URL.parse(contentUrl ?? "");
  return url?.protocol === "http:" && url.hostname === normalizeRemoteAddress(senderAddress);
}

/**
 * Returns a function that writes segments to a player's input, skipping any segment that
 * would leave more than `maxBacklogBytes` unread. A player that stops reading (but stays
 * alive) then costs at most that much memory here instead of an ever-growing write queue.
 */
export function createPlayerFeed(input, { maxBacklogBytes = 1024 * 1024, log = () => {} } = {}) {
  let skipping = false;
  return (bytes) => {
    if (input.writableLength + bytes.length > maxBacklogBytes) {
      if (!skipping) {
        log("ffplay is not keeping up; skipping audio until it catches up");
        skipping = true;
      }
      return false;
    }
    skipping = false;
    input.write(bytes);
    return true;
  };
}

/** How to point the backend and the extension at a simulator listening on host:port. */
export function connectionHints(host, port) {
  if (isLoopbackAddress(host) || host === "localhost") {
    return {
      backendCommand:
        port === 7070 ? "npm run backend:demo" : `ALLOW_LOOPBACK_RECEIVER=1 AIRPLAY_PORT=${port} npm run backend:start`,
      receiver: "127.0.0.1"
    };
  }
  const isWildcard = /^[0.:]+$/.test(host);
  return {
    backendCommand: `AIRPLAY_PORT=${port} npm run backend:start`,
    receiver: isWildcard ? "(this machine's LAN address)" : host
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createReceiverSimulator({
  host = "127.0.0.1",
  port = 7070,
  fetchIntervalMs = 1_000,
  playStatus = 200,
  log = () => {},
  onPlay = () => {},
  onSegment = () => {},
  onStop = () => {}
} = {}) {
  const state = {
    sessionId: null,
    contentUrl: null,
    playing: false,
    playlistFetches: 0,
    segmentsFetched: 0,
    bytesFetched: 0,
    position: 0,
    lastError: null,
    requests: []
  };
  // The current /play request: its own segment list, and a signal that cancels its
  // fetches, so nothing from an earlier playback counts towards a later one.
  let playback = null;
  let server = null;

  async function pullStream(current) {
    const { contentUrl, segments, abort } = current;
    const get = (url) =>
      fetch(url, { redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3_000)]) });
    try {
      const response = await get(contentUrl);
      if (!response.ok) {
        throw new Error(`playlist answered HTTP ${response.status}`);
      }
      const playlist = await response.text();
      if (playback !== current) {
        return;
      }
      state.playlistFetches += 1;
      for (const segment of parsePlaylist(playlist, contentUrl)) {
        if (segments.has(segment.url)) {
          continue;
        }
        if (new URL(segment.url).origin !== new URL(contentUrl).origin) {
          throw new Error("segment is on a different server than the playlist");
        }
        const segmentResponse = await get(segment.url);
        if (!segmentResponse.ok) {
          throw new Error(`segment answered HTTP ${segmentResponse.status}`);
        }
        const body = Buffer.from(await segmentResponse.arrayBuffer());
        if (playback !== current) {
          return;
        }
        segments.add(segment.url);
        state.segmentsFetched += 1;
        state.bytesFetched += body.length;
        state.position += segment.duration;
        log(`received ${segment.url.split("/").pop()} (${(body.length / 1024).toFixed(1)} KiB, ${segment.duration.toFixed(1)} s)`);
        onSegment(body);
      }
      state.lastError = null;
    } catch (error) {
      if (playback !== current) {
        return;
      }
      state.lastError = error.message;
      log(`fetch error: ${error.message}`);
    }
    current.timer = setTimeout(pullStream, fetchIntervalMs, current);
  }

  function stopPlayback() {
    state.playing = false;
    clearTimeout(playback?.timer);
    playback?.abort.abort();
    playback = null;
  }

  function reply(res, status, body = "", contentType = "text/plain; charset=utf-8") {
    res.writeHead(status, { "content-type": contentType, "content-length": Buffer.byteLength(body) });
    res.end(body);
  }

  async function handle(req, res) {
    state.requests.push({
      method: req.method,
      url: req.url,
      sessionId: req.headers["x-apple-session-id"] ?? null,
      userAgent: req.headers["user-agent"] ?? null,
      contentType: req.headers["content-type"] ?? null
    });
    if (state.requests.length > MAX_RECORDED_REQUESTS) {
      state.requests.shift();
    }

    const route = `${req.method} ${req.url}`;
    if (route === "GET /server-info") {
      reply(
        res,
        200,
        toPlist({
          deviceid: "58:55:CA:00:00:01",
          features: 0x39f7,
          model: SIMULATOR_MODEL,
          name: "AirPlay Simulator",
          protovers: "1.0",
          srcvers: "150.33"
        }),
        "text/x-apple-plist+xml"
      );
      return;
    }

    if (route === "POST /play") {
      const body = await readBody(req);
      if (playStatus !== 200) {
        reply(res, playStatus);
        return;
      }
      if (!req.headers["content-type"]?.startsWith("text/parameters")) {
        reply(res, 400, "expected text/parameters\n");
        return;
      }
      const contentUrl = parseTextParameters(body)["Content-Location"];
      if (!contentUrl?.startsWith("http://")) {
        reply(res, 400, "missing Content-Location\n");
        return;
      }
      if (!isMediaFromSender(contentUrl, req.socket.remoteAddress)) {
        reply(res, 403, "media must be served by the sender\n");
        return;
      }
      stopPlayback();
      playback = { contentUrl, segments: new Set(), abort: new AbortController(), timer: null };
      Object.assign(state, {
        sessionId: req.headers["x-apple-session-id"] ?? null,
        contentUrl,
        playing: true,
        position: 0,
        lastError: null
      });
      log(`play ${contentUrl}`);
      onPlay(contentUrl);
      reply(res, 200);
      void pullStream(playback);
      return;
    }

    if (route === "GET /playback-info") {
      const ready = playback !== null && playback.segments.size > 0;
      reply(
        res,
        200,
        toPlist({
          duration: 0,
          position: state.position,
          rate: ready ? 1 : 0,
          readyToPlay: ready,
          playbackBufferEmpty: !ready
        }),
        "text/x-apple-plist+xml"
      );
      return;
    }

    if (route === "POST /stop") {
      await readBody(req);
      if (state.playing) {
        log("stop");
        onStop();
      }
      stopPlayback();
      reply(res, 200);
      return;
    }

    reply(res, 404);
  }

  return {
    state,
    get port() {
      return server?.address()?.port ?? port;
    },
    async listen() {
      server = http.createServer((req, res) => {
        handle(req, res).catch(() => reply(res, 500));
      });
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ host, port }, resolve);
      });
      return this;
    },
    async close() {
      stopPlayback();
      if (server) {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(() => resolve()));
      }
    }
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "7070" },
      play: { type: "boolean", default: false }
    }
  });

  // ffplay only gets the segment bytes this simulator fetched, never a URL: the media
  // checks above then cover everything it plays, and it opens no connections itself.
  let player = null;
  let feedPlayer = null;
  const stopPlayer = () => {
    player?.stdin.end();
    player?.kill("SIGTERM");
    player = null;
    feedPlayer = null;
  };

  const simulator = createReceiverSimulator({
    host: values.host,
    port: Number(values.port),
    log: (message) => console.log(`[simulator] ${message}`),
    onPlay: () => {
      if (!values.play) {
        return;
      }
      stopPlayer();
      player = spawn(
        "ffplay",
        ["-nodisp", "-autoexit", "-loglevel", "error", "-protocol_whitelist", "pipe", "-f", "mpegts", "-i", "pipe:0"],
        { stdio: ["pipe", "inherit", "inherit"] }
      );
      player.stdin.on("error", () => {
        // ffplay exited (or never started); the error handler below explains why.
      });
      feedPlayer = createPlayerFeed(player.stdin, { log: (message) => console.warn(`[simulator] ${message}`) });
      player.on("error", (error) => {
        console.error(`[simulator] could not start ffplay (${error.message}); install ffmpeg to hear audio`);
      });
    },
    onSegment: (bytes) => {
      feedPlayer?.(bytes);
    },
    onStop: stopPlayer
  });

  await simulator.listen();
  console.log(`[simulator] AirPlay receiver simulator listening on http://${values.host}:${simulator.port}`);
  const { backendCommand, receiver } = connectionHints(values.host, simulator.port);
  console.log(`[simulator] start the backend with: ${backendCommand}`);
  console.log(`[simulator] then cast to receiver IP ${receiver} from the extension`);

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      stopPlayer();
      void simulator.close().then(() => process.exit(0));
    });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
