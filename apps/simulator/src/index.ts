import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
dotenv.config();
const __simDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__simDir, "../../../.env") });
import { Redis } from "ioredis";
import pg from "pg";
import pino from "pino";
import {
  isLegalDelivery,
  scorePrediction,
  type BallEvent,
  type ExtrasType,
  type LeaderboardEvent,
  type PredictionBucket,
} from "@krikbuzz/shared";

const { Pool } = pg;

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://krikbuzz:krikbuzz@localhost:5432/krikbuzz";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";
const MATCH_ID = process.env.SIMULATOR_MATCH_ID ?? "demo";
const INTERVAL_MS = Number.parseInt(process.env.SIMULATOR_INTERVAL_MS ?? "2500", 10);
const LOCK_TTL_MS = 1_800;
const LOCK_RENEW_MS = 500;
const LOCK_POLL_MS = 250;

const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: "krikbuzz-simulator", matchId: MATCH_ID },
  timestamp: pino.stdTimeFunctions.isoTime,
});

const pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
const redis = new Redis(REDIS_URL);

const LOCK_KEY = `sim:lock:${MATCH_ID}`;
const LOCK_TOKEN = crypto.randomUUID();
const CHANNEL = `match:${MATCH_ID}:events`;

const RENEW_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
else
  return 0
end
`;

const RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
else
  return 0
end
`;

const BATTERS = [
  "R. Sharma",
  "S. Gill",
  "V. Kohli",
  "S. Yadav",
  "K. Rahul",
  "H. Pandya",
  "R. Jadeja",
  "R. Ashwin",
  "J. Bumrah",
  "M. Shami",
  "M. Siraj",
];
const BOWLERS = ["M. Starc", "P. Cummins", "J. Hazlewood", "A. Zampa", "M. Marsh"];

interface CreaseBallRow {
  over_number: number;
  runs_bat: number;
  is_legal: boolean;
  is_wicket: boolean;
}

/**
 * Deterministically derives the current striker and bowler from DB balls in this innings.
 * - Same bowler bowls the entire over (alternates every over).
 * - Opening pair stays on crease; odd bat runs rotate strike; wickets bring next batter.
 * - End of over (6 legal balls) rotates strike.
 * Surviving simulator failover preserves the exact crease state with zero in-memory drift.
 */
function deriveCreaseState(
  inningsBalls: CreaseBallRow[],
  innings: number,
  currentOver: number,
): { batter: string; bowler: string } {
  let strikerIdx = 0;
  let nonStrikerIdx = 1;
  let nextBatterIdx = 2;
  let legalInOver = 0;
  let lastOver = -1;

  for (const b of inningsBalls) {
    if (b.over_number !== lastOver) {
      lastOver = b.over_number;
      legalInOver = 0;
    }

    if (b.is_wicket) {
      strikerIdx = nextBatterIdx % BATTERS.length;
      nextBatterIdx += 1;
      if (strikerIdx === nonStrikerIdx) {
        strikerIdx = nextBatterIdx % BATTERS.length;
        nextBatterIdx += 1;
      }
    } else if (b.runs_bat % 2 === 1) {
      const tmp = strikerIdx;
      strikerIdx = nonStrikerIdx;
      nonStrikerIdx = tmp;
    }

    if (b.is_legal) {
      legalInOver += 1;
      if (legalInOver === 6) {
        const tmp = strikerIdx;
        strikerIdx = nonStrikerIdx;
        nonStrikerIdx = tmp;
      }
    }
  }

  const batter = BATTERS[strikerIdx] ?? "R. Sharma";
  const bowler = BOWLERS[(innings * 3 + currentOver) % BOWLERS.length] ?? "M. Starc";
  return { batter, bowler };
}

function generateDelivery(batter: string, bowler: string) {
  const r = Math.random();
  let runsBat = 0;
  let extrasType: ExtrasType | null = null;
  let extrasRuns = 0;
  let isWicket = false;
  let wicketKind: string | null = null;

  if (r < 0.06) {
    isWicket = true;
    wicketKind = Math.random() < 0.5 ? "caught" : "bowled";
  } else if (r < 0.11) {
    extrasType = "wide";
    extrasRuns = 1;
  } else if (r < 0.14) {
    extrasType = "no_ball";
    extrasRuns = 1;
    runsBat = Math.random() < 0.5 ? 0 : 1;
  } else if (r < 0.42) {
    runsBat = 0;
  } else if (r < 0.68) {
    runsBat = 1;
  } else if (r < 0.8) {
    runsBat = 2;
  } else if (r < 0.92) {
    runsBat = 4;
  } else {
    runsBat = 6;
  }

  return {
    runsBat,
    extrasType,
    extrasRuns,
    isWicket,
    wicketKind,
    batter,
    bowler,
  };
}

