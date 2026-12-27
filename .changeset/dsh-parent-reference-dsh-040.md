---
'dsh-parent-reference': minor
---

Support DSH 0.4.0-rc.1: `engines.dsh` becomes `>=0.3.0-rc.2 <0.5.0-0`, `0.4.0-rc.1` joins `dsh.compatibility.dshReleases`, and the optional `@deepseek-ai/cordis` peer also accepts `~4.3.0`.

On DSH 0.4, when a Session selects a remote execution host, parent-relative queries fall back to the stock provider instead of resolving paths against the local filesystem; local workspaces keep the parent-relative completion. The working-directory test double now provides the `get`/`host` methods the 0.4 provider interface calls, and the package suite passes against the 0.4.0-rc.1 packages.
