---
'dsh-notes-context': minor
---

Support DSH 0.4.0-rc.1: `engines.dsh` now covers `<0.5.0-0`, `0.4.0-rc.1` joins `dsh.compatibility.dshReleases`, and the optional `@deepseek-ai/cordis` peer accepts `~4.3.0`.

Migration for the 0.4 compaction changes:

- `MessageSourceMap` is now augmented on `@deepseek-ai/dsh-llm/types` instead of the package root, as required by the 0.4 LLM type-map declaration change.
- DSH 0.4's `compaction-basic` defaults `retainTail` to `false` (quoted recent dialogue). This plugin now defaults `retainTail: true` on hosts that expose the key, keeping `keepRecentTokens` and direct `retainTokens`/`retainRatio` verbatim-tail semantics; an explicit `retainTail: false` is preserved.
- The pressure trigger mirror follows DSH 0.4's formula, which no longer subtracts the routed request's output reservation; a resolved config without `retainTail` is recognized as the 0.3 shape and keeps the legacy deduction.
- The `summarize` input mirror was updated for 0.4's `RequestMessage` messages and `inputTokens`, and the docs/settings copy reflect the new compaction defaults and removed `compactionRetries`.

Verified against the 0.4.0-rc.1 typings and the full package test suite.