async function persistAndPublishNextBall(): Promise<void> {
  const client = await pool.connect();
  let ballEvent: BallEvent;
  let scoredOver = false;

  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [MATCH_ID]);

    const lastRes = await client.query<{
      seq: number;
      innings: number;
      over_number: number;
    }>(
      `SELECT seq, innings, over_number FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1`,
      [MATCH_ID],
    );

    const last = lastRes.rows[0];
    const nextSeq = last ? last.seq + 1 : 1;
    let innings = last ? last.innings : 1;
    let overNumber = last ? last.over_number : 0;

    if (last) {
      const overStats = await client.query<{ legal_balls: string }>(
        `SELECT COUNT(*) FILTER (WHERE is_legal) AS legal_balls
         FROM balls WHERE match_id = $1 AND innings = $2 AND over_number = $3`,
        [MATCH_ID, innings, overNumber],
      );
      if (Number.parseInt(overStats.rows[0]?.legal_balls ?? "0", 10) >= 6) {
        overNumber += 1;
      }

      const innStats = await client.query<{ legal_balls: string; wickets: string }>(
        `SELECT
           COUNT(*) FILTER (WHERE is_legal) AS legal_balls,
           COUNT(*) FILTER (WHERE is_wicket) AS wickets
         FROM balls WHERE match_id = $1 AND innings = $2`,
        [MATCH_ID, innings],
      );
      const innLegal = Number.parseInt(innStats.rows[0]?.legal_balls ?? "0", 10);
      const innWickets = Number.parseInt(innStats.rows[0]?.wickets ?? "0", 10);
      // Loop forever: advance innings instead of resetting seq or innings
      if (innLegal >= 120 || innWickets >= 10) {
        innings += 1;
        overNumber = 0;
      }
    }

    const beforeRes = await client.query<{ legal_balls: string }>(
      `SELECT COUNT(*) FILTER (WHERE is_legal) AS legal_balls
       FROM balls WHERE match_id = $1 AND innings = $2 AND over_number = $3`,
      [MATCH_ID, innings, overNumber],
    );
    const legalBefore = Number.parseInt(beforeRes.rows[0]?.legal_balls ?? "0", 10);
    const innBallsRes = await client.query<CreaseBallRow>(
      `SELECT over_number, runs_bat, is_legal, is_wicket
       FROM balls WHERE match_id = $1 AND innings = $2
       ORDER BY seq ASC`,
      [MATCH_ID, innings],
    );
    const { batter, bowler } = deriveCreaseState(innBallsRes.rows, innings, overNumber);
    const d = generateDelivery(batter, bowler);
    const isLegal = isLegalDelivery(d.extrasType);
    const ballInOver = legalBefore + 1;

    const ins = await client.query<{
      seq: number;
      created_at: Date;
      published_at: Date;
    }>(
      `INSERT INTO balls (
         match_id, seq, innings, over_number, ball_in_over,
         runs_bat, extras_type, extras_runs, is_legal, is_wicket, wicket_kind,
         batter, bowler, published_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())
       RETURNING seq, created_at, published_at`,
      [
        MATCH_ID,
        nextSeq,
        innings,
        overNumber,
        ballInOver,
        d.runsBat,
        d.extrasType,
        d.extrasRuns,
        isLegal,
        d.isWicket,
        d.wicketKind,
        d.batter,
        d.bowler,
      ],
    );

    const row = ins.rows[0]!;
    if (legalBefore + (isLegal ? 1 : 0) >= 6) {
      const runsRes = await client.query<{ total_runs: string }>(
        `SELECT COALESCE(SUM(runs_bat + extras_runs), 0) AS total_runs
         FROM balls WHERE match_id = $1 AND innings = $2 AND over_number = $3`,
        [MATCH_ID, innings, overNumber],
      );
      const actualRuns = Number.parseInt(runsRes.rows[0]?.total_runs ?? "0", 10);
      const unscored = await client.query<{ id: string; bucket: PredictionBucket }>(
        `SELECT id, bucket FROM predictions
         WHERE match_id = $1 AND innings = $2 AND over_number = $3 AND scored_at IS NULL
         FOR UPDATE`,
        [MATCH_ID, innings, overNumber],
      );
      for (const pred of unscored.rows) {
        const pts = scorePrediction(pred.bucket, actualRuns);
        await client.query(
          `UPDATE predictions SET points = $2, actual_runs = $3, scored_at = now()
           WHERE id = $1 AND scored_at IS NULL`,
          [pred.id, pts, actualRuns],
        );
      }
      scoredOver = unscored.rows.length > 0;
    }

    await client.query("COMMIT");

    ballEvent = {
      type: "ball",
      matchId: MATCH_ID,
      seq: row.seq,
      innings,
      over: overNumber,
      ballInOver,
      runsBat: d.runsBat,
      extrasType: d.extrasType,
      extrasRuns: d.extrasRuns,
      isLegal,
      isWicket: d.isWicket,
      wicketKind: d.wicketKind,
      batter: d.batter,
      bowler: d.bowler,
      emittedAt: row.published_at.toISOString(),
    };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  // Publish ONLY after Postgres commit succeeded
  await redis.publish(CHANNEL, JSON.stringify(ballEvent));
  logger.info(
    { seq: ballEvent.seq, innings: ballEvent.innings, over: ballEvent.over, runsBat: ballEvent.runsBat, extrasType: ballEvent.extrasType, isWicket: ballEvent.isWicket },
    "Simulated ball published",
  );

  if (scoredOver) {
    const lbRes = await pool.query<{
      user_id: string;
      name: string;
      points: string;
      exact_count: string;
      adjacent_count: string;
      total_predictions: string;
    }>(
      `SELECT p.user_id, u.name,
              COALESCE(SUM(p.points), 0) AS points,
              COUNT(*) FILTER (WHERE p.points = 10) AS exact_count,
              COUNT(*) FILTER (WHERE p.points = 3) AS adjacent_count,
              COUNT(*) AS total_predictions
       FROM predictions p JOIN users u ON u.id = p.user_id
       WHERE p.match_id = $1
       GROUP BY p.user_id, u.name
       ORDER BY points DESC, exact_count DESC, u.name ASC
       LIMIT 50`,
      [MATCH_ID],
    );
    const lbEvent: LeaderboardEvent = {
      type: "leaderboard",
      matchId: MATCH_ID,
      entries: lbRes.rows.map((r) => ({
        userId: r.user_id,
        name: r.name,
        points: Number.parseInt(r.points, 10),
        exactCount: Number.parseInt(r.exact_count, 10),
        adjacentCount: Number.parseInt(r.adjacent_count, 10),
        totalPredictions: Number.parseInt(r.total_predictions, 10),
      })),
    };
    await redis.publish(CHANNEL, JSON.stringify(lbEvent));
  }
}

