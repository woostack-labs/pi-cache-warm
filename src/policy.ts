import {
  getCacheWarmingDelayMs,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  type Api,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

const MINUTE = 60_000;

/** Prompts of at least this many tokens keep warming for `SHORT_IDLE_HORIZON_MS` after the last request. */
export const SHORT_IDLE_MIN_TOKENS = 50_000;
export const SHORT_IDLE_HORIZON_MS = 15 * MINUTE;
/** Prompts of at least this many tokens keep warming for `LONG_IDLE_HORIZON_MS` after the last request. */
export const LONG_IDLE_MIN_TOKENS = 96_000;
export const LONG_IDLE_HORIZON_MS = 60 * MINUTE;

/**
 * How long after the last real request this extension keeps the prompt cache warm, or 0 when the prompt is
 * too small for it to act (pi's own policy then decides alone). Measured from the request start, the same
 * reference pi uses for its 30-minute idle limit.
 */
export function idleHorizonMs(promptTokens: number): number {
  if (promptTokens >= LONG_IDLE_MIN_TOKENS) return LONG_IDLE_HORIZON_MS;
  if (promptTokens >= SHORT_IDLE_MIN_TOKENS) return SHORT_IDLE_HORIZON_MS;
  return 0;
}

/** Whether a refresh at `now` falls inside the horizon of a request that started at `startedAt`. */
export function withinHorizon(promptTokens: number, startedAt: number, now: number): boolean {
  const horizon = idleHorizonMs(promptTokens);
  return horizon > 0 && now <= startedAt + horizon;
}

export interface WarmTiming {
  ttlMs: number;
  /** Refresh interval, as pi computes it (90% of the TTL, keeping at least 10 s of margin). */
  delayMs: number;
  /** Half of the pre-expiry margin: how late a refresh may run before it is likely a full cache write. */
  graceMs: number;
}

/**
 * Why this extension must not warm `model` with `options`, or undefined when it may. Only Anthropic chats on
 * the Messages API qualify, and only requests pi itself would consider replayable with a known cache lifetime.
 */
export function ineligibleReason(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
): string | undefined {
  if (model.provider !== "anthropic" || model.api !== "anthropic-messages") return "not an Anthropic chat";
  if (!isCacheWarmingReplayable(model, options)) return "request cannot be replayed safely";
  if (!warmTiming(model, options)) return "cache lifetime unavailable";
  return undefined;
}

export function warmTiming(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
): WarmTiming | undefined {
  const ttlMs = getPromptCacheTtlMs(model, options);
  if (ttlMs === undefined) return undefined;
  const delayMs = getCacheWarmingDelayMs(ttlMs);
  if (delayMs === undefined) return undefined;
  return { ttlMs, delayMs, graceMs: Math.floor((ttlMs - delayMs) / 2) };
}

interface BranchEntryLike {
  type: string;
  message?: { role?: string; usage?: { input: number; cacheRead: number; cacheWrite: number } };
}

/** Prompt size of the most recent real request on the branch, as pi's cache warmer measures it. */
export function lastPromptTokens(entries: readonly BranchEntryLike[]): number {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type === "message" && entry.message?.role === "assistant" && entry.message.usage) {
      const usage = entry.message.usage;
      return usage.input + usage.cacheRead + usage.cacheWrite;
    }
  }
  return 0;
}

/** pi's refresh requests: one output token, no continuation, no retries (see getCacheWarmingRequestOptions). */
export function isWarmRequest(options: SimpleStreamOptions | undefined): boolean {
  const o = options as (SimpleStreamOptions & { disableContinuation?: boolean }) | undefined;
  return o?.maxTokens === 1 && o.disableContinuation === true && o.maxRetries === 0;
}
