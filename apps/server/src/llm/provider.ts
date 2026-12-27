import { config } from "../config.js";
import { logger } from "../logger.js";

export interface LLMCompleteOptions {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  maxAttempts?: number;
}

export interface LLMProvider {
  readonly name: string;
  complete(opts: LLMCompleteOptions): Promise<string | null>;
  isRateLimited?(): boolean;
}

class FallbackLLMProvider implements LLMProvider {
  readonly name = "fallback";
  async complete(): Promise<string | null> {
    return null;
  }
}

class OpenAICompatibleProvider implements LLMProvider {
  readonly name = "openai";
  private rateLimitedUntil = 0;

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly baseUrl: string,
    private readonly defaultTimeoutMs: number,
  ) {}

  isRateLimited(): boolean {
    return Date.now() < this.rateLimitedUntil;
  }

  async complete(opts: LLMCompleteOptions): Promise<string | null> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const maxAttempts = opts.maxAttempts ?? 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            temperature: opts.temperature ?? 0.2,
            max_tokens: opts.maxTokens ?? 160,
            messages: [
              { role: "system", content: opts.system },
              { role: "user", content: opts.user },
            ],
          }),
          signal: controller.signal,
        });

        if (res.status === 429) {
          this.rateLimitedUntil = Date.now() + 60_000;
          logger.warn({ model: this.model, cooldownSec: 60 }, "LLM HTTP 429; activating 60s backoff");
          return null;
        }

        if (!res.ok) {
          throw new Error(`LLM HTTP ${res.status}`);
        }

        const data = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = data.choices?.[0]?.message?.content?.trim();
        return content && content.length > 0 ? content : null;
      } catch (err) {
        logger.warn({ err, attempt, model: this.model }, "LLM call failed");
        if (attempt < maxAttempts) {
          const jitter = Math.floor(Math.random() * 150) + 100;
          await new Promise((r) => setTimeout(r, jitter));
        }
      } finally {
        clearTimeout(timer);
      }
    }

    return null;
  }
}

export function createLLMProvider(): LLMProvider {
  if (config.llmProvider === "openai" && config.llmApiKey) {
    return new OpenAICompatibleProvider(
      config.llmApiKey,
      config.llmModel,
      config.llmBaseUrl,
      config.llmTimeoutMs,
    );
  }
  return new FallbackLLMProvider();
}
