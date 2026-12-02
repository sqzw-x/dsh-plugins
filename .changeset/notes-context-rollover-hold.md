---
"dsh-notes-context": minor
---

Bind the rollover to the notebook write instead of to a second token estimate.

- `holdUntilNotebook` (default on): at the pressure threshold the backend postpones the rollover until this window's notebook has been rewritten, so the checkpoint always carries what the model just wrote. The reminder and the rollover no longer run on two independent clocks — a provider usage report that disagrees with the local estimate can no longer move one past the other. Bounded at 4 deferrals; `context-overflow` recovery is never postponed.
- The reminder now has two tiers: an ignorable advance notice inside the pre-trigger band, and a binding hold at the trigger.
- The reminder and the `context_notes` tool description come from one source (`src/brief.ts`): they state why the notebook exists, which sections it needs, which tokens must survive verbatim, and the byte bound.
