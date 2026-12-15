import Fastify from "fastify";
import websocket from "@fastify/websocket";

import { SessionError, SessionManager, viewSession } from "./session-manager.js";
import {
  WS_PROTOCOL,
  ensureJsonRequest,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackAddress,
  parseWsProtocols,
  validateReceiverIp,
  validateSessionId,
  validateSessionToken
} from "./validation.js";

// WebSocket close codes in the private 4000-4999 range.
export const WS_CLOSE_SESSION_ENDED = 4000;
export const WS_CLOSE_SESSION_FAILED = 4001;

function forbidden(reply, message) {
  return reply.code(403).send({ error: "forbidden", message });
}

function requireJson(request, reply) {
  if (ensureJsonRequest(request.headers["content-type"])) {
    return true;
  }
  reply.code(415).send({
    error: "unsupported_media_type",
    message: "application/json content-type is required"
  });
  return false;
}

/** WebSocket close reasons are limited to 123 bytes. */
function closeReason(text) {
  return String(text ?? "").slice(0, 120);
}

/**
 * Builds the control-plane server (loopback only). It is a factory rather than a
 * module-level singleton so tests can build isolated instances with injected
 * dependencies and drive them with fastify.inject() / injectWS().
 */
export async function createApp({ config, logger = true, sessionDeps } = {}) {
  const app = Fastify({
    logger,
    bodyLimit: config.bodyLimitBytes,
    requestTimeout: config.requestTimeoutMs,
    connectionTimeout: config.connectionTimeoutMs
  });

  await app.register(websocket, {
    options: {
      maxPayload: config.maxWsMessageBytes,
      handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false)
    }
  });

  const sessions = new SessionManager({ config, logger: app.log, deps: sessionDeps });
  app.decorate("sessions", sessions);

  const listeningPort = () => app.server.address()?.port ?? config.backendPort;

  // Defense in depth, applied to every route including the WebSocket upgrade.
  app.addHook("onRequest", async (request, reply) => {
    if (!isLoopbackAddress(request.ip)) {
      return forbidden(reply, "Control plane is loopback-only");
    }
    if (!isAllowedHost(request.headers.host, listeningPort())) {
      return forbidden(reply, "Host header must be the local backend address");
    }
    if (!isAllowedOrigin(request.headers.origin)) {
      return forbidden(reply, "Origin is not allowed");
    }
  });

  app.get("/health", async () => ({
    status: "ok",
    localOnly: true,
    ffmpegAvailable: Boolean(config.ffmpegPath),
    loopbackReceiverAllowed: config.allowLoopbackReceiver,
    activeSession: sessions.active ? viewSession(sessions.active) : null
  }));

  app.post("/session/start", async (request, reply) => {
    if (!requireJson(request, reply)) {
      return reply;
    }

    const validation = validateReceiverIp(request.body?.receiverIp, {
      allowLoopback: config.allowLoopbackReceiver
    });
    if (!validation.valid) {
      return reply.code(400).send({ error: "invalid_receiver_ip", message: validation.reason });
    }

    try {
      const session = await sessions.start(validation.normalized);
      return reply.code(201).send({
        sessionId: session.id,
        sessionToken: session.token,
        session: viewSession(session)
      });
    } catch (error) {
      if (error instanceof SessionError) {
        return reply.code(error.statusCode).send({ error: error.code, message: error.message });
      }
      throw error;
    }
  });

  app.post("/session/stop", async (request, reply) => {
    if (!requireJson(request, reply)) {
      return reply;
    }

    const { sessionId, sessionToken } = request.body ?? {};
    if (!validateSessionId(sessionId) || !validateSessionToken(sessionToken)) {
      return reply.code(400).send({ error: "invalid_payload", message: "sessionId and sessionToken are malformed" });
    }
    if (!sessions.active) {
      return reply.code(404).send({ error: "not_found", message: "no active session" });
    }

    const session = sessions.authenticate(sessionId, sessionToken);
    if (!session) {
      return forbidden(reply, "session credentials are invalid");
    }

    await sessions.end(session, "client-stop");
    return { message: "streaming session stopped" };
  });

  app.get("/stream/audio", { websocket: true }, (ws, request) => {
    const sessionId = new URL(request.url, "http://localhost").searchParams.get("sessionId");
    const { versionOk, token } = parseWsProtocols(request.headers["sec-websocket-protocol"]);

    if (!versionOk) {
      ws.close(1002, `Subprotocol ${WS_PROTOCOL} is required`);
      return;
    }
    if (!validateSessionId(sessionId) || !validateSessionToken(token)) {
      ws.close(1008, "Invalid session");
      return;
    }
    const session = sessions.authenticate(sessionId, token);
    if (!session) {
      ws.close(1008, "Unauthorized session credentials");
      return;
    }
    if (!sessions.attachStream(session)) {
      ws.close(1008, "Session already has an audio stream");
      return;
    }

    const sendState = (changed) => {
      if (changed === session && ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "state", session: viewSession(session) }));
      }
    };
    const onEnded = (ended) => {
      if (ended === session) {
        ws.close(session.error ? WS_CLOSE_SESSION_FAILED : WS_CLOSE_SESSION_ENDED, closeReason(session.endReason));
      }
    };
    sessions.on("state", sendState);
    sessions.on("ended", onEnded);
    sendState(session);

    ws.on("message", (payload, isBinary) => {
      if (!isBinary) {
        ws.close(1003, "Binary audio frames required");
        return;
      }
      const frame = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
      if (!sessions.ingest(session, frame)) {
        ws.close(WS_CLOSE_SESSION_ENDED, "Session ended");
      }
    });

    ws.on("close", () => {
      sessions.off("state", sendState);
      sessions.off("ended", onEnded);
      // The extension owns the stream: if it goes away, so does the session.
      void sessions.end(session, "stream-closed");
    });
  });

  app.addHook("onClose", async () => {
    await sessions.shutdown();
  });

  return app;
}
