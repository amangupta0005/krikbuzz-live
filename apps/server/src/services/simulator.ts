import crypto from "node:crypto";
import type { ExtrasType, LeaderboardEvent } from "@krikbuzz/shared";
import { getLeaderboard, insertNextBall } from "../db/balls.js";
import { pool } from "../db/pool.js";
import { logger } from "../logger.js";
import { matchChannel, redis } from "../redis/client.js";

const LOCK_TTL_MS = 1_800;
const LOCK_RENEW_MS = 500;
const LOCK_POLL_MS = 250;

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

function deriveCreaseState(
  inningsBalls: Array<{
    over_number: number;
    runs_bat: number;
    is_legal: boolean;
    is_wicket: boolean;
  }>,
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

  return {
    batter: BATTERS[strikerIdx] ?? "R. Sharma",
    bowler: BOWLERS[(innings * 3 + currentOver) % BOWLERS.length] ?? "M. Starc",
  };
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

  return { runsBat, extrasType, extrasRuns, isWicket, wicketKind, batter, bowler };
}

export interface EmbeddedSimulatorHandle {
  stop(): Promise<void>;
}

/**
 * Starts the Redis-locked simulator inside the server process when RUN_SIMULATOR=true.
 * Multiple server instances may run this concurrently; only the lock owner publishes.
 */
export function startEmbeddedSimulator(
  matchId: string,
  intervalMs: number,
): EmbeddedSimulatorHandle {
  const lockKey = `sim:lock:${matchId}`;
  const lockToken = crypto.randomUUID();
  let hasLock = false;
  let stopping = false;
  let renewTimer: NodeJS.Timeout | null = null;
  let tickTimer: NodeJS.Timeout | null = null;

  const tick = async () => {
    const lastRes = await pool.query<{
      innings: number;
      over_number: number;
    }>(
      `SELECT innings, over_number FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1`,
      [matchId],
    );
    const last = lastRes.rows[0];
    let innings = last ? last.innings : 1;
    let overNumber = last ? last.over_number : 0;

    if (last) {
      const overStats = await pool.query<{ legal_balls: string }>(
        `SELECT COUNT(*) FILTER (WHERE is_legal) AS legal_balls
         FROM balls WHERE match_id = $1 AND innings = $2 AND over_number = $3`,
        [matchId, innings, overNumber],
      );
      if (Number.parseInt(overStats.rows[0]?.legal_balls ?? "0", 10) >= 6) {
        overNumber += 1;
      }

      const innStats = await pool.query<{ legal_balls: string; wickets: string }>(
        `SELECT
           COUNT(*) FILTER (WHERE is_legal) AS legal_balls,
           COUNT(*) FILTER (WHERE is_wicket) AS wickets
         FROM balls WHERE match_id = $1 AND innings = $2`,
        [matchId, innings],
      );
      const innLegal = Number.parseInt(innStats.rows[0]?.legal_balls ?? "0", 10);
      const innWickets = Number.parseInt(innStats.rows[0]?.wickets ?? "0", 10);
      if (innLegal >= 120 || innWickets >= 10) {
        innings += 1;
        overNumber = 0;
      }
    }

    const innBallsRes = await pool.query<{
      over_number: number;
      runs_bat: number;
      is_legal: boolean;
      is_wicket: boolean;
    }>(
      `SELECT over_number, runs_bat, is_legal, is_wicket
       FROM balls WHERE match_id = $1 AND innings = $2
       ORDER BY seq ASC`,
      [matchId, innings],
    );

    const { batter, bowler } = deriveCreaseState(innBallsRes.rows, innings, overNumber);
    const d = generateDelivery(batter, bowler);

    const { ball, scoredOver } = await insertNextBall({
      matchId,
      runsBat: d.runsBat,
      extrasType: d.extrasType,
      extrasRuns: d.extrasRuns,
      isWicket: d.isWicket,
      wicketKind: d.wicketKind,
      batter: d.batter,
      bowler: d.bowler,
    });

    const stampedBall = {
      ...ball,
      timings: {
        redisPublishAt: Date.now(),
      },
    };
    await redis.publish(matchChannel(matchId), JSON.stringify(stampedBall));
    logger.info(
      { matchId, seq: ball.seq, innings: ball.innings, over: ball.over, isWicket: ball.isWicket },
      "Embedded simulator ball published",
    );

    if (scoredOver) {
      const entries = await getLeaderboard(matchId);
      const lbEvent: LeaderboardEvent = { type: "leaderboard", matchId, entries };
      await redis.publish(matchChannel(matchId), JSON.stringify(lbEvent));
    }
  };

  const loop = async () => {
    while (!stopping) {
      if (!hasLock) {
        try {
          const ok = await redis.set(lockKey, lockToken, "PX", LOCK_TTL_MS, "NX");
          if (ok === "OK") {
            hasLock = true;
            logger.info({ lockKey, ttlMs: LOCK_TTL_MS }, "Embedded simulator acquired Redis lock");
            renewTimer = setInterval(() => {
              void redis
                .eval(RENEW_LUA, 1, lockKey, lockToken, String(LOCK_TTL_MS))
                .then((res) => {
                  if (res !== 1) {
                    logger.warn({ lockKey }, "Embedded simulator lost Redis lock");
                    hasLock = false;
                    if (renewTimer) clearInterval(renewTimer);
                    if (tickTimer) clearInterval(tickTimer);
                  }
                })
                .catch((err) => logger.error({ err }, "Embedded simulator lock renew error"));
            }, LOCK_RENEW_MS);

            // Immediate takeover ball if previous ball is stale so gap stays < 3s
            const lastBallRes = await pool.query<{ published_at: Date }>(
              `SELECT published_at FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1`,
              [matchId],
            );
            const lastPublished = lastBallRes.rows[0]?.published_at?.getTime() ?? 0;
            if (Date.now() - lastPublished >= intervalMs - 300) {
              await tick();
            }

            tickTimer = setInterval(() => {
              if (!hasLock || stopping) return;
              void tick().catch((err) => logger.error({ err }, "Embedded simulator tick error"));
            }, intervalMs);
          }
        } catch (err) {
          logger.error({ err }, "Embedded simulator lock contention error");
        }
      }
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
    }
  };

  logger.info({ matchId, intervalMs }, "RUN_SIMULATOR=true: starting embedded simulator");
  void loop();

  return {
    async stop() {
      stopping = true;
      if (renewTimer) clearInterval(renewTimer);
      if (tickTimer) clearInterval(tickTimer);
      if (hasLock) {
        await redis.eval(RELEASE_LUA, 1, lockKey, lockToken).catch(() => undefined);
      }
    },
  };
}
