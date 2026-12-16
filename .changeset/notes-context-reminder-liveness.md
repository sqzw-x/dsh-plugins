---
'dsh-notes-context': patch
---

Restore the rollover reminder on mid-turn pre-steps: the full-brief first ask was computed and its hold armed, but discarded because the listener read `decision.messages` after `await next()` — an outer prepended listener (time-context) appends its snapshot after that point. Decide turn liveness from the payload's `step` instead, roll back an undelivered first-step plan, stop nudging after an expired hold (`hasHold`), and keep the window's 'already asked' mark across an answered write so a fresh hold cannot be re-armed against the notebook just rewritten.
