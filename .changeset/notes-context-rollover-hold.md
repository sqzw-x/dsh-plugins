---
"dsh-notes-context": minor
---

Bind the rollover to the notebook write, drop the early "heads-up" reminder, collapse the two switches into one, and restore the stock summary when there is no notebook.

- **The rollover waits for the write.** At the pressure trigger the backend postpones compaction until this window's notebook has been rewritten. The reminder and the rollover no longer run on two independent clocks — a provider usage report that disagrees with the local estimate can no longer move one past the other. Bounded at 4 deferrals; `context-overflow` recovery is never postponed.
- **One switch instead of three.** `reminderEnabled` and `holdUntilNotebook` are removed; `enabled` now covers both halves. Asking for a notebook and waiting for it are one decision — exposing them separately only let a profile configure "asked but did not wait" (the reminder's tokens wasted) or "waited with nothing asking" (a rollover stuck behind a message that never arrives). **Profiles that set either removed key must drop it**; the loader rejects unknown keys.
- **No notebook now falls back to the built-in LLM summary** instead of writing a static template that says nothing was recorded. Replacing a whole shadowed span with "no notebook was recorded" is a truncation, not a compaction; the parent's one extra request is the better trade and is exactly the unmodified harness behaviour. A session that cannot call `context_notes` therefore degrades to stock behaviour.
- **Removed the pre-trigger advance tier**, together with the derived `lead` and `resolveReminderBand`/`resolveReminderLeadTokens`. It made the model write twice per window, its notes went stale over the whole lead before the boundary, and it could not stop a single step from crossing the entire band. The reminder now fires at the trigger itself and has no position to configure.
- **The full brief is sent once.** A deferred step repeats the ask as one line (~56 tokens) instead of re-sending the section skeleton (~328 tokens); four deferrals cost ~496 tokens instead of ~1 312.
- The reminder and the `context_notes` tool description come from one source (`src/brief.ts`): they state why the notebook exists, which sections it needs, which tokens must survive verbatim, and the byte bound.
