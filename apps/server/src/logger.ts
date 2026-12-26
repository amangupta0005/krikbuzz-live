import pino from "pino";
import { config } from "./config.js";

export const logger = pino({
  level: config.logLevel,
  base: { service: "krikbuzz-server", instanceId: config.instanceId },
  timestamp: pino.stdTimeFunctions.isoTime,
});
