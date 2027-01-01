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
  exhaustion and "model is unavailable" — demote a model for 2 hours;
  transient failures (plain 429, 5xx, request timeout) cool the model only and
  do not demote it. Demotion expires after 2 hours (observed free quotas
  reset within 61–75 minutes) and a successful probe
  promotes the model again. Demoted models are used only when nothing healthier
  is available, and cooling models are always skipped. The turn counter and
  per-model health memory (last success / last failure) live in
  `free-rotate.round-robin.json` under the state directory, shared across
  processes in both directions: refreshed from disk every few seconds,
  successes flushed periodically, failures written immediately, surviving
  restarts, and entries for models no longer in the catalog are dropped.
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
  `Retry-After` or, when the gateway sends none, until the earlier of the next
  UTC midnight and `freeLimitCooldownMs`, and demoted. A plain HTTP 429 without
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
  remapped.
- A 400 naming an unsupported parameter removes that parameter for the model
  that rejected it (not for other models) and permits a bounded retry of the
  same model without cooling it.
- With `internalRetry` enabled (default), retryable failures are handled inside
  the `http.response` hook by re-issuing the request to the next eligible free
  model, so the host sees only the final outcome and does not consume its own
  retry budget. The plugin keeps trying eligible candidates until one succeeds
  or none remain available. When `internalRetry` is disabled, or when the
  in-process re-issue cannot be performed (network error or an aborted request),
  the original failure is returned to the host and the host retry path applies,
  including OpenCode's [built-in maximum attempt count](https://opencode.ai/docs/build/plugins/server/#retry-policy);
  in that case no full-pool traversal is guaranteed. Later plugins can also
  override retry decisions.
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

## Internal retry

When a model answers with a retryable failure, the plugin can re-issue the
request to the next free model inside the `http.response` hook. The host sees
only the final outcome: a successful response, or a plugin-synthesized
`free_rotate_no_free_model` error that includes the earliest recovery time when
no candidate can serve the request. This avoids the host's built-in retry loop
(the initial attempt plus 10 retries and the "Attempt N - Retrying" UI).

**Triggers** (the plugin tries another model):

- HTTP 429.
- Any status code whose response body matches the FreeUsageLimit text.
- 5xx responses.
- 408 (request timeout).
- 400/410 responses classified as model-unavailable.

**Does not trigger** (the original response is handed back unchanged, except the
unsupported-parameter case noted below):

- Context overflow, which is handed to the host for its own compaction/recovery.
- Unsupported-parameter 400: the named parameter is stripped for that model and
  the same model is retried, as before.
- Other 4xx responses.
- Ambiguous responses that cannot be attributed safely.
- Responses already synthesized by this plugin.

**Choosing the next model.** Selection uses the same rules as existing retry:
health-ordered candidates, context-window and image constraints (image remains
fail-closed), cooling models skipped, and title requests do not consume a turn
or pin the session. On success, stickiness follows the model that actually
served the request. Cooldown and fallback rules are unchanged.

**Safety.** The re-issue reuses the host request's headers (including
authentication) as an in-memory `Headers` copy only. Headers are passed through
`fetch` in memory and are never written to logs or state files; as defence in
depth, every log line passes through `redactSecrets()` before it reaches disk,
so even a stray header value would be redacted. The original request URL is
reused as-is, redirects are refused (`redirect: "error"`: a redirect makes the
re-issue fail and the original response is returned unchanged), and the
original request's abort signal is honored. The request is made with the host
runtime's `globalThis.fetch` and only affects the `opencode` provider.

**Fallback.** If the in-process `fetch` throws a network error, or the request
was already aborted, the plugin returns the original failed response to the
host unchanged. This preserves the host retry path as a safety net, including
cases where a streaming response fails only after it has started. The same
applies when no candidate can fit the request (an overflow candidate): the
oversized request is never re-issued to a model whose window cannot hold it;
that hand-off to the host's compaction stays with the host.

