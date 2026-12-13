---
'dsh-system-prompt-insertion': minor
---

Support DSH 0.3.0: `engines.dsh` widens to `>=0.2.0-rc.2 <0.4.0-0`, the `@deepseek-ai/cordis` peer also accepts 4.2.x, and both 0.3.0 releases join the compatibility map.

No code change was needed — the system-prompt registry, the host webserver routes and the home-path helpers are unchanged in 0.3.0. Verified by type-checking against the 0.3.0 typings and by running the package suite on the 0.3.0 packages (41 tests).
