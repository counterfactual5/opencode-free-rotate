# Security

Public releases exist on GitHub (v0.3.x–v0.4.x). The plugin only routes to
explicitly zero-priced OpenCode models and never falls back to a paid model, but
catalog pricing may be stale or incorrect and cannot guarantee a zero bill —
verify provider terms before sending sensitive content.

## Reporting

Do not publish credentials, private prompts, or complete request logs in an
issue. No private vulnerability reporting channel has been established yet;
the maintainer needs to decide whether to add one.

## Release requirements

- Missing or ambiguous pricing must never be treated as zero.
- Routing must not silently fall back to a paid model or subscription provider.
- Image requests must never be sent to a model without confirmed image support.
- Logs and release artifacts must not include credentials, request bodies,
  private state, user configuration, or local backups.
- Installation and removal must preserve unrelated OpenCode configuration.

Catalog metadata can be stale or incorrect. These precautions cannot guarantee
billing or provider privacy policies; users must verify their own account terms.
