# OpenCode Free Rotate

An opt-in virtual model `opencode/free-rotate` for OpenCode V2 that selects
eligible free OpenCode models, keeps a session on its selected model, and
handles provider limits with cooldowns. It is not an OpenCode Go subscription
router and never falls back to a paid model.

The package is private and is not published to npm. See [Install](#install)
for the Git release and local-directory options.

## Verified behavior

- Runtime free-model discovery from OpenCode's live catalog (60s TTL,
  `model.updated` invalidation). Unknown pricing fails closed: the pool empties
  rather than routing to a paid model.
- Catalog status is not a filter: every zero-priced `opencode` model counts,
  whether it is `active`, `alpha`, `beta` or `deprecated`. Beta free models can
  have their own daily request limit; deprecated ones answer 410 and are cooled
  and rotated past. Host-disabled models (`enabled: false`) are still skipped.
- Vision routing: image requests only go to models with confirmed `image`
  input; unknown attachment types are treated conservatively.
- Round-robin by default, health-aware: each new session, including every
  subagent, takes the next model on a health-ordered ring: recently successful
  models first (newest success first), unknown models next, models with a
  recent persistent failure last. Persistent failures — free-limit quota
  exhaustion and "model is unavailable" — demote a model for 6 hours;
  transient failures (plain 429, 5xx, request timeout) cool the model only and
  do not demote it. Demotion expires after 6 hours and a successful probe
  promotes the model again. Demoted models are used only when nothing healthier
  is available, and cooling models are always skipped. The turn counter and
  per-model health memory (last success / last failure) live in
  `free-rotate.round-robin.json` under the state directory, shared across
  processes in both directions: refreshed from disk every few seconds,
  successes flushed periodically, failures written immediately, surviving
  restarts, and entries for models no longer in the catalog are dropped.
  `strategy: "prefer"` restores the older behaviour of always trying the
  `prefer` list first; see [Selection strategy](#selection-strategy).
- Session stickiness: a session keeps its model until that model fails or is
  demoted. Title requests never consume a turn and never pin the session to a
  model: they reuse the session's current model when possible, otherwise the
  healthiest available model. `429` `Retry-After` cooldowns are persisted
  across restarts; non-recoverable 4xx are neither retried nor cooled;
  all-cooling fails closed.
- Explicit failure when nothing can serve a request (empty pool, every model
  cooling down, or none meets the context/image requirements): nothing is sent
  upstream. The plugin fails immediately with a `free_rotate_no_free_model`
  error that says how many models are rate-limited or unavailable and the
  earliest retry time, including for session compaction. It is not retried
  against a cold pool and never falls back to a paid model.
- A 400/410 saying the model is unavailable or deprecated cools it with
  exponential backoff (30-minute default, doubling on each later failure,
  capped at 24 h) and permits a bounded retry; any single cooldown is capped
  at 24 h. Ambiguous concurrent failures are not attributed or retried under
  this exception.
- Quota exhaustion is recognised by error text, regardless of HTTP status code,
  in both the response and retry hooks: a response or retry error whose text
  contains `FreeUsageLimit` or `Free usage limit` (some models answer 400,
  others 429) is treated as a free limit — the model is cooled until
  `Retry-After` or the next UTC midnight and demoted. A plain HTTP 429 without
  that text is cooled until `Retry-After` or `freeLimitCooldownMs` and is not
  demoted.
- Reasoning tiers: the alias offers three tiers, `none`, `medium` and `max`. A
  tier is only a request parameter; it never decides which free model serves
  the request. When the selected model does not offer the requested tier, the
  nearest one is used, preferring the stronger level: `medium` runs as `high`
  on a model that only has `low`/`high`, and `max` runs at the model's own top
  tier (`xhigh` where that is the ceiling). `none` lands on the model's
  lightest tier (`low` on `deepseek-v4.1-flash-free`, `minimal` on
  `muse-ember-1.1-free`) and only turns thinking off on models that offer
  `none` themselves. Models that declare no tiers receive the parameter
  unchanged. See [Reasoning tiers](#reasoning-tiers) for how the host decides
  which tiers the alias exposes.
- Variant remap: only reasoning-effort fields already present in the request
  are rewritten (`reasoningEffort`, `reasoning_effort`, or `reasoning.effort`
  on Responses requests). The plugin never adds an effort field to a request
  that did not carry one, and never copies other variant settings such as
  `reasoningSummary` into the request, because those are provider options
  rather than wire fields. The alias's synthetic `default` variant is never
  remapped. A 400 that names an
  A 400 naming an unsupported parameter removes that parameter for the model that rejected it (not for other models) and permits a bounded retry without cooling the model.
- Retry hooks cannot bypass OpenCode's [built-in maximum attempt count](https://opencode.ai/docs/build/plugins/server/#retry-policy).
  The host may stop before all eligible free models have been tried; no full-pool
  traversal is guaranteed. Later plugins can also override retry decisions.
- Context-aware routing estimates prompt tokens and filters models against their
  known context window plus `contextReserve`. The advertised virtual-model limits
  are not automatically refreshed as the free pool or cooldowns change; see
  [Context limits](#context-limits). Existing numeric request output limits are
  capped at the selected model's known output limit.
- Overflow hand-off: when no free model can fit the current prompt, the widest
  still-available model (never a cooling one) is attempted so OpenCode's own
  overflow recovery — automatic compaction plus one retry — can run. The model is
  not cooled on a context-overflow rejection; if compaction fails or the pool is
  empty, the request still fails closed.
- Log hygiene: the route log (in the state directory, redacted, no session
  IDs or prompts) is capped at ~1MB — beyond that the oldest half is
  truncated, so it cannot grow unbounded.
- Tested offline in isolated environments (unit/integration checks, no real
  inference).

## Reasoning tiers

The tiers the host exposes for the alias come from the alias entry in
`opencode.json(c)`, not from the plugin's registration. Declare them on that
entry, or the host supplies its own default set:

```jsonc
"providers": {
  "opencode": {
    "models": {
      "free-rotate": {
        "capabilities": {
          "tools": true,
          "input": ["text", "image"],
          "output": ["text"],
          "reasoning": { "supported": true, "effort": ["none", "medium", "max"] }
        }
      }
    }
  }
}
```

`none` has to be listed in `effort`: on OpenCode 2.6.0, `toggle: true` did not
add a `none` variant for this entry. Keep the entry and the plugin's
registration in sync when changing tiers.

## Configuration (optional)

Create `free-rotate.json` in the project's `.opencode/` directory or in the
global OpenCode config directory (`~/.config/opencode/free-rotate.json`):

```json
{
  "strategy": "round-robin",
  "contextReserve": 32000,
  "unavailableCooldownMs": 1800000,
  "exclude": ["some-free-model"]
}
```

### Selection strategy

`strategy` selects how a new session picks its model:

| Value | Behaviour |
| --- | --- |
| `round-robin` (default) | Every new session takes the next model on a health-ordered ring: recently successful models first (newest first), unknown models next, models with a recent persistent failure (free-limit exhaustion or "model is unavailable") last for 6 hours; transient failures cool only and never demote. Demoted models are used only when nothing healthier is available. `prefer` and `explore` are ignored. |
| `prefer` | Always try the `prefer` list first, in order. `explore` still applies. |

Any other value falls back to `round-robin`. A session keeps its model until
that model fails or is demoted; image and context requirements are enforced,
and cooling models are skipped. After a failure the retry prefers the most
recently successful candidate; otherwise it continues from the next model on
the ring under `round-robin`. Under `prefer` the retry goes to the
highest-ranked available model again — there is no ring continuation under
`prefer`.

The round-robin counter lives in `free-rotate.round-robin.json` under the state
directory and is shared by every process. If it cannot be read or written, the
process falls back to its own counter and the request still proceeds.

## Context limits

Routing uses each model's declared context window and `contextReserve` (default
32000). If no eligible model fits, the widest non-cooling compatible model is
selected for the host's overflow recovery. The virtual model's advertised limits
are set at registration and are not refreshed when the pool or cooldowns change.
Existing numeric request output limits are reduced if they exceed the chosen
model's known output limit; smaller or missing limits are left unchanged.

`unavailableCooldownMs` must be a positive finite number; invalid values use
the 30-minute default. This is the initial duration, capped at 24 hours; each
subsequent unavailable failure after expiry doubles it, up to 24 hours. Failures
within the same cooling period do not extend it. History is kept across expiry
and restart (up to 200 recently failed models); an attributable successful HTTP
response resets it unless a newer concurrent failure was observed. Resetting
history does not remove an active cooldown. Processes serialize state updates
with a directory lock; on lock contention or storage errors persistence is
best-effort and the current process still cools the model locally. A successful
HTTP response may precede a later streaming error. The classifier recognizes the observed exact error
message in plain text or a JSON `error.message`; generic status codes and
undocumented error codes alone are not treated as model failures.

Other keys: `autoModelID` (the virtual model id, default `free-rotate`),
`shortCooldownMs`, `freeLimitCooldownMs`, `retryDelayMs`, `contextReserve`,
`catalogTtlMs`, `strategy`, `explore`, `prefer`, `exclude`.

## Install

### Local directory

```bash
# From this repository's directory, into your OpenCode config:
mkdir -p ~/.config/opencode/plugins/free-rotate
cp -R src/ ~/.config/opencode/plugins/free-rotate/
cp package.json ~/.config/opencode/plugins/free-rotate/
# Then start OpenCode (or /reload) and pick "Free Rotate" in /models.
```

Remove by deleting the `free-rotate` plugin directory and reloading; state
files live in `$XDG_STATE_HOME/opencode/free-rotate`.

## Distribution (Git)

Install a pinned release with
`opencode plugin add 'github:counterfactual5/opencode-free-rotate#v0.4.5'`.
The npm package remains private and is not published. Prefer a pinned revision
to automatic updates, and review provider limitations before use.

## Privacy and costs

Free models have different provider data policies; prompts and project contents
may be retained or used for improvement. A failover may send the conversation to
another model provider. Verify provider terms before sending sensitive content.

Catalog pricing may be stale or incorrect and cannot guarantee a zero bill.
See [SECURITY.md](SECURITY.md).

## Development

```bash
npm test        # router, registration, security-regression, install, release checks
```

Passing tests is not a functional or security validation of a live install;
see [SECURITY.md](SECURITY.md).

## Model Selection & Intelligence

Most heavy model routers maintain external benchmark feeds (like LMArena or Artificial Analysis) to dynamically rank models by reasoning intelligence. **`opencode-free-rotate` takes a different approach: on free tiers, availability beats benchmarks.**

- **Reliability over Static Scores**: A "smarter" model that currently returns a `429 Rate Limited` or `500 Server Error` has 0% utility. This router prioritizes getting a working response right now, instantly failing over through the healthy candidate chain.
- **Opt-in tailoring via `prefer`**: Round-robin is the default because free-tier quota is the scarce resource. If you would rather favour specific model families for heavier coding tasks (such as DeepSeek), set `"strategy": "prefer"` and order them in the `prefer` array in your `free-rotate.json`, letting you guide intelligence without the bloat of an external scoring engine.