**Configuration.** `internalRetry` (boolean, default `true`) enables or disables
in-process re-issue. Set it to `false` to keep v0.4.x behavior.

## Attachments: images, PDFs, audio, video

Two different rules, because the host treats the two kinds differently.

**Images and unknown binaries are a hard gate.** A request that carries an
image (or any attachment that cannot be confirmed as text) is only ever sent
to a model whose catalog entry declares `image` input. A text-only model would
reject the whole request, and OpenCode does not degrade images for the model,
so the plugin never gambles: with no vision model available the request fails
with the explicit no-free-model error.

**PDF, audio and video are capability-first with a safe degradation.** The
request goes to a model that declares the matching input type (`pdf`, `audio`,
`video`) whenever one is available and not cooling; round-robin turns stay
inside that capable pool. Only when no capable model is available does the
plugin degrade: the attachment part is replaced by an explanatory note —
`NOTE: Attachment "report.pdf" was omitted because the selected model does not
accept pdf input. If its contents matter, open the file with the read tool or a
shell command; otherwise tell the user it could not be read inline.` — and the
request is sent to the next free model. The agent therefore knows a file exists
and how to read it from disk, instead of silently answering without it. Every
degradation is logged as `MEDIA_DEGRADE types=… to=… files=<type>:<name>`; the
attachment payload itself is never logged.

**The virtual model must declare the input types.** OpenCode decides whether
an attachment may travel based on the *selected* model's declared capabilities —
which is the `free-rotate` alias, before any routing happens. If the alias only
declares `text` and `image`, OpenCode replaces a PDF with its own note
(`ERROR: Cannot read "file.pdf" (this model does not support pdf input). Inform
the user.`) before the plugin ever sees the request, and no free model receives
the file — including models that do support PDFs. Declare the types you want
routed on the alias:

```json
"free-rotate": {
  "capabilities": {
    "input": ["text", "image", "pdf", "audio", "video"]
  }
}
```

**Estimates follow the billing driver, not the bytes.** Images use the
normalized upper bound (the host caps images at 2000×2000 ≈ 5.3k tokens; the
constant is 5500). PDFs are estimated per page at 2500 tokens: the page-tree
`/Count` is read when present (an outline's `/Count` is not mistaken for
pages), otherwise uncompressed page objects are counted, otherwise ~20 KB per
page is assumed — so a 50-page document is not mistaken for a single image.
Audio is ≈ bytes/512 and video ≈ bytes/3000 with a 4000-token floor; text
attachments are sized by their decoded bytes rather than treated as images.
Estimates lean slightly high on purpose: over-estimating only skips a model
that would have fit, while under-estimating causes a provider rejection and a
detour through compaction. When the request carries a pdf/audio/video
attachment and no capable model is available, the window filter uses the
*degraded* size (the attachment becomes a short note), so a large PDF does not
take the overflow hand-off when the degraded request fits. When nothing fits,
the overflow hand-off prefers a model that declares the needed media type and
has the widest window.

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
          "input": ["text", "image", "pdf", "audio", "video"],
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
registration in sync when changing tiers. The `input` list must also match the
plugin's registration (all five types): the host decides whether an attachment
may travel from the alias's declared input, and the plugin handles routing and
degradation for the types it declares.

## Configuration (optional)

Create `free-rotate.json` in the project's `.opencode/` directory or in the
global OpenCode config directory (`~/.config/opencode/free-rotate.json`):

```json
{
  "contextReserve": 32000,
  "unavailableCooldownMs": 1800000,
  "exclude": ["some-free-model"]
}
```

### Selection strategy

There is one strategy. Every new session takes the next model on a
health-ordered ring: recently successful models first (newest first), unknown
models next, models with a recent persistent failure (free-limit exhaustion or
"model is unavailable") last for 2 hours; transient failures cool only and
never demote. Demoted models are used only when nothing healthier is available.
`prefer` orders models inside the same health tier (unlisted models last, ties
by id) and `exclude` removes models entirely. The legacy `strategy` and
`explore` keys are ignored.

