---
'dsh-lan-link': minor
---

Profile-scoped state, a Web settings page, and DSH 0.2.3 compatibility.

- The link file now belongs to the running profile: a relative `fileName` resolves under the profile directory (an absolute one is used as given). Two profiles no longer overwrite one file, and the `# owner:` line names the writer.
- The plugin removes its own file on shutdown, so a stale file no longer advertises a credential that died with the process.
- The launch token is read through `connection.authenticatedUrl()` on older harnesses and through the `webserver/entry-url` event on 0.2.3+, where the Connection service lost that accessor; the gateway's session minting follows the same path.
- New LAN settings page in the Web UI: enable the gateway, pick the interface and port, and edit the allowed CIDR ranges. Saves go through the host config editor into the profile patch and the row reloads.
- `/dsh-lan-link/state` and `/dsh-lan-link/config` routes, same-origin guarded, JSON only, bounded bodies.
- The gateway keeps the configured port/allow list while it is switched off, so toggling it back on does not reset them.
