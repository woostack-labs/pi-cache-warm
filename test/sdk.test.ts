// Runs pi's real AgentSession, CacheWarmer and extension runner with a fake Anthropic provider and mocked
// timers, so pi core's own 30-minute limit and economics apply exactly as in production.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import piCacheWarm, { USAGE_NOTE } from "../src/index.ts";
import { anthropicModel, assistant, MINUTE } from "./helpers.ts";

interface Call {
  maxTokens: number | undefined;
  context: unknown;
  options: Record<string, unknown>;
}

async function fixture(opts: { promptTokens: number; extra?: (pi: ExtensionAPI) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cache-warm-"));
  process.env.PI_CODING_AGENT_DIR = dir; // no settings.json here, so the extension reads the default "idle"
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "idle" });
  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const calls: Call[] = [];
  const provider: ProviderConfig = {
    api: "anthropic-messages",
    apiKey: "fixture-not-a-secret",
    baseUrl: "https://invalid.example",
    models: [anthropicModel(), anthropicModel({ id: "claude-other" })],
    streamSimple(model, context, options) {
      calls.push({ maxTokens: options?.maxTokens, context, options: { ...options } });
      const stream = createAssistantMessageEventStream();
      const message = assistant(model, opts.promptTokens);
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    },
  };
  runtime.registerProvider("anthropic", provider);
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [
      (pi: ExtensionAPI) => {
        piCacheWarm(pi);
        opts.extra?.(pi);
      },
    ],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime: runtime,
    model: runtime.getModel("anthropic", "claude-opus-5-5")!,
    thinkingLevel: "medium",
    resourceLoader: loader,
    settingsManager: settings,
    sessionManager: SessionManager.create(dir, join(dir, "sessions")),
    noTools: "all",
  });
  await session.bindExtensions({});
  const warms = () =>
    session.sessionManager
      .getEntries()
      .filter((e) => e.type === "usage" && e.kind === "cache_warm") as Array<{
      timestamp: string;
      note?: string;
      usage: { cacheRead: number; cacheWrite: number; output: number };
    }>;
  return {
    session,
    runtime,
    settings,
    calls,
    warms,
    async close() {
      session.dispose();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Advance mocked time in small steps so pi's and the extension's async refreshes complete between timers. */
async function advance(ms: number) {
  const step = 5_000;
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    mock.timers.tick(Math.min(step, ms - elapsed));
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  }
}

function minutesSince(start: number, entries: Array<{ timestamp: string }>) {
  return entries.map((e) => Math.round(((Date.parse(e.timestamp) - start) / MINUTE) * 100) / 100);
}

test.beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 }));
test.afterEach(() => mock.timers.reset());

test("60k Opus prompt: pi warms for 15 minutes under the extension's override, then stops", async () => {
  const f = await fixture({ promptTokens: 60_000 });
  try {
    const start = Date.now();
    await f.session.prompt("hello");
    await advance(70 * MINUTE);
    const warms = f.warms();
    assert.deepEqual(minutesSince(start, warms), [4.5, 9, 13.5]);
    assert.ok(warms.every((w) => w.note === "extension override" && w.usage.output === 1));
    assert.equal(f.calls.filter((c) => c.maxTokens === 1).length, 3);
  } finally {
    await f.close();
  }
});

test("97k Opus prompt: pi warms to 30 minutes, the extension continues to 60, never both", async () => {
  const f = await fixture({ promptTokens: 97_000 });
  try {
    const start = Date.now();
    await f.session.prompt("hello");
    await advance(80 * MINUTE);
    const warms = f.warms();
    const core = warms.filter((w) => w.note === undefined);
    const ours = warms.filter((w) => w.note === USAGE_NOTE);
    assert.deepEqual(minutesSince(start, core), [4.5, 9, 13.5, 18, 22.5, 27]);
    assert.deepEqual(minutesSince(start, ours), [31.75, 36.25, 40.75, 45.25, 49.75, 54.25, 58.75]);
    // One warm request per refresh; every gap is below the 5-minute lifetime.
    const warmCalls = f.calls.filter((c) => c.maxTokens === 1);
    assert.equal(warmCalls.length, warms.length);
    // The extension's refreshes replay exactly what pi's refreshes sent: same context, same options; and
    // that context is the real request's.
    const strip = (c: Call) => ({ ...c.options, signal: undefined });
    const [first] = warmCalls;
    for (const call of warmCalls) {
      assert.deepEqual(call.context, first.context);
      assert.deepEqual(strip(call), strip(first));
    }
    assert.deepEqual(first.context, f.calls[0].context);
    assert.deepEqual(
      { ...strip(f.calls[0]), maxTokens: 1, maxRetries: 0, disableContinuation: true },
      strip(first),
    );
    assert.equal(first.options.reasoning, "medium");
    assert.equal(first.options.maxRetries, 0);
    const times = [0, ...minutesSince(start, warms)];
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] < 5);
  } finally {
    await f.close();
  }
});

test("a compacted session keeps warming, and no boundary hooks are registered", async () => {
  const f = await fixture({
    promptTokens: 60_000,
    extra: (pi) =>
      pi.on("session_before_compact", (event) => ({
        compaction: {
          summary: "Deterministic summary",
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
        },
      })),
  });
  try {
    assert.equal(f.session.hasExtensionHandlers("turn_end"), false);
    assert.equal(f.session.hasExtensionHandlers("agent_before_settle"), false);
    await f.session.prompt("before compaction");
    f.settings.applyOverrides({ compaction: { keepRecentTokens: 1, reserveTokens: 1024 } });
    await f.session.compact();
    assert.ok(f.session.sessionManager.getBranch().some((e) => e.type === "compaction"));
    const start = Date.now();
    await f.session.prompt("after compaction");
    assert.equal(f.session.cacheWarmingStatus?.state, "scheduled", JSON.stringify(f.session.cacheWarmingStatus));
    await advance(10 * MINUTE);
    const after = f.warms().filter((w) => Date.parse(w.timestamp) > start);
    assert.deepEqual(minutesSince(start, after), [4.5, 9]);
  } finally {
    await f.close();
  }
});

test("a new turn, a model switch and dispose stop the extension's refreshes", async () => {
  const f = await fixture({ promptTokens: 97_000 });
  try {
    await f.session.prompt("hello");
    await advance(33 * MINUTE); // extension has taken over (first own warm at 31.75)
    assert.equal(f.warms().filter((w) => w.note === USAGE_NOTE).length, 1);

    await f.session.prompt("again"); // new turn: restarts from the new request
    const restart = Date.now();
    await advance(3 * MINUTE);
    assert.equal(f.warms().filter((w) => Date.parse(w.timestamp) > restart).length, 0);

    await advance(30 * MINUTE); // back in takeover after pi's 30-minute limit
    const beforeSwitch = f.warms().length;
    await f.session.setModel(f.runtime.getModel("anthropic", "claude-other")!);
    await advance(30 * MINUTE);
    assert.equal(f.warms().length, beforeSwitch);

    await f.session.setModel(f.runtime.getModel("anthropic", "claude-opus-5-5")!);
    await f.session.prompt("third");
    await advance(33 * MINUTE);
    const beforeDispose = f.calls.length;
    f.session.dispose();
    await advance(30 * MINUTE);
    assert.equal(f.calls.length, beforeDispose);
  } finally {
    await f.close();
  }
});
