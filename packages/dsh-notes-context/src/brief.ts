/**
 * The single description of what the notebook is for, shared by the tool schema
 * and the rollover reminder. The model writes it mid-task, so keep the brief
 * token-cheap; the fidelity rules keep checkpoints actionable.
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

const SECTION_BLOCK = NOTEBOOK_SECTIONS.join('\n')

const FIDELITY_RULES = [
  "Terse bullets, not prose. Keep exact paths, commands, error strings, identifiers, numbers, and the user's own corrections word for word.",
  'The notebook REPLACES the previous one — carry forward what is still true, drop what is stale, never append.',
].join('\n')

export const NOTEBOOK_TOOL_DESCRIPTION = [
  'Your persistent notebook: the notes that carry this task across a context rollover.',
  'When the conversation grows past the window, answered history is replaced by one checkpoint built from this text — only whatever recent messages the host retains or quotes remain visible, and everything else in that span must be read back with context_history. So write it the way you would brief a competent colleague who has at most a short recent excerpt and nothing else.',
  '',
  'Cover, as terse bullets:',
  SECTION_BLOCK,
  '',
  FIDELITY_RULES,
  'Prefer a `#seq` pointer over a copied log or file body: the log is still readable, and a pointer does not go stale.',
].join('\n')

/** First ask (`hold`) carries the full brief; `nudge` repeats only the held state. */
export type ReminderKind = 'hold' | 'nudge'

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
    'The next step will replace the answered history with one checkpoint built from your notebook, and this is the last step before that happens.',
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
