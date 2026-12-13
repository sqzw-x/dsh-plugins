---
'dsh-lan-link': minor
---

Support DSH 0.3.0: `engines.dsh` widens to `>=0.2.1-rc.2 <0.4.0-0` and both 0.3.0 releases join the compatibility map.

No code change was needed — the host webserver routes, the `webserver/entry-url` event, the connection accessor and the profile patch writer are unchanged in 0.3.0. Verified by type-checking against the 0.3.0 typings and by running the package suite on the 0.3.0 packages (39 tests).
