import {
  buildBallTemplateCommentary,
  type BallEvent,
  type CommentaryEvent,
} from "@krikbuzz/shared";
import { updateBallCommentary } from "../db/balls.js";
import type { LLMProvider } from "../llm/provider.js";
import { logger } from "../logger.js";
import { matchChannel, redis } from "../redis/client.js";

/**
 * Generates one line of commentary asynchronously from ONLY the given ball's data.
 * Never blocks or delays the ball broadcast.
 * Uses deterministic templates when nobody is watching or LLM fails.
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

      if (subscriberCount > 0 && llm.name !== "fallback") {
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
