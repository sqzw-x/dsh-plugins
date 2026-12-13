---
'dsh-notes-context': minor
---

Support DSH 0.3.0 (verified on 0.3.0-alpha.1 and 0.3.0-rc.1): `engines.dsh` becomes `>=0.2.1-rc.2 <0.4.0-0`, the optional `@deepseek-ai/cordis` peer also accepts 4.2.x, and both 0.3.0 releases join the compatibility map.

No production code change was required: the compaction service and its `summarize` hook, the preset's isolated `compaction` group, `agentPresets.serviceFor`, the token meter, the tools registry and the Session surface this package reads are unchanged in 0.3.0. That was checked by type-checking the sources against the 0.3.0 typings, by running the engine/preset probe on the 0.3.0 packages, and by a notebook round-trip on a real 0.3.0 Session.

The test harness moved with the baseline: Sessions are built through `SessionStore.prepare`/`enter`/`announce` over array-backed SessionData, appends use the `[type, data, opts]` tuple form, and the engine contexts supply a `sessionProjections` stub (the base backend's constructor now registers a projection). `@deepseek-ai/dsh-session-data` and `@deepseek-ai/dsh-session-store` join the catalog for that.
