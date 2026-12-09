# pi-cache-warm

A [Pi coding agent](https://pi.dev) extension that keeps the Anthropic prompt cache warm for longer while a large session sits idle, so the next wake reads its prompt from the cache instead of paying for a full cache write.

## Why

Anthropic's default prompt cache entry lives for 5 minutes. When a session wakes after that, the whole prompt is written to the cache again at the cache-write price. On Claude Opus 5.5 (pi's price list: $5 per million tokens for a cache write, $0.20 for a cache read) a 60k-token prompt costs about $0.30 to rewrite, while reading it from the cache costs about $0.012.

Pi core already refreshes the cache while a session is idle, but only when the refresh is expected to save at least $0.05, assuming a fixed 15% chance that the next request arrives in time. On Opus 5.5 that works out to prompts of about 96k tokens or more, and core stops 30 minutes after the last request. Agents that sit idle at 50–95k tokens and wake 5–15 minutes later, such as a deploy-watch agent, pay the full rewrite on almost every wake.

This extension keeps warming in those cases:

| Prompt size | Idle warming |
|---|---|
| under 50k tokens | pi core decides alone |
| 50k to 95,999 tokens | up to 15 minutes after the last request, even when core would stop |
| 96k tokens or more | up to 60 minutes after the last request (core stops at 30) |

Times are measured from the start of the last real request, the same reference core uses for its 30-minute limit. Refreshes happen at 90% of the cache lifetime (every 4.5 minutes for the 5-minute cache), and each one keeps the entry alive for one more lifetime.

## Requirements

- Pi 1.6.1 (the version the tests run against) and Node 22.19 or newer.
- Anthropic models on the Messages API (`provider: anthropic`, `api: anthropic-messages`). Other providers are left to pi core.
- Only requests pi itself considers safe to replay (`isCacheWarmingReplayable`) and that have a known cache lifetime. Claude models with budget-based thinking are not replayable and are never warmed.
- The global `cacheWarming` setting in `~/.pi/agent/settings.json` must be `"idle"` (the default). With `"off"` or `"streaming"` the extension does nothing.

## Install

The package is not published to npm. Install it from Git:

```sh
pi install git:github.com/woostack-labs/pi-cache-warm
```

or from a local clone:

```sh
git clone https://github.com/woostack-labs/pi-cache-warm
pi install ./pi-cache-warm
```

Add `--local` (`-l`) to write the entry to a project's `.pi/settings.json` instead of your global settings, so only sessions in that project load it. Either way the result is an entry in the `packages` list, which you can also add by hand:

```json
{
  "packages": ["git:github.com/woostack-labs/pi-cache-warm"]
}
```

It takes effect for new sessions (or after `/reload`). Extensions run with the same permissions as pi, so review the source first; it is about 450 lines under `src/`.

There is nothing to configure. The thresholds above are constants in [`src/policy.ts`](src/policy.ts).

## How it works

