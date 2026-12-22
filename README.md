# pi-cache-warm

A [Pi coding agent](https://pi.dev) extension that keeps the Anthropic prompt cache warm for longer while a large session sits idle, so the next wake reads its prompt from the cache instead of paying to write it again.

## When to use it

Anthropic's default prompt cache entry lives for 5 minutes. Pi core already refreshes it while a session is idle, but only when it expects to save at least $0.05. On Claude Opus 5.5 that means prompts of about 96k tokens or more, and core stops 30 minutes after the last request.

Use this extension if your sessions sit idle at 50k tokens or more and often wake within the times below, such as an agent that watches deploys:

| Prompt size | Idle warming |
|---|---|
| under 50k tokens | pi core decides alone |
| 50k to 95,999 tokens | up to 15 minutes after the last request, even when core would stop |
| 96k tokens or more | up to 60 minutes after the last request (core stops at 30) |

If your sessions rarely wake inside those times, the extra refreshes cost money and save nothing.

## Requirements

- Pi 1.6.1 (the version the tests run against) and Node 22.19 or newer.
- Anthropic models on the Messages API. Other providers are left to pi core, and so are Claude models with budget-based thinking, because their requests can't be replayed safely.
- The global `cacheWarming` setting in `~/.pi/agent/settings.json` must be `"idle"` (the default). With `"off"` or `"streaming"` the extension does nothing.

## Install

The package is not on npm. Install it from Git:

```sh
pi install git:github.com/woostack-labs/pi-cache-warm
```

Add `-l` to install it for the current project only. It takes effect in new sessions, or after `/reload`. Extensions run with the same permissions as pi, so review the source first.

There is nothing to configure. The thresholds are constants in [`src/policy.ts`](src/policy.ts).

## How it works

While pi core is still refreshing the cache, the extension only tells it to keep going. When core stops, the extension repeats the last request itself, capped at one output token, every 4.5 minutes until the time limit. Once it has taken over it tells core to stop, so the two never refresh at the same time.

A new turn, model switch, compaction, branch change or shutdown stops its refreshes. Each refresh is logged in the session as a `cache_warm` usage entry, with the note `extension override` (sent by core) or `pi-cache-warm` (sent by the extension).

## Uninstall

```sh
pi remove git:github.com/woostack-labs/pi-cache-warm
```

Add `-l` if you installed it with `-l`. New sessions then use pi core's warming alone.

## Metrics

Measured on Claude Opus 5.5 with pi 1.6.1:

| Session | Idle before the wake | Warms | Wake with a warm cache | Same wake, expired cache |
|---|---|---|---|---|
| Deploy-watch agent, 61.5k tokens | 7m23s | 1 × $0.012 | **$0.095** | **$0.390** |
| Synthetic, 79.6k tokens | 7m05s | 1 × $0.016 | **$0.023** | **$0.398** |
| Synthetic, 152k tokens | 38.1 min | 6 × $0.031 by core, 2 × $0.031 by the extension | **$0.037** | **$0.763** |

**Cost of a warm.** A warm reads the whole prompt from the cache and generates one token: about $0.010 at 50k tokens and $0.031 at 152k. A cold wake costs 24 times that on top of the normal price ($0.24 and $0.73). Between 50k and 96k an idle period gets at most three warms, so warming pays off when at least one in eight idle periods ends with a wake in time. From 96k the extension adds up to about seven warms after core stops.

**In production.** The deploy-watch agent's first 38 minutes with the extension had 15 warms, $0.178 in total. Two of the 8 warmed idle periods ended with a wake in time, for a net saving of $0.26 to $0.37, depending on whether another session would have kept the shared system prompt cached. That is too small a sample to project a daily saving.

**How it was measured.** Costs come from the token counts and `cost.total` that pi writes to its session files. Prices per million tokens are $0.20 for a cache read and $5 for a cache write. The expired-cache cost is the wake's actual cost plus `cacheRead × ($5 − $0.20) / 1M`, because those tokens would have been written instead of read. The synthetic sessions were padded to a fixed size, sent one prompt, left idle, then sent a second.

## Development

```sh
npm install
npm run check   # typecheck, unit tests and SDK tests against pi 1.6.1
```

## License

[MIT](LICENSE)
