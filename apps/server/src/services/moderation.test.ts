import { describe, expect, it } from "vitest";
import type { LLMProvider } from "../llm/provider.js";
import { checkBlocklist, moderateChatMessage } from "./moderation.js";

const failingLLM: LLMProvider = {
  name: "failing",
  async complete() {
    return null;
  },
};

const blockingLLM: LLMProvider = {
  name: "blocking",
  async complete() {
    return "BLOCK";
  },
};

const allowingLLM: LLMProvider = {
  name: "allowing",
  async complete() {
    return "ALLOW";
  },
};

describe("chat moderation", () => {
  it("blocks profanity via deterministic blocklist even if LLM fails", async () => {
    expect(checkBlocklist("what a shit shot")).not.toBeNull();
    const res = await moderateChatMessage("what a shit shot", failingLLM);
    expect(res.allowed).toBe(false);
    expect(res.status).toBe("blocked");
  });

  it("allows clean messages via fallback when LLM is unavailable", async () => {
    const res = await moderateChatMessage("What a cover drive by Kohli!", failingLLM);
    expect(res.allowed).toBe(true);
    expect(res.status).toBe("fallback_approved");
  });

  it("honors LLM BLOCK verdict", async () => {
    const res = await moderateChatMessage("subtle harassment message", blockingLLM);
    expect(res.allowed).toBe(false);
    expect(res.status).toBe("blocked");
  });

  it("honors LLM ALLOW verdict", async () => {
    const res = await moderateChatMessage("Great bowling!", allowingLLM);
    expect(res.allowed).toBe(true);
    expect(res.status).toBe("approved");
  });

  it("uses 3000ms timeout and single attempt for reliable LLM moderation with fallback", async () => {
    let seenOpts: { timeoutMs?: number; maxAttempts?: number } | undefined;
    const spyLLM: LLMProvider = {
      name: "spy",
      async complete(opts) {
        seenOpts = opts;
        return null;
      },
    };
    const res = await moderateChatMessage("Clean cheer for the team!", spyLLM);
    expect(seenOpts?.timeoutMs).toBe(3000);
    expect(seenOpts?.maxAttempts).toBe(1);
    expect(res.allowed).toBe(true);
    expect(res.status).toBe("fallback_approved");
    expect(res.fallbackUsed).toBe(true);
  });
});
