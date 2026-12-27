---
'dsh-lan-link': minor
---

Support DSH 0.4.0-rc.1: `engines.dsh` now covers `<0.5.0-0` and `0.4.0-rc.1` joins `dsh.compatibility.dshReleases`.

No production code change was needed: 0.4 keeps the host webserver route registration, the `webserver/entry-url` event, the shell environment registration, the profile context and the config editor seams this plugin uses, and the host-claim flag still exists in the served connection bundle. Verified by type-checking against the 0.4.0-rc.1 typings and by running the package suite (39 tests).
