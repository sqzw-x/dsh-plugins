---
'dsh-focus-notify': patch
---

Fix the plugin never loading on DSH 0.2.3+. The session status table moved out of the `uiSession` service into the separate `uiSession.sessionStatus` service (`@deepseek-ai/dsh-client-ui-session-status`), and reading the old field through the service proxy now throws `cannot get property "uiSession.sessionStatus" without inject` during `apply` — so no notification was ever posted. The table is now resolved by its own service name, with the 0.2.2 field kept as a fallback, so one build serves both lines without an `inject` edge that would strand older hosts. `dsh.client.inject` gains the provider package, and the declared range now covers DSH 0.3.0 (`<0.4.0-0`) with the optional cordis peer accepting 4.2.x.