async function tryAcquireLock(): Promise<boolean> {
  const result = await redis.set(LOCK_KEY, LOCK_TOKEN, "PX", LOCK_TTL_MS, "NX");
  return result === "OK";
}

async function main() {
  let hasLock = false;
  let renewTimer: NodeJS.Timeout | null = null;
  let tickTimer: NodeJS.Timeout | null = null;
  let stopping = false;

  const ensureLockLoop = async () => {
    while (!stopping) {
      if (!hasLock) {
        hasLock = await tryAcquireLock();
        if (hasLock) {
          logger.info({ lockKey: LOCK_KEY, ttlMs: LOCK_TTL_MS }, "Acquired simulator Redis lock");
          renewTimer = setInterval(() => {
            void redis
              .eval(RENEW_LUA, 1, LOCK_KEY, LOCK_TOKEN, String(LOCK_TTL_MS))
              .then((res) => {
                if (res !== 1) {
                  logger.warn("Lost simulator Redis lock");
                  hasLock = false;
                  if (renewTimer) clearInterval(renewTimer);
                  if (tickTimer) clearInterval(tickTimer);
                }
              })
              .catch((err) => logger.error({ err }, "Lock renew error"));
          }, LOCK_RENEW_MS);

          // On takeover, immediately fire a ball if the previous ball is stale (>= INTERVAL_MS - 300ms)
          // so the inter-ball failover gap stays under 3s.
          try {
            const lastBallRes = await pool.query<{ published_at: Date }>(
              `SELECT published_at FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1`,
              [MATCH_ID],
            );
            const lastPublished = lastBallRes.rows[0]?.published_at?.getTime() ?? 0;
            const elapsed = Date.now() - lastPublished;
            if (elapsed >= INTERVAL_MS - 300) {
              await persistAndPublishNextBall();
            }
          } catch (err) {
            logger.error({ err }, "Immediate takeover ball failed");
          }

          tickTimer = setInterval(() => {
            if (!hasLock || stopping) return;
            void persistAndPublishNextBall().catch((err) =>
              logger.error({ err }, "Failed to simulate ball"),
            );
          }, INTERVAL_MS);
        }
      }
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
    }
  };

  const shutdown = async () => {
    stopping = true;
    if (renewTimer) clearInterval(renewTimer);
    if (tickTimer) clearInterval(tickTimer);
    if (hasLock) {
      await redis.eval(RELEASE_LUA, 1, LOCK_KEY, LOCK_TOKEN).catch(() => undefined);
    }
    await redis.quit();
    await pool.end();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  logger.info({ intervalMs: INTERVAL_MS }, "Simulator started; contending for Redis lock");
  await ensureLockLoop();
}

main().catch((err) => {
  logger.error({ err }, "Fatal simulator error");
  process.exit(1);
});
