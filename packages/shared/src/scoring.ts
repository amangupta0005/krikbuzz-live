import type { ExtrasType, PredictionBucket } from "./schemas.js";

export interface ScoringBall {
  seq: number;
  innings: number;
  over: number;
  runsBat: number;
  extrasType: ExtrasType | null;
  extrasRuns: number;
  isLegal?: boolean;
  isWicket: boolean;
  wicketKind?: string | null;
  batter?: string;
  bowler?: string;
}

export interface OverSummary {
  innings: number;
  over: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  complete: boolean;
  bucket: PredictionBucket;
}

export interface InningsState {
  innings: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  extras: number;
  fours: number;
  sixes: number;
  currentOver: number;
  nextUnstartedOver: number;
  oversByNumber: Record<number, OverSummary>;
}

export interface DerivedMatchState {
  lastSeq: number;
  currentInnings: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  extras: number;
  fours: number;
  sixes: number;
  currentOver: number;
  nextUnstartedOver: number;
  inningsMap: Record<number, InningsState>;
}

export function isLegalDelivery(extrasType: ExtrasType | null): boolean {
  return extrasType !== "wide" && extrasType !== "no_ball";
}

export function ballTotalRuns(ball: Pick<ScoringBall, "runsBat" | "extrasRuns">): number {
  return ball.runsBat + ball.extrasRuns;
}

export function formatOvers(legalBalls: number): string {
  const completedOvers = Math.floor(legalBalls / 6);
  const ballsInCurrent = legalBalls % 6;
  return `${completedOvers}.${ballsInCurrent}`;
}

export function computeRunRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  const oversDecimal = legalBalls / 6;
  return Number((runs / oversDecimal).toFixed(2));
}

export function getBucket(runs: number): PredictionBucket {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

const BUCKET_ORDER: Record<PredictionBucket, number> = {
  "0-5": 0,
  "6-10": 1,
  "11+": 2,
};

export function scorePrediction(predicted: PredictionBucket, actualRuns: number): number {
  const actualBucket = getBucket(actualRuns);
  const diff = Math.abs(BUCKET_ORDER[predicted] - BUCKET_ORDER[actualBucket]);
  if (diff === 0) return 10;
  if (diff === 1) return 3;
  return 0;
}

function emptyInningsState(innings: number): InningsState {
  return {
    innings,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: "0.0",
    runRate: 0,
    extras: 0,
    fours: 0,
    sixes: 0,
    currentOver: 0,
    nextUnstartedOver: 0,
    oversByNumber: {},
  };
}

/**
 * Single pure function deriving score, overs, wickets, run rate, and per-over state.
 * Wides and no-balls do not increment legalBalls or advance over completion.
 */
export function deriveMatchState(balls: readonly ScoringBall[]): DerivedMatchState {
  if (balls.length === 0) {
    return {
      lastSeq: 0,
      currentInnings: 1,
      runs: 0,
      wickets: 0,
      legalBalls: 0,
      overs: "0.0",
      runRate: 0,
      extras: 0,
      fours: 0,
      sixes: 0,
      currentOver: 0,
      nextUnstartedOver: 0,
      inningsMap: {},
    };
  }

  const ordered = [...balls].sort((a, b) => a.seq - b.seq);
  const inningsMap: Record<number, InningsState> = {};
  let lastSeq = 0;
  let currentInnings = 1;

  for (const ball of ordered) {
    if (ball.seq > lastSeq) lastSeq = ball.seq;
    if (ball.innings > currentInnings) currentInnings = ball.innings;

    let inn = inningsMap[ball.innings];
    if (!inn) {
      inn = emptyInningsState(ball.innings);
      inningsMap[ball.innings] = inn;
    }

    const total = ballTotalRuns(ball);
    const legal = ball.isLegal ?? isLegalDelivery(ball.extrasType);

    inn.runs += total;
    inn.extras += ball.extrasRuns;
    if (ball.isWicket) inn.wickets += 1;
    if (legal) inn.legalBalls += 1;
    if (ball.runsBat === 4) inn.fours += 1;
    if (ball.runsBat === 6) inn.sixes += 1;

    let overSummary = inn.oversByNumber[ball.over];
    if (!overSummary) {
      overSummary = {
        innings: ball.innings,
        over: ball.over,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        complete: false,
        bucket: "0-5",
      };
      inn.oversByNumber[ball.over] = overSummary;
    }

    overSummary.runs += total;
    if (ball.isWicket) overSummary.wickets += 1;
    if (legal) overSummary.legalBalls += 1;
    overSummary.complete = overSummary.legalBalls >= 6;
    overSummary.bucket = getBucket(overSummary.runs);

    if (ball.over >= inn.currentOver) {
      inn.currentOver = ball.over;
      inn.nextUnstartedOver = ball.over + 1;
    }
  }

  for (const inn of Object.values(inningsMap)) {
    inn.overs = formatOvers(inn.legalBalls);
    inn.runRate = computeRunRate(inn.runs, inn.legalBalls);
  }

  const active = inningsMap[currentInnings] ?? emptyInningsState(currentInnings);

  return {
    lastSeq,
    currentInnings,
    runs: active.runs,
    wickets: active.wickets,
    legalBalls: active.legalBalls,
    overs: active.overs,
    runRate: active.runRate,
    extras: active.extras,
    fours: active.fours,
    sixes: active.sixes,
    currentOver: active.currentOver,
    nextUnstartedOver: active.nextUnstartedOver,
    inningsMap,
  };
}

export function buildBallTemplateCommentary(ball: {
  runsBat: number;
  extrasType: ExtrasType | null;
  extrasRuns: number;
  isWicket: boolean;
  wicketKind?: string | null;
  batter: string;
  bowler: string;
}): string {
  if (ball.isWicket) {
    const how = ball.wicketKind ? ` (${ball.wicketKind})` : "";
    return `WICKET! ${ball.batter} departs${how}, bowled by ${ball.bowler}.`;
  }
  if (ball.extrasType === "wide") {
    return `Wide ball from ${ball.bowler}, ${ball.extrasRuns} extra run${ball.extrasRuns === 1 ? "" : "s"}.`;
  }
  if (ball.extrasType === "no_ball") {
    return `No-ball by ${ball.bowler}! ${ball.runsBat + ball.extrasRuns} run${ball.runsBat + ball.extrasRuns === 1 ? "" : "s"} added.`;
  }
  if (ball.runsBat === 6) {
    return `SIX! ${ball.batter} launches ${ball.bowler} over the ropes.`;
  }
  if (ball.runsBat === 4) {
    return `FOUR! ${ball.batter} finds the boundary off ${ball.bowler}.`;
  }
  if (ball.runsBat === 0 && ball.extrasRuns === 0) {
    return `Dot ball. Tight delivery from ${ball.bowler} to ${ball.batter}.`;
  }
  const total = ball.runsBat + ball.extrasRuns;
  return `${ball.batter} takes ${total} run${total === 1 ? "" : "s"} off ${ball.bowler}.`;
}
