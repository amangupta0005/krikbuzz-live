import {
  isLegalDelivery,
  scorePrediction,
  type BallEvent,
  type ExtrasType,
  type LeaderboardEntry,
  type PredictionBucket,
} from "@krikbuzz/shared";
import { pool } from "./pool.js";

export interface DbBallRow {
  match_id: string;
  seq: number;
  innings: number;
  over_number: number;
  ball_in_over: number;
  runs_bat: number;
  extras_type: ExtrasType | null;
  extras_runs: number;
  is_legal: boolean;
  is_wicket: boolean;
  wicket_kind: string | null;
  batter: string;
  bowler: string;
  commentary: string | null;
  created_at: Date;
  published_at: Date | null;
}

export function rowToBallEvent(row: DbBallRow): BallEvent {
  return {
    type: "ball",
    matchId: row.match_id,
    seq: row.seq,
    innings: row.innings,
    over: row.over_number,
    ballInOver: row.ball_in_over,
    runsBat: row.runs_bat,
    extrasType: row.extras_type,
    extrasRuns: row.extras_runs,
    isLegal: row.is_legal,
    isWicket: row.is_wicket,
    wicketKind: row.wicket_kind,
    batter: row.batter,
    bowler: row.bowler,
    commentary: row.commentary,
    emittedAt: (row.published_at ?? row.created_at).toISOString(),
  };
}

export async function getBallsSince(matchId: string, sinceSeq: number): Promise<BallEvent[]> {
  const result = await pool.query<DbBallRow>(
    `SELECT match_id, seq, innings, over_number, ball_in_over, runs_bat, extras_type, extras_runs,
            is_legal, is_wicket, wicket_kind, batter, bowler, commentary, created_at, published_at
     FROM balls
     WHERE match_id = $1 AND seq > $2
     ORDER BY seq ASC`,
    [matchId, sinceSeq],
  );
  return result.rows.map(rowToBallEvent);
}

export async function getBallsRange(
  matchId: string,
  afterSeq: number,
  beforeSeqExclusive: number,
): Promise<BallEvent[]> {
  const result = await pool.query<DbBallRow>(
    `SELECT match_id, seq, innings, over_number, ball_in_over, runs_bat, extras_type, extras_runs,
            is_legal, is_wicket, wicket_kind, batter, bowler, commentary, created_at, published_at
     FROM balls
     WHERE match_id = $1 AND seq > $2 AND seq < $3
     ORDER BY seq ASC`,
    [matchId, afterSeq, beforeSeqExclusive],
  );
  return result.rows.map(rowToBallEvent);
}

export async function getAllBallsForMatch(matchId: string): Promise<BallEvent[]> {
  return getBallsSince(matchId, 0);
}

export async function updateBallCommentary(
  matchId: string,
  seq: number,
  commentary: string,
): Promise<void> {
  await pool.query(
    `UPDATE balls SET commentary = $3 WHERE match_id = $1 AND seq = $2`,
    [matchId, seq, commentary],
  );
}

export interface InsertBallInput {
  matchId: string;
  runsBat: number;
  extrasType: ExtrasType | null;
  extrasRuns: number;
  isWicket: boolean;
  wicketKind: string | null;
  batter: string;
  bowler: string;
}

/**
 * Inserts the next monotonic ball for a match inside a transaction.
 * Computes seq, innings, over_number, and ball_in_over from DB state.
 * Also idempotently scores predictions when an over reaches 6 legal balls.
 */
