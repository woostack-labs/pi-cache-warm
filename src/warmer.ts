import {
  getCacheWarmingRequestOptions,
  type Api,
  type AssistantMessage,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ineligibleReason, lastPromptTokens, warmTiming, withinHorizon } from "./policy.ts";

export type CacheWarmingMode = "off" | "streaming" | "idle";
export type WarmAction = "warm" | "stop";

/** The last real session request, exactly as pi sent it (and as pi's own warmer holds it). */
export interface CapturedRequest {
  model: Model<Api>;
  context: TranscriptContext;
  options: SimpleStreamOptions;
  startedAt: number;
}

type Timer = { unref?: () => unknown };

/** Everything the warmer needs from pi; injected so the timing logic is testable with a fake clock. */
export interface WarmerHost {
  now(): number;
  setTimer(callback: () => void, ms: number): Timer;
  clearTimer(timer: Timer): void;
  isIdle(): boolean;
  currentModel(): { provider: string; id: string } | undefined;
  branch(): readonly { type: string }[];
  /** Global `cacheWarming` setting. */
  mode(): CacheWarmingMode;
  /** Send one request through pi's model runtime and resolve its final message. */
  send(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions): Promise<AssistantMessage>;
  /** Persist a successful refresh as a `cache_warm` usage entry. */
  record(message: AssistantMessage): void;
}

export interface WarmerStatus {
  state: "inactive" | "watching" | "warming";
  reason?: string;
  warms: number;
}

interface Takeover {
  controller: AbortController;
  timer?: Timer;
  nextWarmAt: number;
}

/**
 * Extends pi's idle prompt-cache warming for large Anthropic prompts.
 *
 * While pi's own warmer is running it asks `cache_warming_decision` before every refresh; inside this
 * extension's horizon the answer is "warm", so pi sends the refresh itself. Each idle decision also arms a
 * watchdog one refresh interval later. If pi falls silent (its 30-minute idle limit, or a reference check that
 * failed only because the transcript was re-projected) while the horizon still applies, the watchdog takes
 * over and replays the captured request with pi's own refresh options. Once it has taken over, any further pi
 * decision is answered "stop", so the two never warm the same entry.
 */
export class IdleWarmer {
  private request: CapturedRequest | undefined;
  private watchdog: Timer | undefined;
  private takeover: Takeover | undefined;
  private warms = 0;
  private lastReason = "waiting for first request";
  private readonly host: WarmerHost;

  constructor(host: WarmerHost) {
    this.host = host;
  }

  get status(): WarmerStatus {
    if (this.takeover) return { state: "warming", warms: this.warms };
    if (this.watchdog) return { state: "watching", warms: this.warms };
    return { state: "inactive", reason: this.lastReason, warms: this.warms };
  }

  /** A real session request started: it replaces the cache entry, so everything restarts from it. */
  onRequest(model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions): void {
    this.stopTimers("new request");
    this.request = { model, context, options, startedAt: this.host.now() };
  }

  /** pi is about to refresh (or stop). Returns an override, or undefined to keep pi's decision. */
  onDecision(piAction: WarmAction): WarmAction | undefined {
    if (this.takeover) return "stop";
    const request = this.request;
    if (!request || this.invalidReason(request)) return undefined;
    const now = this.host.now();
    if (!withinHorizon(this.promptTokens(), request.startedAt, now)) return undefined;
    this.armWatchdog(request, now);
    return piAction === "warm" ? undefined : "warm";
  }

  /** Stop warming but keep the captured request (a new turn will replace it). */
  cancel(reason: string): void {
    this.stopTimers(reason);
  }

  /** Stop warming and forget the request: the context or model it belongs to is no longer current. */
  reset(reason: string): void {
    this.stopTimers(reason);
    this.request = undefined;
  }

  private promptTokens(): number {
    try {
      return lastPromptTokens(this.host.branch());
    } catch {
      return 0; // session gone (stale extension context): nothing is within a horizon
    }
  }

