---
'dsh-focus-notify': minor
---

Support DSH 0.4.0-rc.1: `engines.dsh` now covers `<0.5.0-0`, `0.4.0-rc.1` joins `dsh.compatibility.dshReleases`, and the optional `@deepseek-ai/cordis` peer accepts `~4.3.0`.

The client resolves the renamed `uiSession:sessionStatus` associated service key first and keeps the 0.3 `uiSession.sessionStatus` key and the pre-0.2.3 `uiSession.sessionStatus` field as fallbacks, so it no longer depends on the dot-to-colon compatibility shim. Verified against the 0.4.0-rc.1 typings and the full package test suite.
