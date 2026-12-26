import { describe, expect, it } from "vitest";
import {
  buildBallTemplateCommentary,
  deriveMatchState,
  formatOvers,
  getBucket,
  isLegalDelivery,
  scorePrediction,
  type ScoringBall,
} from "./scoring.js";

const mkBall = (overrides: Partial<ScoringBall> & { seq: number }): ScoringBall => ({
  innings: 1,
  over: 0,
  runsBat: 0,
  extrasType: null,
  extrasRuns: 0,
  isWicket: false,
  batter: "R. Sharma",
  bowler: "M. Starc",
  ...overrides,
});

describe("deriveMatchState", () => {
  it("handles empty ball list", () => {
    const state = deriveMatchState([]);
    expect(state.runs).toBe(0);
    expect(state.wickets).toBe(0);
    expect(state.overs).toBe("0.0");
    expect(state.runRate).toBe(0);
    expect(state.nextUnstartedOver).toBe(0);
    expect(state.lastSeq).toBe(0);
  });

  it("does not count wides and no-balls as legal deliveries", () => {
    expect(isLegalDelivery("wide")).toBe(false);
    expect(isLegalDelivery("no_ball")).toBe(false);
    expect(isLegalDelivery("bye")).toBe(true);
    expect(isLegalDelivery("leg_bye")).toBe(true);
    expect(isLegalDelivery(null)).toBe(true);

    const balls: ScoringBall[] = [
      mkBall({ seq: 1, runsBat: 4 }),
      mkBall({ seq: 2, extrasType: "wide", extrasRuns: 1 }),
      mkBall({ seq: 3, runsBat: 2, extrasType: "no_ball", extrasRuns: 1 }),
      mkBall({ seq: 4, runsBat: 1, isWicket: true, wicketKind: "run_out" }),
      mkBall({ seq: 5, extrasType: "bye", extrasRuns: 2 }),
    ];

    const state = deriveMatchState(balls);
    // runs: 4 + 1 + (2+1) + 1 + 2 = 11
    expect(state.runs).toBe(11);
    expect(state.wickets).toBe(1);
    // legal balls: seq 1, 4, 5 = 3
    expect(state.legalBalls).toBe(3);
    expect(state.overs).toBe("0.3");
    // runRate: 11 / 0.5 = 22.00
    expect(state.runRate).toBe(22);
    expect(state.extras).toBe(4);
    expect(state.fours).toBe(1);
    expect(state.sixes).toBe(0);
    expect(state.currentOver).toBe(0);
    expect(state.nextUnstartedOver).toBe(1);
  });

  it("computes full over completion and is order-independent", () => {
    const balls: ScoringBall[] = [
      mkBall({ seq: 6, over: 0, runsBat: 6 }),
      mkBall({ seq: 2, over: 0, runsBat: 1 }),
      mkBall({ seq: 4, over: 0, runsBat: 0 }),
      mkBall({ seq: 1, over: 0, runsBat: 2 }),
      mkBall({ seq: 5, over: 0, runsBat: 0 }),
      mkBall({ seq: 3, over: 0, runsBat: 4 }),
    ];

    const state = deriveMatchState(balls);
    expect(state.runs).toBe(13);
    expect(state.overs).toBe("1.0");
    expect(state.runRate).toBe(13);
    expect(state.inningsMap[1]?.oversByNumber[0]?.complete).toBe(true);
    expect(state.inningsMap[1]?.oversByNumber[0]?.bucket).toBe("11+");
    expect(state.nextUnstartedOver).toBe(1);
  });

  it("tracks separate innings and reports latest innings as active", () => {
    const balls: ScoringBall[] = [
      mkBall({ seq: 1, innings: 1, over: 0, runsBat: 6 }),
      mkBall({ seq: 2, innings: 2, over: 0, runsBat: 4 }),
    ];
    const state = deriveMatchState(balls);
    expect(state.currentInnings).toBe(2);
    expect(state.runs).toBe(4);
    expect(state.inningsMap[1]?.runs).toBe(6);
    expect(state.inningsMap[2]?.runs).toBe(4);
  });

  it("formats overs correctly", () => {
    expect(formatOvers(0)).toBe("0.0");
    expect(formatOvers(5)).toBe("0.5");
    expect(formatOvers(6)).toBe("1.0");
    expect(formatOvers(14)).toBe("2.2");
  });
});

describe("predictions scoring", () => {
  it("buckets runs correctly", () => {
    expect(getBucket(0)).toBe("0-5");
    expect(getBucket(5)).toBe("0-5");
    expect(getBucket(6)).toBe("6-10");
    expect(getBucket(10)).toBe("6-10");
    expect(getBucket(11)).toBe("11+");
    expect(getBucket(24)).toBe("11+");
  });

  it("awards 10 exact, 3 adjacent, 0 opposite", () => {
    expect(scorePrediction("0-5", 4)).toBe(10);
    expect(scorePrediction("0-5", 8)).toBe(3);
    expect(scorePrediction("0-5", 14)).toBe(0);

    expect(scorePrediction("6-10", 7)).toBe(10);
    expect(scorePrediction("6-10", 2)).toBe(3);
    expect(scorePrediction("6-10", 15)).toBe(3);

    expect(scorePrediction("11+", 12)).toBe(10);
    expect(scorePrediction("11+", 9)).toBe(3);
    expect(scorePrediction("11+", 3)).toBe(0);
  });
});

describe("template commentary", () => {
  it("generates concise commentary for wickets, extras, and boundaries", () => {
    expect(
      buildBallTemplateCommentary({
        runsBat: 0,
        extrasType: null,
        extrasRuns: 0,
        isWicket: true,
        wicketKind: "bowled",
        batter: "A",
        bowler: "B",
      }),
    ).toContain("WICKET");

    expect(
      buildBallTemplateCommentary({
        runsBat: 0,
        extrasType: "wide",
        extrasRuns: 1,
        isWicket: false,
        batter: "A",
        bowler: "B",
      }),
    ).toContain("Wide");

    expect(
      buildBallTemplateCommentary({
        runsBat: 6,
        extrasType: null,
        extrasRuns: 0,
        isWicket: false,
        batter: "A",
        bowler: "B",
      }),
    ).toContain("SIX");
  });
});