  private invalidReason(request: CapturedRequest): string | undefined {
    try {
      return this.checkRequest(request);
    } catch {
      // pi throws on a stale extension context once its session is disposed or replaced.
      return "session ended";
    }
  }

  private checkRequest(request: CapturedRequest): string | undefined {
    const mode = this.host.mode();
    if (mode !== "idle") return mode === "off" ? "cache warming disabled" : "idle warming disabled";
    const ineligible = ineligibleReason(request.model, request.options);
    if (ineligible) return ineligible;
    const current = this.host.currentModel();
    if (!current || current.provider !== request.model.provider || current.id !== request.model.id) {
      return "model changed";
    }
    if (!this.host.isIdle()) return "agent is running";
    return undefined;
  }

  private armWatchdog(request: CapturedRequest, decidedAt: number): void {
    const timing = warmTiming(request.model, request.options);
    if (!timing) return;
    if (this.watchdog) this.host.clearTimer(this.watchdog);
    // pi's next decision comes one interval after its refresh completes. If it has not come by the time pi's
    // own refresh deadline would pass, pi has stopped; take over while the entry is still alive.
    const fireAt = decidedAt + timing.delayMs + timing.graceMs;
    const watchdog = this.host.setTimer(() => {
      if (this.watchdog !== watchdog) return;
      this.watchdog = undefined;
      if (this.takeover || this.request !== request) return;
      if (this.host.now() > fireAt + timing.graceMs) {
        this.lastReason = "takeover deadline missed";
        return;
      }
      this.takeover = { controller: new AbortController(), nextWarmAt: this.host.now() };
      void this.refresh(request, this.takeover);
    }, fireAt - decidedAt);
    watchdog.unref?.();
    this.watchdog = watchdog;
  }

  private async refresh(request: CapturedRequest, takeover: Takeover): Promise<void> {
    takeover.timer = undefined;
    if (!this.validTakeover(request, takeover)) return;
    const timing = warmTiming(request.model, request.options)!;
    if (this.host.now() > takeover.nextWarmAt + timing.graceMs) {
      this.endTakeover("cache refresh deadline missed");
      return;
    }
    try {
      const message = await this.host.send(
        request.model,
        request.context,
        getCacheWarmingRequestOptions(request.options, takeover.controller.signal),
      );
      if (!this.validTakeover(request, takeover)) return;
      if (message.stopReason !== "error" && message.stopReason !== "aborted") {
        this.host.record(message);
        this.warms++;
      }
    } catch {
      // Best-effort, like pi's own refreshes.
    }
    if (this.takeover !== takeover) return;
    takeover.nextWarmAt = this.host.now() + timing.delayMs;
    if (!withinHorizon(this.promptTokens(), request.startedAt, takeover.nextWarmAt)) {
      this.endTakeover("idle horizon reached");
      return;
    }
    const timer = this.host.setTimer(() => void this.refresh(request, takeover), timing.delayMs);
    timer.unref?.();
    takeover.timer = timer;
  }

  private validTakeover(request: CapturedRequest, takeover: Takeover): boolean {
    if (this.takeover !== takeover) return false;
    const reason =
      this.request !== request
        ? "new request"
        : (this.invalidReason(request) ??
          (withinHorizon(this.promptTokens(), request.startedAt, this.host.now())
            ? undefined
            : "idle horizon reached"));
    if (!reason) return true;
    this.endTakeover(reason);
    return false;
  }

  private endTakeover(reason: string): void {
    const takeover = this.takeover;
    if (!takeover) return;
    this.takeover = undefined;
    if (takeover.timer) this.host.clearTimer(takeover.timer);
    takeover.controller.abort();
    this.lastReason = reason;
  }

  private stopTimers(reason: string): void {
    if (this.watchdog) this.host.clearTimer(this.watchdog);
    this.watchdog = undefined;
    this.endTakeover(reason);
    this.lastReason = reason;
  }
}
