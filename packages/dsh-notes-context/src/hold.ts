/** Rollover hold: a due pressure rollover waits while its notebook reminder is unanswered. */

/** A hold armed by the reminder, as the backend records it. */
export interface ArmedHold {
  /** Notebook revision when the reminder went out. */
  readonly revision: number
  /** Rollover boundary the hold belongs to, so later windows cannot inherit it. */
  readonly boundary: number
}

/** What the backend should do with one pressure rollover. */
export type HoldDecision =
  | { readonly action: 'compact'; readonly defers: 0 }
  | { readonly action: 'hold'; readonly defers: number }
  | { readonly action: 'expire'; readonly defers: 0 }

/** Inputs to {@link decideHold}. */
export interface HoldInputs {
  readonly hold: ArmedHold | undefined
  /** Master switch; when off, nothing is postponed. */
  readonly enabled: boolean
  readonly revision: number
  readonly defers: number
  /** Budget, from `HOLD_MAX_DEFERS`. */
  readonly maxDefers: number
  readonly aborted: boolean
}

/**
 * Compact when disabled/aborted/unheld or the notebook advanced past the hold;
 * expire once the deferral budget is spent; otherwise defer and count it.
 */
export function decideHold(inputs: HoldInputs): HoldDecision {
  if (!inputs.enabled || inputs.aborted || inputs.hold === undefined) {
    return { action: 'compact', defers: 0 }
  }
  if (inputs.revision > inputs.hold.revision) return { action: 'compact', defers: 0 }
  if (inputs.defers >= inputs.maxDefers) return { action: 'expire', defers: 0 }
  return { action: 'hold', defers: inputs.defers + 1 }
}
