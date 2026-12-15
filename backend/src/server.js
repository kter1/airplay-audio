import { createApp } from "./app.js";
import { loadConfig } from "./config.js";

let config;
try {
  config = loadConfig();
} catch (error) {
  console.error(`Configuration error: ${error.message}`);
  process.exit(1);
}

const app = await createApp({ config });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    app.log.info({ event: "shutdown", signal }, "shutting down");
    // Closing the app tears down any active session: receiver, ffmpeg, temp files.
    app.close().then(
      () => process.exit(0),
      () => process.exit(1)
    );
  });
}

try {
  await app.listen({ host: config.backendHost, port: config.backendPort });
  app.log.info(
    {
      event: "ready",
      ffmpeg: config.ffmpegPath ?? "missing",
      mediaPort: config.mediaPort,
      airplayPort: config.airplayPort,
      loopbackReceiverAllowed: config.allowLoopbackReceiver
    },
    "backend ready"
  );
} catch (error) {
  app.log.error({ error }, "backend startup failed");
  process.exitCode = 1;
}
