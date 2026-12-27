---
'dsh-system-prompt-insertion': minor
---

Support DSH 0.4.0-rc.1: `engines.dsh` now covers `<0.5.0-0`, `0.4.0-rc.1` joins `dsh.compatibility.dshReleases`, and the `@deepseek-ai/cordis` peer also accepts `~4.3.0`.

No production code change was needed: 0.4 keeps the system-prompt registry and `renderPrompt`, the home-path helpers and the host webserver route registration this plugin uses. Verified by type-checking against the 0.4.0-rc.1 typings and by running the package suite (41 tests).
