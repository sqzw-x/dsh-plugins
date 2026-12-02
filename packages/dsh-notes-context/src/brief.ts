/**
 * The one description of what the notebook is FOR.
 *
 * Both model-facing surfaces that ask for a notebook — the `context_notes` tool
 * schema and the approaching-rollover reminder — read their wording from here,
 * so an improvement to the brief reaches every place the model is told what to
 * write. Keeping one copy is not tidiness: the two surfaces are read at
 * different moments (cold tool catalog vs. hot pressure boundary) and a model
 * that only ever sees the reminder must get the same account of the purpose as
 * one that only ever reads the schema.
 *
 * ## Why the brief is written this way
 *
 * The upstream compaction instruction (`dsh-compaction-basic/src/summarizer.ts`)
 * can afford a long structured directive because it runs as the final user
 * message of a dedicated summarization call whose only job is condensing. This
 * plugin's writer is the WORKING model, mid-task, so the brief has to carry the
 * same two pieces of information in the fewest tokens that still land:
 *
 * 1. **Purpose.** A rollover replaces every message older than the retained tail
 *    with one checkpoint built from this text. Anything not written down and not
 *    cited by a `#seq` pointer stops being visible. That is the fact a model
 *    otherwise has no way to know, and the reason a vague notebook degrades the
 *    session it was meant to protect.
 * 2. **Shape.** A fixed section list, because "save your state" produces prose
 *    recaps while "fill these sections" produces a resume-able index. The list
 *    mirrors upstream's checkpoint sections, adapted to what this plugin can
 *    actually offer: upstream has no raw-history reader, so its summary must
 *    CONTAIN the detail; here the detail can stay in the log and the notebook can
 *    cite it instead of copying it.
 *
 * The fidelity rules (exact paths, commands, error strings, identifiers, numbers,
 * and the user's own corrections verbatim) are upstream's and are kept because
 * they are what makes a checkpoint actionable rather than merely plausible.
 *
 * @module dsh-notes-context/brief
 */

/**
 * The section skeleton a notebook should follow.
 *
 * Order is deliberate: what was asked, where it stands, what it touched, why,
 * what is stuck, what is next, and where the evidence lives. A model may add
 * sections; dropping one tells the reader the section was empty.
 */
export const NOTEBOOK_SECTIONS = [
	'## Current Task — what the user asked for, in their words where the wording matters',
	'## State — what is done, verified, or still assumed; what was reverted',
	'## Files — exact paths, what changed, what still needs changing',
	'## Decisions — choices, their reasons, constraints, corrections the user made',
	'## Open Problems — errors verbatim, what was tried, what is blocked',
	'## Next Steps — the immediate next action',
	'## Pointers — #seq ranges worth re-reading in full instead of copying here',
] as const

/** The skeleton as one block, ready to embed in a reminder. */
const SECTION_BLOCK = NOTEBOOK_SECTIONS.join('\n')

/**
 * The fidelity rules. Short because they are repeated at a hot boundary, and
 * because each one names a concrete token class the model must not paraphrase:
 * a summary that loses a path or an error string costs the resumed session more
 * than the tokens it saved.
 */
const FIDELITY_RULES = [
	'Terse bullets, not prose. Keep exact paths, commands, error strings, identifiers, numbers, and the user\'s own corrections word for word.',
	'The notebook REPLACES the previous one — carry forward what is still true, drop what is stale, never append.',
].join('\n')

/**
 * The `context_notes` tool description.
 *
 * Written as an answer to "what is this for", not as a parameter manual: the
 * call shapes are one sentence at the end, because a model that knows why the
 * notebook exists picks the right shape on its own.
 */
export const NOTEBOOK_TOOL_DESCRIPTION = [
	'Your persistent notebook: the notes that carry this task across a context rollover.',
	'When the conversation grows past the window, older messages are replaced by one checkpoint built from this text — everything from that span stops being visible until you read it back with context_history. So write it the way you would brief a competent colleague who has the last few thousand tokens of this conversation and nothing else.',
	'',
	'Cover, as terse bullets:',
	SECTION_BLOCK,
	'',
	FIDELITY_RULES,
	'Prefer a `#seq` pointer over a copied log or file body: the log is still readable, and a pointer does not go stale.',
	'',
	'Call with no `text` to read the notebook, with `text` to replace it wholesale, or with an empty `text` to clear it.',
].join('\n')

/**
 * Which of the two reminders is due.
 *
 * There is exactly one moment at which this plugin asks for a notebook: the
 * rollover is already due, and the backend is postponing it until the write
 * lands. A separate early "heads-up" tier was removed — it made the model write
 * twice per window (the hold re-asks anyway) and the notes it produced went stale
 * again over the whole lead before the boundary arrived.
 *
 * - `hold` — the first ask of the window, carrying the full brief.
 * - `nudge` — a later step of the SAME hold. The model has already been told
 *   everything, so repeating the brief would cost a few hundred tokens per step
 *   and read as "this is the message I already handled". Naming the changed
 *   state — still held — is both cheaper and more likely to be acted on.
 */
export type ReminderKind = 'hold' | 'nudge'

/**
 * Compose a reminder body.
 *
 * The first ask of a window carries the whole brief; every later step of the same
 * hold carries one line. Repeating the brief was the alternative, and it is worse
 * on both counts: a few hundred tokens per step against roughly forty, and the
 * same text arriving again reads as a message already dealt with rather than as
 * an outstanding obligation.
 *
 * @param kind - first ask or a repeat of the same hold, see {@link ReminderKind}.
 * @param maxBytes - the configured notebook byte bound, stated so the model can
 *   budget the text instead of discovering the cap through a rejected write.
 * @returns the reminder text, unwrapped: the caller frames it as its own message.
 */
export function reminderText(kind: ReminderKind, maxBytes: number): string {
	if (kind === 'nudge') {
		return [
			'<context-window-reminder>',
			'Compaction is still held: the notebook has not been rewritten since the rollover became due.',
			`Call context_notes now with the complete replacement text (limit ${String(maxBytes)} bytes).`,
			'</context-window-reminder>',
		].join('\n')
	}
	return [
		'<context-window-reminder>',
		'Your context is over the rollover threshold and compaction is being HELD for you.',
		'The next step will replace everything older than the recent tail with one checkpoint built from your notebook, and this is the last step before that happens.',
		'Anything not written below — and not cited by a `#seq` pointer into context_history — stops being visible to you after this step.',
		'',
		`Call context_notes now with the complete replacement text (limit ${String(maxBytes)} bytes), then continue the task. This is not optional: the rollover waits for this call.`,
		'',
		SECTION_BLOCK,
		'',
		FIDELITY_RULES,
		'</context-window-reminder>',
	].join('\n')
}
