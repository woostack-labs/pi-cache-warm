import {
  getCacheWarmingRequestOptions,
  type Api,
  type AssistantMessage,
  type CacheWarmingAction,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { CacheWarmingMode } from "@earendil-works/pi-coding-agent";
import { isEligible, lastPromptTokens, warmTiming, withinHorizon } from "./policy.ts";

/** The last real session request, exactly as pi sent it (and as pi's own warmer holds it). */
interface CapturedRequest {
  model: Model<Api>;
  context: Context;
  options: SimpleStreamOptions;
  startedAt: number;
}

type Timer = { unref(): unknown };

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
  send(model: Model<Api>, context: Context, options: SimpleStreamOptions): Promise<AssistantMessage>;
  /** Persist a successful refresh as a `cache_warm` usage entry. */
  record(message: AssistantMessage): void;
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
  private readonly host: WarmerHost;

  constructor(host: WarmerHost) {
    this.host = host;
  }

  /** A real session request started: it replaces the cache entry, so everything restarts from it. */
  onRequest(model: Model<Api>, context: Context, options: SimpleStreamOptions): void {
    this.cancel();
    this.request = { model, context, options, startedAt: this.host.now() };
  }

  /** pi is about to refresh (or stop). Returns an override, or undefined to keep pi's decision. */
  onDecision(piAction: CacheWarmingAction): CacheWarmingAction | undefined {
    if (this.takeover) return "stop";
    const request = this.request;
    if (!request || !this.canWarm(request)) return undefined;
    const now = this.host.now();
    if (!withinHorizon(this.promptTokens(), request.startedAt, now)) return undefined;
    this.armWatchdog(request, now);
    return piAction === "warm" ? undefined : "warm";
  }

  /** Stop warming but keep the captured request (a new turn will replace it). */
  cancel(): void {
    if (this.watchdog) this.host.clearTimer(this.watchdog);
    this.watchdog = undefined;
    const takeover = this.takeover;
    this.takeover = undefined;
    if (takeover?.timer) this.host.clearTimer(takeover.timer);
    takeover?.controller.abort();
  }

  /** Stop warming and forget the request: the context or model it belongs to is no longer current. */
  reset(): void {
    this.cancel();
    this.request = undefined;
  }

  private promptTokens(): number {
    try {
      return lastPromptTokens(this.host.branch());
    } catch {
      return 0; // session gone (stale extension context): nothing is within a horizon
    }
  }

  private canWarm(request: CapturedRequest): boolean {
    try {
      const current = this.host.currentModel();
      return (
        this.host.mode() === "idle" &&
        isEligible(request.model, request.options) &&
        current?.provider === request.model.provider &&
        current.id === request.model.id &&
        this.host.isIdle()
      );
    } catch {
      return false; // pi throws on a stale extension context once its session is disposed or replaced
    }
  }

  private armWatchdog(request: CapturedRequest, decidedAt: number): void {
    const timing = warmTiming(request.model, request.options)!;
    if (this.watchdog) this.host.clearTimer(this.watchdog);
    // pi's next decision comes one interval after its refresh completes. If it has not come by the time pi's
    // own refresh deadline would pass, pi has stopped; take over while the entry is still alive.
    const fireAt = decidedAt + timing.delayMs + timing.graceMs;
    this.watchdog = this.host.setTimer(() => {
      this.watchdog = undefined;
      if (this.host.now() > fireAt + timing.graceMs) return; // too late (after sleep): a full cache write
      this.takeover = { controller: new AbortController(), nextWarmAt: this.host.now() };
      void this.refresh(request, this.takeover);
    }, fireAt - decidedAt);
    this.watchdog.unref();
  }

  private async refresh(request: CapturedRequest, takeover: Takeover): Promise<void> {
    if (!this.validTakeover(request, takeover)) return;
    const timing = warmTiming(request.model, request.options)!;
    if (this.host.now() > takeover.nextWarmAt + timing.graceMs) {
      this.cancel();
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
      }
    } catch {
      // Best-effort, like pi's own refreshes.
    }
    if (this.takeover !== takeover) return;
    takeover.nextWarmAt = this.host.now() + timing.delayMs;
    if (!withinHorizon(this.promptTokens(), request.startedAt, takeover.nextWarmAt)) {
      this.cancel();
      return;
    }
    takeover.timer = this.host.setTimer(() => void this.refresh(request, takeover), timing.delayMs);
    takeover.timer.unref();
  }

  private validTakeover(request: CapturedRequest, takeover: Takeover): boolean {
    if (this.takeover !== takeover) return false;
    if (this.canWarm(request) && withinHorizon(this.promptTokens(), request.startedAt, this.host.now())) return true;
    this.cancel();
    return false;
  }
}
