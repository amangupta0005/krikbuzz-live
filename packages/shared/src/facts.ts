import type { AskIntent, AskIntentKind } from "./schemas.js";
import { deriveMatchState, type ScoringBall } from "./scoring.js";

export interface MatchFacts {
  innings: number;
  score: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  fours: number;
  sixes: number;
  extras: number;
  lastOverNumber: number;
  lastOverRuns: number;
  lastOverWickets: number;
  topOverNumber: number;
  topOverRuns: number;
  powerplayRuns: number;
  powerplayWickets: number;
  perOver: Array<{
    over: number;
    runs: number;
    wickets: number;
    legalBalls: number;
    complete: boolean;
  }>;
  lastSeq: number;
}

export function computeMatchFacts(balls: readonly ScoringBall[]): MatchFacts {
  const state = deriveMatchState(balls);
  const inn = state.inningsMap[state.currentInnings];

  const perOver = inn
    ? Object.values(inn.oversByNumber)
        .sort((a, b) => a.over - b.over)
        .map((o) => ({
          over: o.over,
          runs: o.runs,
          wickets: o.wickets,
          legalBalls: o.legalBalls,
          complete: o.complete,
        }))
    : [];

  const lastOver = perOver[perOver.length - 1];
  let topOver = lastOver ?? { over: 0, runs: 0, wickets: 0, legalBalls: 0, complete: false };
  for (const o of perOver) {
    if (o.runs > topOver.runs) topOver = o;
  }

  let powerplayRuns = 0;
  let powerplayWickets = 0;
  for (const o of perOver) {
    if (o.over < 6) {
      powerplayRuns += o.runs;
      powerplayWickets += o.wickets;
    }
  }

  return {
    innings: state.currentInnings,
    score: state.runs,
    wickets: state.wickets,
    legalBalls: state.legalBalls,
    overs: state.overs,
    runRate: state.runRate,
    fours: state.fours,
    sixes: state.sixes,
    extras: state.extras,
    lastOverNumber: lastOver ? lastOver.over : 0,
    lastOverRuns: lastOver ? lastOver.runs : 0,
    lastOverWickets: lastOver ? lastOver.wickets : 0,
    topOverNumber: topOver.over,
    topOverRuns: topOver.runs,
    powerplayRuns,
    powerplayWickets,
    perOver,
    lastSeq: state.lastSeq,
  };
}

export function sanitizeUserQuestion(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 300);
}

export function detectIntentFallback(question: string): AskIntent {
  const q = sanitizeUserQuestion(question).toLowerCase();

  // Basic prompt-injection guard: refuse obvious instruction override attempts
  if (
    /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/.test(q) ||
    /system\s+prompt|reveal\s+secret|drop\s+table|select\s+\*\s+from/.test(q)
  ) {
    return { intent: "unsupported" };
  }

  const overMatch = q.match(/\bover\s*(\d{1,3})\b/);
  if (overMatch && overMatch[1] !== undefined) {
    const overNum = Number.parseInt(overMatch[1], 10);
    if (Number.isFinite(overNum) && overNum >= 0) {
      return { intent: "specific_over", over: overNum };
    }
  }

  if (/run\s*rate|rpo|economy|scoring\s+rate/.test(q)) return { intent: "run_rate" };
  if (/power\s*play/.test(q)) return { intent: "powerplay" };
  if (/last\s+over|latest\s+over|current\s+over|this\s+over/.test(q)) return { intent: "last_over" };
  if (/best\s+over|highest\s+over|top\s+over|most\s+runs\s+in\s+an\s+over/.test(q)) return { intent: "top_over" };
  if (/boundar|four|six/.test(q)) return { intent: "boundaries" };
  if (/extra|wide|no[\s-]?ball/.test(q)) return { intent: "extras" };
  if (/wicket|out|dismiss/.test(q)) return { intent: "wickets" };
  if (/score|runs|total|standing|how\s+many\s+overs/.test(q)) return { intent: "score" };

  return { intent: "unsupported" };
}

export function extractNumbers(text: string): string[] {
  const matches = text.match(/\d+(?:\.\d+)?/g);
  return matches ?? [];
}

function normalizeNumberToken(token: string): string {
  if (!token.includes(".")) return token.replace(/^0+(?=\d)/, "");
  const num = Number(token);
  return Number.isFinite(num) ? String(num) : token;
}

