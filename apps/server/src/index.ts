import http from "node:http";
import { createApp } from "./app.js";
import { config } from "./config.js";
import { runMigrations } from "./db/migrate.js";
import { pool } from "./db/pool.js";
import { createLLMProvider } from "./llm/provider.js";
import { logger } from "./logger.js";
import { redis, redisSub } from "./redis/client.js";
import { scheduleBallCommentary } from "./services/commentary.js";
import { scheduleWicketPush } from "./services/push.js";
import { startEmbeddedSimulator } from "./services/simulator.js";
import { MatchWsHub } from "./ws/hub.js";

async function main() {
  await runMigrations();

  const llm = createLLMProvider();
  const app = createApp(llm);
  const server = http.createServer(app);

  const hub = new MatchWsHub(server, {
    onBallObserved: (ball, subscriberCount) => {
      scheduleBallCommentary(ball, subscriberCount, llm);
      if (ball.isWicket) scheduleWicketPush(ball);
    },
  });

  await hub.ensureSubscribed("demo");

  const embeddedSim = config.runSimulator
    ? startEmbeddedSimulator(config.simulatorMatchId, config.simulatorIntervalMs)
    : null;

  server.listen(config.port, () => {
    logger.info(
      {
        port: config.port,
        instanceId: config.instanceId,
        llmProvider: llm.name,
        runSimulator: config.runSimulator,
      },
      "Krikbuzz Live server started",
    );
  });

  const shutdown = async () => {
    logger.info("Shutting down server...");
    if (embeddedSim) await embeddedSim.stop();
    hub.close();
    server.close();
    await redisSub.quit();
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
