import assert from "node:assert/strict";
import test from "node:test";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { IdleWarmer, type CacheWarmingMode, type WarmerHost } from "../src/warmer.ts";
import { anthropicModel, assistant, MINUTE } from "./helpers.ts";

const DELAY = 270_000;

/** Fake clock and timers; `advance` runs due timers in order and lets their promises settle. */
function harness(promptTokens: number, model: Model<Api> = anthropicModel()) {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void; unref: boolean }>();
  const sent: Array<{ at: number; options: SimpleStreamOptions }> = [];
  const recorded: number[] = [];
  const state = { idle: true, mode: "idle" as CacheWarmingMode, model: { provider: model.provider, id: model.id } };
  const branch = [
    {
      type: "message",
      message: { role: "assistant", usage: { input: 2, cacheRead: promptTokens - 2, cacheWrite: 0 } },
    },
  ];
  const host: WarmerHost = {
    now: () => now,
    setTimer(fn, ms) {
      const id = ++seq;
      const timer = { at: now + ms, fn, unref: false };
      timers.set(id, timer);
      return {
        id,
        unref() {
          timer.unref = true;
        },
      } as never;
    },
    clearTimer(timer) {
      timers.delete((timer as unknown as { id: number }).id);
    },
    isIdle: () => state.idle,
    currentModel: () => state.model,
    branch: () => branch,
    mode: () => state.mode,
    async send(m, _context, options) {
      sent.push({ at: now, options });
      return assistant(m, promptTokens);
    },
    record() {
      recorded.push(now);
    },
  };
  const warmer = new IdleWarmer(host);
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return {
    warmer,
    state,
    sent,
    recorded,
    timers,
    get now() {
      return now;
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
        await flush();
      }
      now = end;
      await flush();
    },
    /** A real request at the current time, with the options pi's agent loop sends. */
    request(options: SimpleStreamOptions = { sessionId: "s", reasoning: "medium", maxTokens: 64_000 }) {
      warmer.onRequest(model, { messages: [] } as never, options);
    },
  };
}

/** pi core's idle schedule: a decision every 270 s after the request while within its 30-minute limit. */
async function simulatePiCore(h: ReturnType<typeof harness>, piAction: "warm" | "stop", until = 30 * MINUTE) {
  const answers: Array<{ at: number; action: string | undefined }> = [];
  const start = h.now;
  let next = start + DELAY;
  while (next <= start + until) {
    await h.advance(next - h.now);
    const override = h.warmer.onDecision(piAction);
    const action = override ?? piAction;
    answers.push({ at: h.now - start, action: override });
    if (action === "stop") break;
    next = h.now + DELAY;
  }
  return answers;
}

test("50k-95k: pi's 'stop' is overridden to 'warm' only within 15 minutes of the request", async () => {
  const h = harness(60_000);
  h.request();
  await h.advance(5_000);
  const answers = [];
  for (const minute of [4.5, 9, 13.5, 18]) {
    await h.advance(minute * MINUTE - h.now);
    answers.push(h.warmer.onDecision("stop"));
  }
  assert.deepEqual(answers, ["warm", "warm", "warm", undefined]);
  // pi stops after the 18-minute decision; the watchdog armed at 13.5 min must not warm past the horizon.
  await h.advance(60 * MINUTE);
  assert.equal(h.sent.length, 0);
  assert.equal(h.timers.size, 0);
});

test("96k+: pi warms to its 30-minute limit, then the extension takes over until 60 minutes", async () => {
  const h = harness(97_000);
  h.request();
  const pi = await simulatePiCore(h, "warm");
  // pi's own decisions keep their "warm" action (no override needed).
  assert.ok(pi.every((a) => a.action === undefined));
  const piWarms = pi.map((a) => a.at);
  assert.deepEqual(piWarms, [4.5, 9, 13.5, 18, 22.5, 27].map((m) => m * MINUTE));
  // pi falls silent (its next refresh, at 31.5 min, is past its 30-minute limit).
  await h.advance(70 * MINUTE);
  const ours = h.recorded;
  assert.deepEqual(
    ours.map((t) => t / MINUTE),
    [31.75, 36.25, 40.75, 45.25, 49.75, 54.25, 58.75],
  );
  // Every refresh is pi's: same options, one output token, no retries, no continuation.
  for (const { options } of h.sent) {
    assert.equal(options.maxTokens, 1);
    assert.equal(options.maxRetries, 0);
    assert.equal((options as { disableContinuation?: boolean }).disableContinuation, true);
    assert.equal(options.reasoning, "medium");
    assert.equal(options.sessionId, "s");
    assert.ok(options.signal instanceof AbortSignal);
  }
  // No gap ever exceeds the 5-minute cache lifetime, and nothing is warmed after 60 minutes.
  const all = [0, ...piWarms, ...ours];
  for (let i = 1; i < all.length; i++) assert.ok(all[i] - all[i - 1] < 5 * MINUTE, `gap before ${all[i]}`);
  assert.ok(ours.at(-1)! <= 60 * MINUTE);
  assert.equal(h.timers.size, 0);
  assert.equal(h.warmer.status.state, "inactive");
});