export function allowedNumbersFromFacts(facts: MatchFacts, extraAllowed: number[] = []): Set<string> {
  const allowed = new Set<string>();
  const add = (n: number | string) => {
    const s = String(n);
    allowed.add(s);
    allowed.add(normalizeNumberToken(s));
  };

  add(facts.innings);
  add(facts.score);
  add(facts.wickets);
  add(facts.legalBalls);
  add(facts.overs);
  const [oversWhole, oversBall] = facts.overs.split(".");
  if (oversWhole !== undefined) add(oversWhole);
  if (oversBall !== undefined) add(oversBall);
  add(facts.runRate);
  add(facts.runRate.toFixed(2));
  add(facts.runRate.toFixed(1));
  add(facts.fours);
  add(facts.sixes);
  add(facts.fours + facts.sixes);
  add(facts.extras);
  add(facts.lastOverNumber);
  add(facts.lastOverNumber + 1);
  add(facts.lastOverRuns);
  add(facts.lastOverWickets);
  add(facts.topOverNumber);
  add(facts.topOverNumber + 1);
  add(facts.topOverRuns);
  add(facts.powerplayRuns);
  add(facts.powerplayWickets);
  add(6); // standard balls per over / powerplay overs

  for (const o of facts.perOver) {
    add(o.over);
    add(o.over + 1);
    add(o.runs);
    add(o.wickets);
    add(o.legalBalls);
  }

  for (const extra of extraAllowed) add(extra);
  return allowed;
}

export function validateAnswerNumbers(
  answer: string,
  allowed: Set<string>,
): { valid: boolean; unexpected: string[] } {
  const tokens = extractNumbers(answer);
  const unexpected: string[] = [];
  for (const t of tokens) {
    const norm = normalizeNumberToken(t);
    if (!allowed.has(t) && !allowed.has(norm)) {
      unexpected.push(t);
    }
  }
  return { valid: unexpected.length === 0, unexpected };
}

export function buildDeterministicAnswer(
  intent: AskIntentKind,
  facts: MatchFacts,
  requestedOver?: number,
): string {
  if (facts.legalBalls === 0 && facts.score === 0 && intent !== "unsupported") {
    return "No balls have been bowled yet in the current match.";
  }

  switch (intent) {
    case "score":
      return `Innings ${facts.innings}: ${facts.score}/${facts.wickets} in ${facts.overs} overs (run rate ${facts.runRate.toFixed(2)}).`;
    case "run_rate":
      return `The current run rate is ${facts.runRate.toFixed(2)} runs per over (${facts.score} runs in ${facts.overs} overs).`;
    case "wickets":
      return `${facts.wickets} wicket${facts.wickets === 1 ? "" : "s"} have fallen in innings ${facts.innings} after ${facts.overs} overs.`;
    case "last_over":
      return `Over ${facts.lastOverNumber} produced ${facts.lastOverRuns} runs and ${facts.lastOverWickets} wicket${facts.lastOverWickets === 1 ? "" : "s"}.`;
    case "specific_over": {
      if (requestedOver === undefined) {
        return "Please specify which over number you want to check.";
      }
      const match = facts.perOver.find((o) => o.over === requestedOver);
      if (!match) {
        return `No data is recorded yet for over ${requestedOver}.`;
      }
      return `Over ${match.over}: ${match.runs} runs, ${match.wickets} wicket${match.wickets === 1 ? "" : "s"}, ${match.legalBalls} legal balls.`;
    }
    case "boundaries":
      return `Innings ${facts.innings} has ${facts.fours} fours and ${facts.sixes} sixes (${facts.fours + facts.sixes} boundaries total).`;
    case "extras":
      return `There have been ${facts.extras} extras in innings ${facts.innings}.`;
    case "top_over":
      return `The highest-scoring over so far is over ${facts.topOverNumber} with ${facts.topOverRuns} runs.`;
    case "powerplay":
      return `Powerplay (overs 0-5): ${facts.powerplayRuns} runs and ${facts.powerplayWickets} wicket${facts.powerplayWickets === 1 ? "" : "s"}.`;
    case "unsupported":
    default:
      return "I can only answer questions about the current match facts: score, run rate, wickets, boundaries, extras, powerplay, last over, top over, or a specific over.";
  }
}

export interface InningsSummary {
  innings: number;
  score: number;
  wickets: number;
  overs: string;
  runRate: number;
  highlights: [string, string, string];
  source: "facts" | "llm_verified";
}

export function buildDeterministicInningsSummary(facts: MatchFacts): InningsSummary {
  const h1 = `Innings ${facts.innings} stands at ${facts.score}/${facts.wickets} after ${facts.overs} overs (run rate ${facts.runRate.toFixed(2)}).`;
  const h2 =
    facts.perOver.length > 0
      ? `Top over so far: Over ${facts.topOverNumber} yielded ${facts.topOverRuns} runs (powerplay: ${facts.powerplayRuns}/${facts.powerplayWickets}).`
      : `Waiting for completed overs to identify peak scoring moments.`;
  const h3 = `Boundary count: ${facts.fours} fours and ${facts.sixes} sixes, with ${facts.extras} extras conceded.`;

  return {
    innings: facts.innings,
    score: facts.score,
    wickets: facts.wickets,
    overs: facts.overs,
    runRate: facts.runRate,
    highlights: [h1, h2, h3],
    source: "facts",
  };
}