export async function insertNextBall(input: InsertBallInput): Promise<{
  ball: BallEvent;
  scoredOver: { innings: number; over: number; actualRuns: number } | null;
}> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Serialize ball insertion per match using an advisory xact lock
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [input.matchId]);

    const lastRes = await client.query<{
      seq: number;
      innings: number;
      over_number: number;
    }>(
      `SELECT seq, innings, over_number
       FROM balls
       WHERE match_id = $1
       ORDER BY seq DESC
       LIMIT 1`,
      [input.matchId],
    );

    const last = lastRes.rows[0];
    const nextSeq = last ? last.seq + 1 : 1;
    let innings = last ? last.innings : 1;
    let overNumber = last ? last.over_number : 0;

    if (last) {
      const overStats = await client.query<{
        legal_balls: string;
        wickets: string;
        total_balls: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE is_legal) AS legal_balls,
           COUNT(*) FILTER (WHERE is_wicket) AS wickets,
           COUNT(*) AS total_balls
         FROM balls
         WHERE match_id = $1 AND innings = $2 AND over_number = $3`,
        [input.matchId, innings, overNumber],
      );
      const legalInOver = Number.parseInt(overStats.rows[0]?.legal_balls ?? "0", 10);
      if (legalInOver >= 6) {
        overNumber += 1;
      }

      // After 20 overs or 10 wickets in the current innings, advance innings (never reset!)
      const innStats = await client.query<{ legal_balls: string; wickets: string }>(
        `SELECT
           COUNT(*) FILTER (WHERE is_legal) AS legal_balls,
           COUNT(*) FILTER (WHERE is_wicket) AS wickets
         FROM balls
         WHERE match_id = $1 AND innings = $2`,
        [input.matchId, innings],
      );
      const innLegal = Number.parseInt(innStats.rows[0]?.legal_balls ?? "0", 10);
      const innWickets = Number.parseInt(innStats.rows[0]?.wickets ?? "0", 10);
      if (innLegal >= 120 || innWickets >= 10) {
        innings += 1;
        overNumber = 0;
      }
    }

    const ballCountRes = await client.query<{ legal_balls: string }>(
      `SELECT COUNT(*) FILTER (WHERE is_legal) AS legal_balls
       FROM balls
       WHERE match_id = $1 AND innings = $2 AND over_number = $3`,
      [input.matchId, innings, overNumber],
    );
    const legalBefore = Number.parseInt(ballCountRes.rows[0]?.legal_balls ?? "0", 10);
    const isLegal = isLegalDelivery(input.extrasType);
    const ballInOver = legalBefore + 1;

    const insertRes = await client.query<DbBallRow>(
      `INSERT INTO balls (
         match_id, seq, innings, over_number, ball_in_over,
         runs_bat, extras_type, extras_runs, is_legal, is_wicket, wicket_kind,
         batter, bowler, published_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now())
       RETURNING match_id, seq, innings, over_number, ball_in_over, runs_bat, extras_type, extras_runs,
                 is_legal, is_wicket, wicket_kind, batter, bowler, commentary, created_at, published_at`,
      [
        input.matchId,
        nextSeq,
        innings,
        overNumber,
        ballInOver,
        input.runsBat,
        input.extrasType,
        input.extrasRuns,
        isLegal,
        input.isWicket,
        input.wicketKind,
        input.batter,
        input.bowler,
      ],
    );

    const row = insertRes.rows[0];
    if (!row) {
      throw new Error("Failed to insert ball row");
    }

    let scoredOver: { innings: number; over: number; actualRuns: number } | null = null;
    const legalAfter = legalBefore + (isLegal ? 1 : 0);

    if (legalAfter >= 6) {
      const runsRes = await client.query<{ total_runs: string }>(
        `SELECT COALESCE(SUM(runs_bat + extras_runs), 0) AS total_runs
         FROM balls
         WHERE match_id = $1 AND innings = $2 AND over_number = $3`,
        [input.matchId, innings, overNumber],
      );
      const actualRuns = Number.parseInt(runsRes.rows[0]?.total_runs ?? "0", 10);
      await scoreOverPredictionsWithClient(client, input.matchId, innings, overNumber, actualRuns);
      scoredOver = { innings, over: overNumber, actualRuns };
    }

    await client.query("COMMIT");
    return { ball: rowToBallEvent(row), scoredOver };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function scoreOverPredictionsWithClient(
  client: { query: typeof pool.query },
  matchId: string,
  innings: number,
  overNumber: number,
  actualRuns: number,
): Promise<number> {
  const unscored = await client.query<{ id: string; bucket: PredictionBucket }>(
    `SELECT id, bucket
     FROM predictions
     WHERE match_id = $1 AND innings = $2 AND over_number = $3 AND scored_at IS NULL
     FOR UPDATE`,
    [matchId, innings, overNumber],
  );

  for (const pred of unscored.rows) {
    const pts = scorePrediction(pred.bucket, actualRuns);
    await client.query(
      `UPDATE predictions
       SET points = $2, actual_runs = $3, scored_at = now()
       WHERE id = $1 AND scored_at IS NULL`,
      [pred.id, pts, actualRuns],
    );
  }
  return unscored.rows.length;
}

export async function getLeaderboard(matchId: string): Promise<LeaderboardEntry[]> {
  const res = await pool.query<{
    user_id: string;
    name: string;
    points: string;
    exact_count: string;
    adjacent_count: string;
    total_predictions: string;
  }>(
    `SELECT
       p.user_id,
       u.name,
       COALESCE(SUM(p.points), 0) AS points,
       COUNT(*) FILTER (WHERE p.points = 10) AS exact_count,
       COUNT(*) FILTER (WHERE p.points = 3) AS adjacent_count,
       COUNT(*) AS total_predictions
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
     GROUP BY p.user_id, u.name
     ORDER BY points DESC, exact_count DESC, u.name ASC
     LIMIT 50`,
    [matchId],
  );

  return res.rows.map((r) => ({
    userId: r.user_id,
    name: r.name,
    points: Number.parseInt(r.points, 10),
    exactCount: Number.parseInt(r.exact_count, 10),
    adjacentCount: Number.parseInt(r.adjacent_count, 10),
    totalPredictions: Number.parseInt(r.total_predictions, 10),
  }));
}