- **Inside core's window.** Before each idle refresh pi core emits `cache_warming_decision`. Inside the extension's horizon the extension answers `"warm"`, so core sends the refresh itself. When it overrides core's `"stop"`, the refresh is logged as a `cache_warm` usage entry with the note `extension override`.
- **After core stops.** Each decision also arms a watchdog for one refresh interval plus half the remaining margin later. If core has not asked again by then (it hit its 30-minute limit, or its own check failed), the extension takes over. It replays the captured request through pi's model runtime with pi's own refresh options (`getCacheWarmingRequestOptions`: one output token, no retries, no continuation) and logs a `cache_warm` usage entry with the note `pi-cache-warm`.
- **Never both at once.** After a takeover, every later core decision is answered `"stop"`, so core and the extension never refresh the same entry. A watchdog that fires too late (for example after the machine slept) does nothing rather than paying for a cache write.
- **Which request.** The extension wraps the session's model runtime `streamSimple` to capture the last real request: the same model, context and options objects core's warmer holds. Refreshes (core's and its own) are recognised and skipped. The wrapper is removed on `session_shutdown`.
- **When it stops.** A new turn (`agent_start`), a new request, a model switch (`model_select`), compaction (`session_compact`), a branch change (`session_tree`) and shutdown all stop its timers. All timers are `unref`'d, so they never keep pi alive.

### Hooks it avoids

The extension registers no `turn_end` or `agent_before_settle` handler. Pi only runs those boundaries when some extension listens to them, and when it does it rebuilds the session's message list from the transcript after every turn. In a compacted session the rebuilt messages are new objects, so core's warmer no longer recognises the request it is holding and stops warming. Leaving those hooks out keeps core's warmer working, and compacted sessions keep warming; a test runs pi's real `AgentSession` through a compaction to check this. The same problem was fixed in [pi-model-chain#16](https://github.com/woostack-labs/pi-model-chain/pull/16).

## Uninstall

```sh
pi remove git:github.com/woostack-labs/pi-cache-warm
```

or delete the entry from `packages` in the settings file you added it to. New sessions then use pi core's warming alone. The extension stores no state outside the session's own usage entries.

## Metrics

All numbers below are recomputed from the `usage` fields pi writes to session JSONL files: `input`, `output`, `cacheRead` and `cacheWrite` token counts and `cost.total`, on both assistant messages and `cache_warm` usage entries. Prices come from pi's built-in model list for `anthropic/claude-opus-5-5` (pi-ai 1.6.1), per million tokens: input $4, output $20, cache read $0.20, cache write $5 (5-minute cache). Recomputing every entry's cost from its token counts with these prices matches the logged `cost.total` exactly.

**Cold-cost model.** Without a warm, the cache entry has expired by the time of the wake, so the tokens the wake read from the cache would have been written instead. The cold cost of a wake is its actual cost plus `cacheRead × ($5 − $0.20) / 1M`. Everything else in the wake (new tokens, output) is the same either way.

### A long-running deploy-watch agent session

Claude Opus 5.5, pi 1.6.1, extension loaded for this one agent.

| | Value |
|---|---|
| Last request before idle | 61,511-token prompt |
| Warm 4m27s after it (core would have stopped; note `extension override`) | read 61,509 from cache, $0.0123 |
| Wake 7m23s after the last request | read 61,509 from cache, wrote 15,545 new tokens: **$0.095** |
| Same wake with an expired cache | **$0.390** |
| Saved by one $0.012 warm | $0.295 |

The 15,545 written tokens are the new messages that woke the agent; they are written either way.

### Synthetic test sessions

Two throwaway sessions with no tools, padded with documentation text to a fixed size, sent one prompt, left idle, then sent a second prompt. Each started from an empty cache.

**79.6k tokens, 7-minute idle (the 15-minute tier).**

| | Value |
|---|---|
| First request (cold write) | 79,576 written, $0.398 |
| Warm at 4m34s (`extension override`) | read 79,576, $0.016 |
| Wake at 7m05s | read 78,216, wrote 1,376: **$0.023** |
| Same wake with an expired cache | **$0.398** |

**152k tokens, 38-minute idle (the 60-minute tier).**

| | Value |
|---|---|
| First request (cold write) | 152,506 written, $0.763 |
| Core's own warms at 4.6, 9.2, 13.7, 18.3, 22.9 and 27.5 min | 6 × $0.031 |
| Extension warms at 32.2 and 36.8 min (note `pi-cache-warm`), after core's 30-minute limit | 2 × $0.031 = $0.061 |
| Wake at 38.1 min | read 151,146, wrote 1,376: **$0.037** |
| Same wake with an expired cache | **$0.763** |

Without the extension, core's last warm (27.5 min) keeps the entry until about 32.5 min, so the wake at 38 minutes would have been a full rewrite and core's six warms would have bought nothing. The extension's two warms ($0.061) saved $0.726.

### Cost of a warm and break-even

A warm reads the whole prompt from the cache and generates one token: `prompt × $0.20/1M + $0.00002`. A miss costs `prompt × $4.80/1M` more than a hit.

| Prompt | One warm | Extra cost of a cold wake | Warms one hit pays for |
|---|---|---|---|
| 50k | $0.010 | $0.24 | 24 |
| 80k | $0.016 | $0.38 | 24 |
| 96k | $0.019 | $0.46 | 24 |
| 152k | $0.031 | $0.73 | 24 |

In the 15-minute tier an idle period gets at most three warms, so warming pays off when at least one in eight idle periods ends with a wake inside the window. In the 60-minute tier the extension adds up to about seven warms after core stops.

### First 38 minutes in production

Across every session of the deploy-watch agent from enabling the extension to the measurement cutoff (6 sessions, 8 idle periods that got warms):

- 15 warms, $0.178 in total.
- 2 idle periods ended with a wake that read the warmed cache. Those used 3 of the warms ($0.033) and saved $0.544 against expired caches. Sessions of this agent share a ~10.9k-token system prompt that another session could in principle have kept cached; counting that part as free, the saving is $0.439.
- The other 6 idle periods ended (or were still idle at the cutoff) without a wake inside the window; their 12 warms ($0.145) bought nothing.
- Net: **$0.26 to $0.37 saved** in 38 minutes.

That is too short a window to project a daily saving honestly: the result depends on how often this agent wakes inside the window, and 2 out of 8 idle periods is a small sample. The per-wake numbers above are the reliable part.

## Development

```sh
npm install
npm run check   # typecheck + unit tests + SDK tests against pi 1.6.1
```

The SDK tests run pi's real `AgentSession`, cache warmer and extension runner against a fake Anthropic provider with a mocked clock.

## License

[MIT](LICENSE)
