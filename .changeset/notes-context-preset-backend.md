---
'dsh-notes-context': patch
---

Restore the plugin on DSH 0.2.3: inherit the base backend's dependency set (0.2.3 added `sessionProjections`, which left the engine unmountable and the reminder disabled), and take over the compaction backend an Agent's preset now owns instead of only mounting a profile-level one. A preset-composed session gets the notebook summarizer for `/compact`, context-overflow recovery and pressure alike, and the profile engine stands down for that Agent so the two cannot race.
