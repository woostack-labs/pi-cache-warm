import assert from "node:assert/strict";
import test from "node:test";
import {
  idleHorizonMs,
  ineligibleReason,
  isWarmRequest,
  lastPromptTokens,
  warmTiming,
  withinHorizon,
} from "../src/policy.ts";
import { getCacheWarmingRequestOptions } from "@earendil-works/pi-ai";
import { anthropicModel, MINUTE } from "./helpers.ts";

test("horizon: <50k none, 50k+ 15 min, 96k+ 60 min", () => {
  assert.equal(idleHorizonMs(0), 0);
  assert.equal(idleHorizonMs(49_999), 0);
  assert.equal(idleHorizonMs(50_000), 15 * MINUTE);
  assert.equal(idleHorizonMs(95_999), 15 * MINUTE);
  assert.equal(idleHorizonMs(96_000), 60 * MINUTE);
  assert.equal(idleHorizonMs(400_000), 60 * MINUTE);
});

test("withinHorizon is inclusive of the horizon edge and measured from the request start", () => {
  assert.equal(withinHorizon(60_000, 0, 15 * MINUTE), true);
  assert.equal(withinHorizon(60_000, 0, 15 * MINUTE + 1), false);
  assert.equal(withinHorizon(97_000, 0, 31 * MINUTE), true);
  assert.equal(withinHorizon(97_000, 0, 60 * MINUTE + 1), false);
  assert.equal(withinHorizon(40_000, 0, 1), false);
});

test("only replayable Anthropic Messages chats with a cache lifetime are eligible", () => {
  const opus = anthropicModel();
  assert.equal(ineligibleReason(opus, { reasoning: "medium" }), undefined);
  assert.equal(ineligibleReason(opus, {}), undefined);
  assert.equal(
    ineligibleReason(anthropicModel({ provider: "openai", api: "openai-responses" }), {}),
    "not an Anthropic chat",
  );
  assert.equal(ineligibleReason(anthropicModel({ provider: "antigravity" }), {}), "not an Anthropic chat");
  // Budget-based thinking: the one-token replay would change budget_tokens, so pi refuses to replay it.
  const budget = anthropicModel({ compat: {} } as never);
  assert.equal(ineligibleReason(budget, { reasoning: "high" }), "request cannot be replayed safely");
  assert.equal(ineligibleReason(budget, {}), undefined);
  assert.equal(ineligibleReason(opus, { cacheRetention: "none" }), "cache lifetime unavailable");
  assert.equal(
    ineligibleReason(anthropicModel({ promptCache: undefined } as never), {}),
    "cache lifetime unavailable",
  );
});

test("timing matches pi: 5-minute cache refreshes every 270 s with 15 s grace", () => {
  assert.deepEqual(warmTiming(anthropicModel(), {}), { ttlMs: 300_000, delayMs: 270_000, graceMs: 15_000 });
  assert.equal(warmTiming(anthropicModel(), { cacheRetention: "long" })?.delayMs, 3_240_000);
});

test("prompt size comes from the last assistant message, like pi's warmer", () => {
  const entries = [
    { type: "message", message: { role: "assistant", usage: { input: 1, cacheRead: 10, cacheWrite: 5 } } },
    { type: "usage" },
    { type: "message", message: { role: "user" } },
  ];
  assert.equal(lastPromptTokens(entries), 16);
  assert.equal(lastPromptTokens([]), 0);
});

test("pi's refresh options are recognised as warm requests", () => {
  const signal = new AbortController().signal;
  assert.equal(isWarmRequest(getCacheWarmingRequestOptions({ sessionId: "s", maxTokens: 9 }, signal)), true);
  assert.equal(isWarmRequest({ sessionId: "s", maxTokens: 1 }), false);
  assert.equal(isWarmRequest(undefined), false);
});
