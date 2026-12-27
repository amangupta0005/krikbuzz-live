import { describe, expect, it, vi } from "vitest";
import type { BallEvent } from "@krikbuzz/shared";

const mockRedisSet = vi.fn().mockResolvedValue("OK");
const mockRedisPublish = vi.fn().mockResolvedValue(1);
const mockRedisEval = vi.fn().mockResolvedValue(1);
const mockUpdateCommentary = vi.fn().mockResolvedValue(undefined);

vi.mock("../redis/client.js", () => ({
  redis: {
    set: (...args: unknown[]) => mockRedisSet(...args),
    publish: (...args: unknown[]) => mockRedisPublish(...args),
    eval: (...args: unknown[]) => mockRedisEval(...args),
  },
  matchChannel: (matchId: string) => `match:${matchId}:events`,
}));

vi.mock("../db/balls.js", () => ({
  updateBallCommentary: (...args: unknown[]) => mockUpdateCommentary(...args),
}));

import {
  dailyCommentaryKey,
  pacificDateKey,
  resetCommentaryBudgetForTests,
  scheduleBallCommentary,
  shouldCallLLMForCommentary,
} from "./commentary.js";

const sampleBall: BallEvent = {
  type: "ball",
  matchId: "demo",
  seq: 1,
  innings: 1,
  over: 0,
  ballInOver: 1,
  runsBat: 4,
  extrasType: null,
  extrasRuns: 0,
  isLegal: true,
  isWicket: false,
  wicketKind: null,
  batter: "R. Sharma",
  bowler: "M. Starc",
  emittedAt: new Date().toISOString(),
};

describe("scheduleBallCommentary", () => {
  it("makes zero LLM calls when no clients are connected and emits template commentary", async () => {
    resetCommentaryBudgetForTests();
    mockRedisSet.mockClear();
    mockRedisPublish.mockClear();
    mockRedisEval.mockReset().mockResolvedValue(1);
    mockUpdateCommentary.mockClear();

    const llmComplete = vi.fn().mockResolvedValue("Should never be called");
    const llm = { name: "openai", complete: llmComplete };

    scheduleBallCommentary(sampleBall, 0, llm);
    await new Promise((r) => setTimeout(r, 25));

    expect(llmComplete).not.toHaveBeenCalled();
    expect(mockRedisEval).not.toHaveBeenCalled();
    expect(mockUpdateCommentary).toHaveBeenCalledTimes(1);
    expect(mockRedisPublish).toHaveBeenCalledTimes(1);

    const payload = JSON.parse(mockRedisPublish.mock.calls[0]?.[1] as string) as {
      type: string;
      source: string;
      text: string;
    };
    expect(payload.type).toBe("commentary");
    expect(payload.source).toBe("template");
    expect(payload.text).toContain("FOUR");
  });

  it("calls LLM when subscribers > 0 and daily + minute quotas allow", async () => {
    resetCommentaryBudgetForTests();
    mockRedisSet.mockClear();
    mockRedisPublish.mockClear();
    mockRedisEval.mockReset().mockResolvedValue(1);
    mockUpdateCommentary.mockClear();

    const llmComplete = vi.fn().mockResolvedValue("Cracking drive through extra cover!");
    const llm = { name: "openai", complete: llmComplete };

    scheduleBallCommentary(sampleBall, 3, llm);
    await new Promise((r) => setTimeout(r, 25));

    expect(mockRedisEval).toHaveBeenCalledTimes(1);
    expect(llmComplete).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(mockRedisPublish.mock.calls[0]?.[1] as string) as {
      source: string;
      text: string;
    };
    expect(payload.source).toBe("llm");
    expect(payload.text).toBe("Cracking drive through extra cover!");
  });

  it("falls back to template when Redis daily commentary cap is exhausted", async () => {
    resetCommentaryBudgetForTests();
    mockRedisSet.mockClear();
    mockRedisPublish.mockClear();
    mockRedisEval.mockReset().mockResolvedValue(0);
    mockUpdateCommentary.mockClear();

    const llmComplete = vi.fn().mockResolvedValue("Should not call when daily cap hit");
    const llm = { name: "openai", complete: llmComplete };

    scheduleBallCommentary(sampleBall, 3, llm);
    await new Promise((r) => setTimeout(r, 25));

    expect(mockRedisEval).toHaveBeenCalledTimes(1);
    expect(llmComplete).not.toHaveBeenCalled();
    const payload = JSON.parse(mockRedisPublish.mock.calls[0]?.[1] as string) as {
      source: string;
    };
    expect(payload.source).toBe("template");
  });

  it("computes Pacific time date keys rolling over at midnight PT", () => {
    // 2026-12-28T07:59:59Z is 2026-12-27 23:59:59 PST (UTC-8)
    expect(pacificDateKey(new Date("2026-12-28T07:59:59Z"))).toBe("2026-12-27");
    // 2026-12-28T08:00:00Z is 2026-12-28 00:00:00 PST (midnight reset)
    expect(pacificDateKey(new Date("2026-12-28T08:00:00Z"))).toBe("2026-12-28");
    expect(dailyCommentaryKey(new Date("2026-12-28T08:00:00Z"))).toBe(
      "commentary:daily:2026-12-28",
    );
  });

  it("caps commentary calls per minute and reserves headroom for wickets/boundaries", () => {
    resetCommentaryBudgetForTests();
    const t0 = 1_000_000;
    for (let i = 0; i < 4; i++) {
      expect(shouldCallLLMForCommentary({ isWicket: false, runsBat: 1 }, t0 + i * 10)).toBe(true);
    }
    expect(shouldCallLLMForCommentary({ isWicket: false, runsBat: 0 }, t0 + 50)).toBe(false);
    for (let i = 0; i < 4; i++) {
      expect(
        shouldCallLLMForCommentary({ isWicket: i === 0, runsBat: i === 0 ? 0 : 4 }, t0 + 100 + i * 10),
      ).toBe(true);
    }
    expect(shouldCallLLMForCommentary({ isWicket: true, runsBat: 0 }, t0 + 200)).toBe(false);
  });

  it("skips LLM commentary when provider is in 429 cooldown", async () => {
    resetCommentaryBudgetForTests();
    mockRedisSet.mockClear();
    mockRedisPublish.mockClear();
    mockRedisEval.mockReset().mockResolvedValue(1);
    mockUpdateCommentary.mockClear();

    const llmComplete = vi.fn().mockResolvedValue("Should not call during 429 backoff");
    const llm = { name: "openai", complete: llmComplete, isRateLimited: () => true };

    scheduleBallCommentary(sampleBall, 5, llm);
    await new Promise((r) => setTimeout(r, 25));

    expect(llmComplete).not.toHaveBeenCalled();
    const payload = JSON.parse(mockRedisPublish.mock.calls[0]?.[1] as string) as { source: string };
    expect(payload.source).toBe("template");
  });
});