test("96k+ just under pi's economic threshold: overrides pi's 'stop' and still reaches 60 minutes", async () => {
  const h = harness(96_000);
  h.request();
  const pi = await simulatePiCore(h, "stop");
  assert.equal(pi.length, 6);
  assert.ok(pi.every((a) => a.action === "warm"));
  await h.advance(70 * MINUTE);
  assert.equal(h.recorded.length, 7);
});

test("no double warming: once the extension owns refreshes, pi's late decision is answered 'stop'", async () => {
  const h = harness(97_000);
  h.request();
  await h.advance(DELAY);
  assert.equal(h.warmer.onDecision("warm"), undefined);
  // pi's refresh is slow, so its next decision comes after the watchdog fired.
  await h.advance(DELAY + 15_000);
  assert.equal(h.recorded.length, 1);
  assert.equal(h.warmer.onDecision("warm"), "stop");
  await h.advance(DELAY);
  assert.equal(h.recorded.length, 2);
});

test("non-Anthropic, non-replayable, small or disabled requests are never warmed", async () => {
  const cases: Array<[string, ReturnType<typeof harness>, SimpleStreamOptions?]> = [
    ["openai", harness(97_000, anthropicModel({ provider: "openai", api: "openai-responses" }))],
    ["antigravity", harness(97_000, anthropicModel({ provider: "antigravity" }))],
    ["budget thinking", harness(97_000, anthropicModel({ compat: {} } as never)), { sessionId: "s", reasoning: "high" }],
    ["no cache", harness(97_000), { sessionId: "s", cacheRetention: "none" }],
    ["small", harness(49_000)],
  ];
  for (const [name, h, options] of cases) {
    h.request(options);
    await h.advance(DELAY);
    assert.equal(h.warmer.onDecision("stop"), undefined, name);
    assert.equal(h.timers.size, 0, name);
    await h.advance(60 * MINUTE);
    assert.equal(h.sent.length, 0, name);
  }
  const off = harness(97_000);
  off.state.mode = "off";
  off.request();
  await off.advance(DELAY);
  assert.equal(off.warmer.onDecision("warm"), undefined);
  const streaming = harness(97_000);
  streaming.state.idle = false;
  streaming.request();
  await streaming.advance(DELAY);
  assert.equal(streaming.warmer.onDecision("stop"), undefined);
});

test("timers stop on a new request, a new turn, a model switch and shutdown; all are unref'd", async () => {
  for (const stop of ["request", "turn", "model", "shutdown"] as const) {
    const h = harness(97_000);
    h.request();
    await simulatePiCore(h, "warm");
    await h.advance(5 * MINUTE); // takeover running (pi went silent at 27 min)
    assert.equal(h.warmer.status.state, "warming", stop);
    assert.ok([...h.timers.values()].every((t) => t.unref), stop);
    const before = h.sent.length;
    if (stop === "request") h.request();
    else if (stop === "turn") h.warmer.cancel("new turn");
    else if (stop === "model") {
      h.state.model = { provider: "anthropic", id: "claude-fable-5-2" };
      h.warmer.reset("model switched");
    } else h.warmer.reset("session shutdown");
    assert.equal(h.timers.size, 0, stop);
    await h.advance(60 * MINUTE);
    assert.equal(h.sent.length, before, stop);
  }
});

test("a model switch detected at refresh time ends the takeover", async () => {
  const h = harness(97_000);
  h.request();
  await simulatePiCore(h, "warm");
  await h.advance(5 * MINUTE);
  const before = h.recorded.length;
  h.state.model = { provider: "anthropic", id: "claude-fable-5-2" };
  await h.advance(60 * MINUTE);
  assert.equal(h.recorded.length, before);
  assert.equal(h.warmer.status.reason, "model changed");
});

test("a watchdog that fires after sleep does not warm an expired cache entry", async () => {
  const h = harness(97_000);
  h.request();
  await h.advance(DELAY);
  h.warmer.onDecision("warm");
  // Jump the clock past the watchdog and its grace without running timers (machine asleep).
  const timer = [...h.timers.values()][0];
  timer.at += 60_000;
  await h.advance(DELAY + 120_000);
  assert.equal(h.sent.length, 0);
  assert.equal(h.warmer.status.reason, "takeover deadline missed");
});
