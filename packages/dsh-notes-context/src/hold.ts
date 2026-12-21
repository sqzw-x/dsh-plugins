/**
 * The rollover hold: the one place that decides whether a due compaction waits.
 *
 * ## What problem this solves
 *
 * A reminder and a rollover used to be two independent clocks. The reminder fired
 * from the pre-step token estimate; the rollover fired from whatever the backend
 * measured, which prefers the provider-reported usage when one is available. An
 * upstream usage report that disagrees with the local estimate — a known failure
 * mode when a provider's accounting is wrong — moves the second clock without
 * moving the first, and the gap between them is exactly the window in which a
 * rollover banks a notebook that was written before the last batch of work.
 *
 * The hold closes that gap by removing the second clock's independence: once the
 * model has been told "write now, the rollover is waiting", the rollover really
 * does wait. Whatever the two sides disagree about in token counting stops
 * mattering, because the order is decided by an event, not by an estimate.
 *
 * ## Why the decision is a pure function
 *
 * Every interesting case is about counter state — an answered hold, a stale hold
 * from a previous window, a model that never writes. Keeping them in one pure
 * function means they are stated once, tested directly, and cannot drift into two
 * subtly different answers between the reminder and the backend.
 *
 * @module dsh-notes-context/hold
 */

/** A hold armed by the reminder, as the backend records it. */
export interface ArmedHold {
  /** Notebook revision that was current when the reminder went out. */
  readonly revision: number
  /** Rollover boundary the hold belongs to, so a later window cannot inherit it. */
  readonly boundary: number
}

/** What the backend should do with one pressure rollover. */
export type HoldDecision =
  /** The writer caught up, or never had to: compact now. */
  | { readonly action: 'compact'; readonly defers: 0 }
  /** Postpone this rollover; the write has not landed yet. */
  | { readonly action: 'hold'; readonly defers: number }
  /** The budget is spent; compact with whatever notebook exists. */
  | { readonly action: 'expire'; readonly defers: 0 }

/** Everything {@link decideHold} reads. */
export interface HoldInputs {
  /** The armed hold, or `undefined` when none is armed. */
  readonly hold: ArmedHold | undefined
  /** The plugin's master switch; off means an armed hold must not postpone anything. */
  readonly enabled: boolean
  /** Notebook revision currently on record. */
  readonly revision: number
  /** Consecutive rollovers already postponed for this hold. */
  readonly defers: number
  /** Budget, from `HOLD_MAX_DEFERS`. */
  readonly maxDefers: number
  /** The turn's cancellation signal. */
  readonly aborted: boolean
}

/**
 * Decide whether a pressure rollover waits for the notebook.
 *
 * Ordered so each early return states its own reason:
 *
 * 1. Disabled, aborted, or no hold — nothing to consider.
 * 2. The notebook moved past the held revision — the writer answered, compact
 *    now. This is the case the whole mechanism exists for.
 * 3. Budget spent — expire. A model that will not write must not be able to
 *    postpone indefinitely and overflow the window.
 * 4. Otherwise postpone, and count it.
 *
 * @param inputs - hold, current notebook revision, deferral count, and limits.
 * @returns the decision plus the deferral count to store.
 */
export function decideHold(inputs: HoldInputs): HoldDecision {
  if (!inputs.enabled || inputs.aborted || inputs.hold === undefined) {
    return { action: 'compact', defers: 0 }
  }
  if (inputs.revision > inputs.hold.revision) return { action: 'compact', defers: 0 }
  if (inputs.defers >= inputs.maxDefers) return { action: 'expire', defers: 0 }
  return { action: 'hold', defers: inputs.defers + 1 }
}
