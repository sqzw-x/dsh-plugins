---
'dsh-notes-context': minor
---

Support DSH 0.4.0-rc.1: `engines.dsh` now covers `<0.5.0-0`, `0.4.0-rc.1` joins `dsh.compatibility.dshReleases`, the optional `@deepseek-ai/cordis` peer accepts `~4.3.0`, and the runtime `@deepseek-ai/cosmokit` import is declared as a peer.

Migration for the 0.4 compaction changes:

- `MessageSourceMap` is now augmented on `@deepseek-ai/dsh-llm/types` instead of the package root, as required by the 0.4 LLM type-map declaration change.
- DSH 0.4's `compaction-basic` defaults `retainTail` to `false` (quoted recent dialogue). This plugin now defaults `retainTail: true` on hosts that expose the key, keeping `keepRecentTokens` and direct `retainTokens`/`retainRatio` verbatim-tail semantics; an explicit plugin-row `retainTail: false` is preserved. When this row leaves retention silent, a preset with tuned retention/quote settings keeps that tuning; a stock preset gets the plugin's tail-retaining default.
- The pressure trigger mirror follows DSH 0.4's formula, which no longer subtracts the routed request's output reservation; a resolved config without `retainTail` is recognized as the 0.3 shape and keeps the legacy deduction.
- The `summarize` input mirror was updated for 0.4's `RequestMessage` messages and optional `inputTokens`; notebook projection sizing still uses the shadowed messages rather than the full request total. The default rollover template and model-facing tool/reminder copy are layout-neutral for both retention forms, and the docs/settings copy describe the token-budgeted (not message/turn-count) retention semantics, the upstream-generated `<recent-messages>` quote, the new compaction defaults, and removed `compactionRetries`.

Verified against the 0.4.0-rc.1 typings and the full package test suite, including real 0.4 compaction transactions for both `retainTail` modes and preset-takeover retention cases.
