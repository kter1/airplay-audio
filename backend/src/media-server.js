import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { ensurePathWithinRoot } from "./transcoder.js";
import { isAllowedHost, normalizeRemoteAddress } from "./validation.js";

const HLS_PATH = /^\/hls\/([a-f0-9]{24})\/([A-Za-z0-9_-]+\.(m3u8|ts))$/;

const CONTENT_TYPES = {
  m3u8: "application/vnd.apple.mpegurl",
  ts: "video/mp2t"
};

function sendStatus(res, status) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(`${status} ${http.STATUS_CODES[status]}\n`);
}

/**
 * The media plane: a read-only HLS file server that exists only while a session is
 * active. Unlike the loopback control plane it must be reachable from the receiver,
 * so it is locked down instead:
 *
 * - binds to one LAN address (the interface on the receiver's subnet), never all;
 * - answers only the receiver's IP address;
 * - serves only GET/HEAD for this session's playlist and segments, under a path that
 *   embeds the 96-bit random session id (a capability URL);
 * - offers no control endpoints, and closes when the session ends.
 */
export async function startMediaServer({ host, port, sessionId, sessionDir, allowedClientIp, logger }) {
  let boundPort = port;

  const server = http.createServer((req, res) => {
    const remote = normalizeRemoteAddress(req.socket.remoteAddress);
    if (remote !== allowedClientIp) {
      logger.warn({ event: "media-forbidden-client", remote }, "media request from unexpected client");
      sendStatus(res, 403);
      return;
    }
    if (!isAllowedHost(req.headers.host, boundPort, [host])) {
      sendStatus(res, 403);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("allow", "GET, HEAD");
      sendStatus(res, 405);
      return;
    }

    const match = HLS_PATH.exec(req.url ?? "");
    if (!match || match[1] !== sessionId) {
      sendStatus(res, 404);
      return;
    }

    let filePath;
    try {
      filePath = ensurePathWithinRoot(sessionDir, path.join(sessionDir, match[2]));
    } catch {
      sendStatus(res, 404);
      return;
    }

    fs.stat(filePath, (statError, stats) => {
      if (statError || !stats.isFile()) {
        sendStatus(res, 404);
        return;
      }
      res.writeHead(200, {
        "content-type": CONTENT_TYPES[match[3]],
        "content-length": stats.size,
        "cache-control": "no-store"
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath);
      // A segment can be deleted by ffmpeg's sliding window mid-read; just drop the response.
      stream.on("error", () => res.destroy());
      stream.pipe(res);
    });
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(new Error(`media plane cannot listen on ${host}:${port} (${error.code ?? error.message})`));
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host, port });
  });
  server.on("error", (error) => {
    logger.error({ event: "media-plane-error", error: error.message }, "media plane error");
  });
  boundPort = server.address().port;

  logger.info({ event: "media-plane-listening", host, port: boundPort }, "media plane listening");

  return {
    host,
    port: boundPort,
    urlFor(fileName) {
      return `http://${host}:${boundPort}/hls/${sessionId}/${fileName}`;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    }
  };
}
