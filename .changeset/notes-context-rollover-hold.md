---
"dsh-notes-context": minor
---

Bind the rollover to the notebook write, and drop the early "heads-up" reminder.

- **The rollover now waits for the write.** At the pressure trigger the backend postpones compaction until this window's notebook has been rewritten (`holdUntilNotebook`, default on). The reminder and the rollover no longer run on two independent clocks — a provider usage report that disagrees with the local estimate can no longer move one past the other. Bounded at 4 deferrals; `context-overflow` recovery is never postponed.
- **Removed the pre-trigger advance tier**, together with the derived `lead` and `resolveReminderBand`/`resolveReminderLeadTokens`. It made the model write twice per window, its notes went stale over the whole lead before the boundary, and it could not stop a single step from crossing the entire band. The reminder now fires at the trigger itself and has no position to configure.
- **The full brief is sent once.** A deferred step repeats the ask as one line (~56 tokens) instead of re-sending the section skeleton (~328 tokens); four deferrals cost ~496 tokens instead of ~1 312.
- The reminder and the `context_notes` tool description come from one source (`src/brief.ts`): they state why the notebook exists, which sections it needs, which tokens must survive verbatim, and the byte bound.
