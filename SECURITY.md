# Security

This project is not yet ready for release or production use. Do not install the
current development snapshot as a security boundary.

## Reporting

Do not publish credentials, private prompts, or complete request logs in an
issue. A private vulnerability reporting channel must be established before the
first public release.

## Release requirements

- Missing or ambiguous pricing must never be treated as zero.
- Routing must not silently fall back to a paid model or subscription provider.
- Image requests must never be sent to a model without confirmed image support.
- Logs and release artifacts must not include credentials, request bodies,
  private state, user configuration, or local backups.
- Installation and removal must preserve unrelated OpenCode configuration.

Catalog metadata can be stale or incorrect. These precautions cannot guarantee
billing or provider privacy policies; users must verify their own account terms.
