import {
  buildBallTemplateCommentary,
  type BallEvent,
  type CommentaryEvent,
} from "@krikbuzz/shared";
import { updateBallCommentary } from "../db/balls.js";
import type { LLMProvider } from "../llm/provider.js";
import { logger } from "../logger.js";
import { matchChannel, redis } from "../redis/client.js";

// Reserve Gemini RPM quota for moderation & Ask by capping commentary LLM calls.
const MAX_COMMENTARY_CALLS_PER_MIN = Number.parseInt(
  process.env.COMMENTARY_MAX_PER_MIN ?? "8",
  10,
);
const NORMAL_BALL_RESERVED_CAP = Math.max(1, Math.floor(MAX_COMMENTARY_CALLS_PER_MIN / 2));
const WINDOW_MS = 60_000;

const callTimestamps: number[] = [];

export function resetCommentaryBudgetForTests(): void {
  callTimestamps.length = 0;
}

export function isHighPriorityBall(ball: Pick<BallEvent, "isWicket" | "runsBat">): boolean {
  return ball.isWicket || ball.runsBat >= 4;
}

export function shouldCallLLMForCommentary(
  ball: Pick<BallEvent, "isWicket" | "runsBat">,
  now = Date.now(),
): boolean {
  while (callTimestamps.length > 0 && now - callTimestamps[0]! >= WINDOW_MS) {
    callTimestamps.shift();
  }
  const used = callTimestamps.length;
  if (used >= MAX_COMMENTARY_CALLS_PER_MIN) return false;
  if (!isHighPriorityBall(ball) && used >= NORMAL_BALL_RESERVED_CAP) return false;
  callTimestamps.push(now);
  return true;
}

/**
 * Generates one line of commentary asynchronously from ONLY the given ball's data.
 * Never blocks or delays the ball broadcast.
 * Uses deterministic templates when nobody is watching, quota is capped, 429 backoff is active, or LLM fails.
 */
export function scheduleBallCommentary(
  ball: BallEvent,
  subscriberCount: number,
  llm: LLMProvider,
): void {
  setImmediate(async () => {
    try {
      // Ensure only one server instance generates commentary for this ball
      const claimed = await redis.set(
        `commentary:claim:${ball.matchId}:${ball.seq}`,
        "1",
        "EX",
        60,
        "NX",
      );
      if (claimed !== "OK") return;

      let text: string | null = null;
      let source: "llm" | "template" = "template";

      const rateLimited = llm.isRateLimited?.() ?? false;
      if (
        subscriberCount > 0 &&
        llm.name !== "fallback" &&
        !rateLimited &&
        shouldCallLLMForCommentary(ball)
      ) {
        const llmText = await llm.complete({
          system:
            "Write ONE crisp, exciting cricket commentary sentence (max 22 words) describing ONLY the single ball provided. Do not invent match totals, history, or extra facts.",
          user: JSON.stringify({
            over: ball.over,
            ballInOver: ball.ballInOver,
            batter: ball.batter,
            bowler: ball.bowler,
            runsBat: ball.runsBat,
            extrasType: ball.extrasType,
            extrasRuns: ball.extrasRuns,
            isWicket: ball.isWicket,
            wicketKind: ball.wicketKind,
          }),
          maxTokens: 60,
          temperature: 0.4,
          timeoutMs: 3000,
          maxAttempts: 1,
        });

        if (llmText) {
          text = llmText.split("\n")[0]?.trim() ?? null;
          if (text) source = "llm";
        }
      }

      if (!text) {
        text = buildBallTemplateCommentary(ball);
        source = "template";
      }

      await updateBallCommentary(ball.matchId, ball.seq, text);

      const event: CommentaryEvent = {
        type: "commentary",
        matchId: ball.matchId,
        seq: ball.seq,
        text,
        source,
        emittedAt: new Date().toISOString(),
      };

      await redis.publish(matchChannel(ball.matchId), JSON.stringify(event));
    } catch (err) {
      logger.warn({ err, matchId: ball.matchId, seq: ball.seq }, "Async commentary failed");
    }
  });
}
