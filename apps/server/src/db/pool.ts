import pg from "pg";
import { config } from "../config.js";

const { Pool } = pg;

const needsTls =
  config.databaseUrl.includes("sslmode=require") ||
  config.databaseUrl.includes("aivencloud.com");

const normalizedUrl = needsTls
  ? config.databaseUrl.replace(/([?&])sslmode=[^&]*(&?)/, (_m, sep, tail) =>
      tail ? sep : "",
    )
  : config.databaseUrl;

export const pool = new Pool({
  connectionString: normalizedUrl,
  ...(needsTls ? { ssl: { rejectUnauthorized: false } } : {}),
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});
