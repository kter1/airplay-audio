import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";

/**
 * Minimal client for the AirPlay 1 HTTP media API (port 7000) spoken by Apple TV
 * 2nd/3rd generation and many third-party receivers: the sender hands the receiver a
 * URL and the receiver fetches and plays it. Pairing, FairPlay, and AirPlay 2 are out
 * of scope; receivers that require them answer 401/403 and are reported as such.
 *
 * Reference: the unofficial AirPlay protocol specification (nto.github.io/AirPlay.html).
 */

const USER_AGENT = "MediaControl/1.0";
const MAX_RESPONSE_BYTES = 64 * 1024;

export class AirPlayError extends Error {
  constructor(message, { status = null, cause } = {}) {
    super(message, { cause });
    this.name = "AirPlayError";
    this.status = status;
  }
}

export function buildPlayBody(contentUrl, startPosition = 0) {
  return `Content-Location: ${contentUrl}\nStart-Position: ${startPosition.toFixed(6)}\n`;
}

function decodeXmlEntities(text) {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

const PLIST_ENTRY = /<key>([^<]+)<\/key>\s*(?:<(real|integer|string|date)>([^<]*)<\/\2>|<(true|false)\s*\/>)/g;

/** Returns only the text directly inside the root <dict>, leaving out nested collections. */
function rootDictText(xml) {
  let depth = 0;
  let from = 0;
  let text = "";
  for (const match of xml.matchAll(/<(\/?)(?:dict|array)\b[^<>]*?(\/?)>/g)) {
    const [tag, closing, selfClosing] = match;
    if (depth === 1) {
      text += xml.slice(from, match.index);
    }
    from = match.index + tag.length;
    if (closing) {
      depth -= 1;
      if (depth <= 0) {
        break;
      }
    } else if (!selfClosing) {
      depth += 1;
    }
  }
  return text;
}

/**
 * Reads the scalar values of an XML property list's root dictionary, which is all the
 * receiver's /server-info and /playback-info responses need. Nested collections (e.g.
 * loadedTimeRanges) are skipped so their keys cannot stand in for top-level ones.
 */
export function parsePlistDict(xml) {
  const result = {};
  if (typeof xml !== "string") {
    return result;
  }
  for (const [, key, type, text, bool] of rootDictText(xml).matchAll(PLIST_ENTRY)) {
    if (Object.hasOwn(result, key)) {
      continue;
    }
    if (bool) {
      result[key] = bool === "true";
    } else if (type === "real" || type === "integer") {
      result[key] = Number(text);
    } else {
      result[key] = decodeXmlEntities(text);
    }
  }
  return result;
}

function describeFailure(action, status) {
  if (status === 401) {
    return `${action} refused: the receiver is password protected (not supported yet)`;
  }
  if (status === 403) {
    return `${action} refused: the receiver may require device verification; allow AirPlay access for everyone on the network`;
  }
  return `${action} failed: receiver answered HTTP ${status}`;
}

/**
 * Resolves once the receiver accepts a TCP connection on its AirPlay port, and rejects
 * with an AirPlayError if it refuses or does not answer in time. Nothing is sent, so
 * the check never touches a playback session.
 */
export function checkReceiverReachable({ host, port = 7000, localAddress, timeoutMs = 3_000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, localAddress });
    const done = (error) => {
      clearTimeout(deadline);
      socket.destroy();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };
    const deadline = setTimeout(() => {
      done(new AirPlayError(`receiver at ${host}:${port} did not accept a connection within ${timeoutMs} ms`));
    }, timeoutMs);
    socket.once("connect", () => done());
    socket.once("error", (cause) => {
      done(new AirPlayError(`cannot reach receiver at ${host}:${port} (${cause.code ?? cause.message})`, { cause }));
    });
  });
}

/**
 * `localAddress` should be the address the media is served from. A receiver then sees
 * requests come from the same address as the stream, even on a machine with several
 * addresses, where the operating system would otherwise pick the source.
 */
export function createAirPlayClient({ host, port = 7000, localAddress, timeoutMs = 3_000 }) {
  // One persistent connection: receivers associate a playback session with the
  // connection that started it, so polling must reuse that same socket.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const sessionId = crypto.randomUUID().toUpperCase();

  function request(method, pathname, { body, contentType } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(body, "utf8");
      const headers = {
        "User-Agent": USER_AGENT,
        "X-Apple-Session-ID": sessionId,
        "Content-Length": payload.length
      };
      if (contentType) {
        headers["Content-Type"] = contentType;
      }

      const fail = (error) => {
        clearTimeout(deadline);
        reject(error);
        req.destroy();
      };

      const req = http.request({ host, port, localAddress, method, path: pathname, headers, agent }, (res) => {
        const chunks = [];
        let received = 0;
        res.on("data", (chunk) => {
          received += chunk.length;
          if (received > MAX_RESPONSE_BYTES) {
            fail(new AirPlayError(`receiver response to ${pathname} is too large`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          clearTimeout(deadline);
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") });
        });
        // Once a response has started, a lost connection is reported here, not on `req`.
        res.on("error", (cause) => {
          fail(new AirPlayError(`receiver closed the connection while answering ${method} ${pathname}`, { cause }));
        });
      });

      // Covers the whole request, including time spent queued for the single connection.
      const deadline = setTimeout(() => {
        fail(new AirPlayError(`receiver did not answer ${method} ${pathname} within ${timeoutMs} ms`));
      }, timeoutMs);

      req.on("error", (cause) => {
        fail(new AirPlayError(`cannot reach receiver at ${host}:${port} (${cause.code ?? cause.message})`, { cause }));
      });
      req.end(payload);
    });
  }

  async function call(action, method, pathname, options) {
    const response = await request(method, pathname, options);
    if (response.status < 200 || response.status >= 300) {
      throw new AirPlayError(describeFailure(action, response.status), { status: response.status });
    }
    return response;
  }

  return {
    sessionId,

    async serverInfo() {
      const { body } = await call("server-info", "GET", "/server-info");
      const info = parsePlistDict(body);
      return {
        model: info.model ?? null,
        name: info.name ?? null,
        deviceId: info.deviceid ?? null,
        sourceVersion: info.srcvers ?? null
      };
    },

    async play(contentUrl) {
      await call("play", "POST", "/play", {
        body: buildPlayBody(contentUrl),
        contentType: "text/parameters"
      });
    },

    async playbackInfo() {
      const { body } = await call("playback-info", "GET", "/playback-info");
      const info = parsePlistDict(body);
      return {
        rate: typeof info.rate === "number" ? info.rate : 0,
        position: typeof info.position === "number" ? info.position : null,
        readyToPlay: info.readyToPlay === true
      };
    },

    async stop() {
      await call("stop", "POST", "/stop");
    },

    close() {
      agent.destroy();
    }
  };
}
