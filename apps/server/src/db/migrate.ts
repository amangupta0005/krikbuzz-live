import crypto from "node:crypto";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { pool } from "./pool.js";

const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS matches (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  team_a      TEXT NOT NULL,
  team_b      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('upcoming', 'live', 'completed')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS balls (
  id             BIGSERIAL PRIMARY KEY,
  match_id       TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq            INTEGER NOT NULL CHECK (seq > 0),
  innings        INTEGER NOT NULL CHECK (innings > 0),
  over_number    INTEGER NOT NULL CHECK (over_number >= 0),
  ball_in_over   INTEGER NOT NULL CHECK (ball_in_over >= 1),
  runs_bat       INTEGER NOT NULL DEFAULT 0 CHECK (runs_bat >= 0),
  extras_type    TEXT CHECK (extras_type IN ('wide', 'no_ball', 'bye', 'leg_bye')),
  extras_runs    INTEGER NOT NULL DEFAULT 0 CHECK (extras_runs >= 0),
  is_legal       BOOLEAN NOT NULL,
  is_wicket      BOOLEAN NOT NULL DEFAULT false,
  wicket_kind    TEXT,
  batter         TEXT NOT NULL,
  bowler         TEXT NOT NULL,
  commentary     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at   TIMESTAMPTZ,
  CONSTRAINT uq_balls_match_seq UNIQUE (match_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_balls_match_innings_over
  ON balls (match_id, innings, over_number);

CREATE TABLE IF NOT EXISTS predictions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id    TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  innings     INTEGER NOT NULL CHECK (innings > 0),
  over_number INTEGER NOT NULL CHECK (over_number >= 0),
  bucket      TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points      INTEGER,
  actual_runs INTEGER,
  scored_at   TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_predictions_user_over UNIQUE (user_id, match_id, innings, over_number)
);

CREATE INDEX IF NOT EXISTS idx_predictions_match_unscored
  ON predictions (match_id, innings, over_number)
  WHERE scored_at IS NULL;

CREATE TABLE IF NOT EXISTS chat_messages (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id          TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name         TEXT NOT NULL,
  text              TEXT NOT NULL,
  moderation_status TEXT NOT NULL CHECK (moderation_status IN ('approved', 'fallback_approved')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_match_created
  ON chat_messages (match_id, created_at DESC);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id   TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

function hashPasswordSync(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

export async function runMigrations(): Promise<void> {
  await pool.query(SCHEMA_SQL);

  // Seed default demo match
  await pool.query(
    `INSERT INTO matches (id, title, team_a, team_b, status)
     VALUES ('demo', 'India vs Australia — Live Demo', 'IND', 'AUS', 'live')
     ON CONFLICT (id) DO NOTHING`,
  );

  // Seed admin user from env vars
  const adminHash = hashPasswordSync(config.adminPassword);
  await pool.query(
    `INSERT INTO users (email, name, password_hash, role)
     VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (email) DO UPDATE SET role = 'admin', name = EXCLUDED.name`,
    [config.adminEmail, config.adminName, adminHash],
  );

  logger.info({ adminEmail: config.adminEmail }, "Migrations and seed complete");
}

// Allow running directly via `npm run migrate --workspace=apps/server`
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("migrate.js")) {
  runMigrations()
    .then(async () => {
      await pool.end();
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error({ err }, "Migration failed");
      await pool.end();
      process.exit(1);
    });
}
