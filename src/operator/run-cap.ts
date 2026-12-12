import type { ToolResult } from '../tools/types'

/**
 * A hosted operator's turn cap, enforced where egirl sees the run: the tool calls it serves.
 *
 * The harness's own stop (Claude's maxTurns, an interrupt on Codex) ends the run mid-step, so
 * the model never gets a turn to write its reply and the run comes back with nothing. The local
 * loop forces a final summary turn at its cap; this is the same idea, carried the only way into
 * a turn the harness is running. The calls up to the cap run; the one that reaches it says so,
 * and every call after it is refused with a tool result telling the model to write its reply.
 * Only a model that keeps calling past a small grace allowance, or that has not finished within
 * a time budget, is stopped outright.
 *
 * What the cap counts depends on the harness. Claude's SDK counts steps (model turns), which a
 * hosted session sees as tool-call batches; Codex has no cap of its own, so egirl counts tool
 * calls, several of which make up one model turn.
 */

export type CapUnit = 'step' | 'tool call'

export interface RunCap {
  max: number
  unit: CapUnit
}

/** Refused steps or calls past the cap before the run is stopped outright. */
export const CAP_GRACE = 3

/** Once the cap is reached, how long the model gets to write its reply before it is stopped. */
export const CAP_WRAPUP_MS = 3 * 60_000

/** Run it, run it and say it was the last, refuse it, or refuse it and stop the run. */
export type CapVerdict = 'run' | 'last' | 'refuse' | 'stop'

/** What to do with a call that is the `count`th step or tool call of the run. */
export function capVerdict(count: number, cap: RunCap): CapVerdict {
  if (count < cap.max) return 'run'
  if (count === cap.max) return 'last'
  return count - cap.max > CAP_GRACE ? 'stop' : 'refuse'
}

/** "30-tool-call limit", or "30-turn limit" for a cap that counts steps, as Claude's SDK names it. */
export function capLimitName(cap: RunCap): string {
  return `${cap.max}-${cap.unit === 'step' ? 'turn' : 'tool-call'} limit`
}

/** The reply's stand-in when the run stopped at its cap without writing one. */
export function capPlaceholder(cap: RunCap): string {
  return `(Stopped at the ${capLimitName(cap)} before writing a reply.)`
}

/** Rides on the result of the call that reached the cap. */
export function capReachedNote(cap: RunCap): string {
  return `[System: that was the last ${cap.unit} this run allows (${cap.max}). Do not call any more tools; they will be refused. Write your final reply now: what you did, what is verified, what is left, and that the run can be continued.]`
}

/** What a call past the cap gets instead of running. */
export function capRefusal(cap: RunCap): ToolResult {
  const what = cap.unit === 'step' ? 'Step' : 'Tool'
  return {
    success: false,
    output: `${what} limit reached (${cap.max} ${cap.unit}s). This call was not run. Don't call more tools; write your final reply now: what you did, what's verified, what's left.`,
  }
}
