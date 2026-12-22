import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  getAgentDir,
  type CacheWarmingMode,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRuntime,
  type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { isWarmRequest } from "./policy.ts";
import { IdleWarmer } from "./warmer.ts";

/** Note on usage entries written by this extension's own refreshes (pi's overrides say "extension override"). */
export const USAGE_NOTE = "pi-cache-warm";

function readGlobalMode(): CacheWarmingMode {
  try {
    const settings = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")) as {
      cacheWarming?: unknown;
    };
    const mode = settings.cacheWarming;
    return mode === "off" || mode === "streaming" || mode === "idle" ? mode : "idle";
  } catch {
    return "idle";
  }
}

/**
 * Hooks: session_start / session_shutdown (lifecycle), cache_warming_decision (extend pi's warming),
 * agent_start (a new turn stops our timers), model_select / session_compact / session_tree (the cached
 * context is no longer current). It deliberately registers no turn_end or agent_before_settle handler: their
 * presence makes pi re-project the transcript every turn, which breaks pi's warmer in compacted sessions.
 */
export default function piCacheWarm(pi: ExtensionAPI): void {
  let active: { warmer: IdleWarmer; dispose(): void } | undefined;

  const teardown = () => {
    active?.dispose();
    active = undefined;
  };

  const setup = (ctx: ExtensionContext) => {
    teardown();
    const runtime = (ctx.modelRegistry as unknown as { runtime?: ModelRuntime }).runtime;
    if (!runtime || typeof runtime.streamSimple !== "function") return;
    const sessionManager = ctx.sessionManager as SessionManager;
    const warmer = new IdleWarmer({
      now: () => Date.now(),
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      mode: readGlobalMode,
      isIdle: () => ctx.isIdle(),
      currentModel: () => ctx.model,
      branch: () => ctx.sessionManager.getBranch(),
      send: (model, context, requestOptions) => runtime.streamSimple(model, context, requestOptions).result(),
      record: (message) => {
        sessionManager.appendUsage(
          "cache_warm",
          message.provider,
          message.responseModel ?? message.model,
          message.usage,
          USAGE_NOTE,
        );
      },
    });
    const sessionId = ctx.sessionManager.getSessionId();

    // Capture each real session request exactly as pi's streamFn hands it to the model runtime, the same
    // (model, context, options) pi's own warmer keeps. Refreshes (pi's and ours) are recognised and skipped.
    const original = runtime.streamSimple;
    let live = true;
    const wrapped: ModelRuntime["streamSimple"] = function (this: ModelRuntime, model, context, requestOptions) {
      if (live && requestOptions?.sessionId === sessionId && !isWarmRequest(requestOptions)) {
        warmer.onRequest(model, context, requestOptions);
      }
      return original.call(this, model, context, requestOptions);
    };
    runtime.streamSimple = wrapped;

    active = {
      warmer,
      dispose() {
        live = false;
        warmer.reset();
        if (runtime.streamSimple === wrapped) runtime.streamSimple = original;
      },
    };
  };

  pi.on("session_start", (_event, ctx) => setup(ctx));
  pi.on("session_shutdown", () => teardown());
  pi.on("cache_warming_decision", (event) => {
    const action = active?.warmer.onDecision(event.action);
    return action ? { action } : undefined;
  });
  pi.on("agent_start", () => active?.warmer.cancel());
  pi.on("model_select", () => active?.warmer.reset());
  pi.on("session_compact", () => active?.warmer.reset());
  pi.on("session_tree", () => active?.warmer.reset());
}