A session keeps its model until that model fails or is demoted; image and
context requirements are enforced, and cooling models are skipped. After a
failure the retry prefers the most recently successful candidate; otherwise it
continues from the next model on the ring.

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

### Multiple aliases (`aliases`)

By default the plugin registers one virtual model (`free-rotate`). You can
register additional aliases that share the same free pool, cooldowns, round-robin
ring, and stickiness, but declare a smaller context limit so the host compacts
earlier:

```json
{
  "aliases": [
    { "id": "free-rotate" },
    { "id": "free-rotate-200k", "context": 200000 }
  ]
}
```

Each entry needs an `id`; `context` and `output` are optional. Without `context`
an alias advertises the largest context in the current pool; with `context` the
limit is fixed (name shows e.g. `Free Rotate 200K`). Routing on a capped alias
uses `min(need + contextReserve, context)` as the fit threshold, so 200K pool
models are not filtered out for a 200K alias. If the request still exceeds every
candidate, the overflow hand-off (host compaction) applies as usual. Omitting
`aliases` falls back to a single `{ "id": autoModelID }`.

### Separate provider (`providerID`)

By default, virtual aliases are registered under the `opencode` provider, mixed
in with the real free models. You can optionally create a separate provider so
your virtual models appear in their own group in the model picker:

```json
{
  "providerID": "free-rotate",
  "aliases": [
    { "id": "free-rotate" },
    { "id": "free-rotate-200k", "context": 200000 }
  ]
}
```

When `providerID` is set, the plugin creates a separate provider via
`ctx.provider.transform` and registers the aliases under it. The provider entry
points **directly at the `opencode` aggregator's real endpoint** (read from
`ctx.provider.get({ providerID: "opencode" })`: `settings.baseURL` plus its
`headers`, e.g. `x-opencode-org-id`) and declares `integrationID: "opencode"`.
Because it is an instance of the `opencode` integration, the host attaches its
official credentials (session bearer token, `x-opencode-client`, session
affinity headers) to every request, so the free allowance is identical to
picking a free model in the picker. The plugin never rewrites the URL and never
touches auth headers — it only swaps the model name in the request body.

If the aggregator exposes no `baseURL`, the plugin logs
`SEPARATE_PROVIDER_NO_TARGET` and falls back to legacy registration under
`opencode`: aliases keep working, they just lose their own picker group.

> v0.5.6–v0.5.8 used a placeholder `baseURL` plus a URL rewrite in the
> `http.request` hook. That path could only send `x-opencode-org-id`, which the
> gateway treats as a non-official client: the allowance is tiny, and after a
> few dozen requests every model returns `FreeUsageLimit` while the same models
> still work in the picker. v0.5.9 replaces it with the canonical instance
> described above.

The `providerID` must be a non-empty string. When empty or omitted, aliases are
registered under `opencode` (legacy behavior).

403 `RegionError` responses ("This model is not available in your country")
are treated as a persistent per-model unavailability: the model gets the
unavailable cooldown ladder (30 min doubling to 24 h, 2 h health demotion) and
internal retry rotates to the next free model instead of returning the hard
error. Gateway headers are also cached in the plugin's state directory, so a
service instance whose `provider.get` omits them still creates the provider
entry with the last known gateway headers.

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
`aliases`, `providerID`, `shortCooldownMs`, `freeLimitCooldownMs`, `retryDelayMs`,
`contextReserve`, `catalogTtlMs`, `prefer`, `exclude`.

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
`opencode plugin add 'github:counterfactual5/opencode-free-rotate#v0.5.9'`.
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
- **Opt-in ordering via `prefer`**: Health and quota decide the order; `prefer` only breaks ties inside the same health tier. If you want specific model families (such as DeepSeek) tried earlier, list them first in the `prefer` array in `free-rotate.json`.
