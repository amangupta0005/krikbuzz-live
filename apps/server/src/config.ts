import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

// Load local .env first, then repo-root .env so npm workspace scripts always find it
dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });

export const config = {
  port: Number.parseInt(process.env.PORT ?? "4001", 10),
  instanceId: process.env.INSTANCE_ID ?? `server-${process.pid}`,
  databaseUrl:
    process.env.DATABASE_URL ?? "postgres://krikbuzz:krikbuzz@localhost:5432/krikbuzz",
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  jwtSecret: process.env.JWT_SECRET ?? "dev-only-change-me-krikbuzz-secret-key",
  corsOrigin: process.env.CORS_ORIGIN ?? "*",
  adminEmail: (process.env.ADMIN_EMAIL ?? "admin@krikbuzz.live").toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD ?? "AdminChangeMe123!",
  adminName: process.env.ADMIN_NAME ?? "Match Admin",
  wsHeartbeatIntervalMs: Number.parseInt(
    process.env.WS_HEARTBEAT_INTERVAL_MS ?? "15000",
    10,
  ),
  wsMaxBufferedBytes: Number.parseInt(
    process.env.WS_MAX_BUFFERED_BYTES ?? "262144",
    10,
  ),
  llmProvider: process.env.LLM_PROVIDER ?? "fallback",
  llmApiKey: process.env.LLM_API_KEY ?? "",
  llmModel: process.env.LLM_MODEL ?? "gpt-4o-mini",
  llmBaseUrl: process.env.LLM_BASE_URL ?? "https://api.openai.com/v1",
  llmTimeoutMs: Number.parseInt(process.env.LLM_TIMEOUT_MS ?? "4000", 10),
  logLevel: process.env.LOG_LEVEL ?? "info",
} as const;
