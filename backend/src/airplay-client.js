import crypto from "node:crypto";
import http from "node:http";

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

/**
 * Reads the scalar values of a flat XML property list, which is all the receiver's
 * /server-info and /playback-info responses need. Arrays (e.g. loadedTimeRanges) are
 * dropped so their nested keys cannot shadow top-level ones.
 */
export function parsePlistDict(xml) {
  const result = {};
  if (typeof xml !== "string") {
    return result;
  }
  const flat = xml.replace(/<array>[\s\S]*?<\/array>/g, "");
  for (const [, key, type, text, bool] of flat.matchAll(PLIST_ENTRY)) {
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

export function createAirPlayClient({ host, port = 7000, timeoutMs = 3_000 }) {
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

      const req = http.request(
        { host, port, method, path: pathname, headers, agent, timeout: timeoutMs },
        (res) => {
          const chunks = [];
          let received = 0;
          res.on("data", (chunk) => {
            received += chunk.length;
            if (received > MAX_RESPONSE_BYTES) {
              req.destroy(new AirPlayError(`receiver response to ${pathname} is too large`));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") });
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(new AirPlayError(`receiver did not answer ${method} ${pathname} within ${timeoutMs} ms`));
      });
      req.on("error", (error) => {
        reject(
          error instanceof AirPlayError
            ? error
            : new AirPlayError(`cannot reach receiver at ${host}:${port} (${error.code ?? error.message})`, {
                cause: error
              })
        );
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
