# OpenCode Free Rotate — release candidate

**Release candidate, not yet published.** No Git repository or npm package is
public; distribution commands are documented but unverified against a published
registry. Local directory installation has been verified against a real
isolated OpenCode CLI.

## What it is

An opt-in virtual model `opencode/free-rotate` for OpenCode V2 that selects
eligible free OpenCode models, keeps a session on its selected model, and
handles provider limits with cooldowns. It is not an OpenCode Go subscription
router and never falls back to a paid model.

## Verified behavior

- Runtime free-model discovery from OpenCode's live catalog (60s TTL,
  `model.updated` invalidation). Unknown pricing fails closed: the pool empties
  rather than routing to a paid model.
- Vision routing: image requests only go to models with confirmed `image`
  input; unknown attachment types are treated conservatively.
- Session stickiness, 429 `Retry-After` cooldowns persisted across restarts,
  non-recoverable 4xx neither retried nor cooled, all-cooling fails closed.
- Dynamic context window: the virtual model advertises the largest `context`
  among free models that are in the live catalog and not cooling down, capped by
  `contextLimit`. When the pool changes it is re-announced with
  `ctx.model.reload()`, so OpenCode sees the new window without a restart. The
  output limit is not advertised separately; each request is clamped to the
  selected model's own `output`.
- Tested offline in isolated environments (unit/integration checks, no real
  inference).

## Configuration (optional)

Create `free-rotate.json` in the project's `.opencode/` directory or in the
global OpenCode config directory (`~/.config/opencode/free-rotate.json`):

```json
{
  "contextLimit": 1048576,
  "prefer": ["deepseek-v4.1-flash-free"],
  "exclude": ["some-free-model"]
}
```

The virtual model advertises a **dynamic context window**, not a fixed one: the
largest `context` among free models that are currently available (in the live
catalog and not cooling down), capped by `contextLimit` (default `1048576`).
When no free model is available it advertises the cap, and never routes to a
paid model. The output limit is left to OpenCode's default; each request is
clamped to the selected model's own `output` (in `http.request`), so a model
that can only emit 32k never promises more.

The window is re-announced through `ctx.model.reload()` when the pool changes —
catalog refresh, a cooldown starting (429/5xx) or expiring — so OpenCode can
adjust compaction without a restart. A reload only happens when the computed
value actually changes.

Other keys: `shortCooldownMs`, `freeLimitCooldownMs`, `retryDelayMs`,
`contextReserve`, `catalogTtlMs`, `explore`, `prefer`, `exclude`.

## Install (local directory, verified)

```bash
# From this repository's directory, into your OpenCode config:
mkdir -p ~/.config/opencode/plugins/free-rotate
cp -R src/ ~/.config/opencode/plugins/free-rotate/
cp package.json ~/.config/opencode/plugins/free-rotate/
# Then start OpenCode (or /reload) and pick "Free Rotate" in /models.
```

Verified with an isolated OpenCode CLI (`--standalone`, temp `HOME`/`XDG_*`):
the alias appears in `opencode models` without touching user configuration.
Remove by deleting the `free-rotate` plugin directory and reloading; state
files live in `$XDG_STATE_HOME/opencode/free-rotate`.

## Distribution (Git / npm) — not published

Publishing to GitHub/npm is **not done and not verified**. When you publish,
prefer a pinned version over `@latest` (auto-update widens the supply chain).
`opencode plugin add <git-url-or-package>#<version>` is the intended command
but must be verified after publishing. `package.json` stays `private: true`
until you decide to publish.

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
- **Tailoring via `prefer`**: If you prefer specific model families for heavier coding tasks (such as DeepSeek), you can order them using the `prefer` array in your `free-rotate.json` configuration, letting you guide intelligence without the bloat of an external scoring engine.
