import {
  TURN_CAP_WARNING_MIN_CAP,
  turnCapChecklist,
  turnCapWarningSteps,
  wrapupNudge,
} from '../agent/nudges'
import { RunLedger, withRecord } from '../agent/run-ledger'
import type { AgentLoopOptions } from '../agent/types'
import type { ToolResult } from '../tools/types'

/**
 * What a hosted operator's tool results say about the run they belong to.
 *
 * The local loop sees every tool result between model turns and acts on it there: a report ask
 * that timed out parks the run, end_task stops it, the deadline warning goes in before the next
 * inference. A hosted harness runs its own loop, so the only place egirl sees a run in flight is
 * the tool call it serves. These are the same three signals, read from that one place.
 */
export interface RunSignals {
  /** A tool asked for input that never came (report mode=ask timed out). */
  awaitingInput: boolean
  /** A tool ended the run (end_task); its content is the run's reply. */
  ended?: string
  /** The deadline warning has gone out and the deadline has not moved since. */
  wrapupWarned: boolean
  /** Steps the harness has taken that called tools: what its turn cap counts. */
  steps: number
  /** Tool calls served (or refused): what a Codex run's cap counts. */
  calls: number
  /** The turn-cap checklist has gone out. */
  capWarned: boolean
  /** The run reached its cap: tools are refused from here and the reply is a wrap-up. */
  capReached: boolean
  /** The run kept going past its cap and was stopped. */
  capStopped: boolean
  /** What the run's tools reported, handed to its wrap-ups. */
  ledger: RunLedger
  /** Images the run's tools saved for the user (generate_image), named at the end of the reply. */
  images: string[]
}

export function createRunSignals(): RunSignals {
  return {
    awaitingInput: false,
    wrapupWarned: false,
    steps: 0,
    calls: 0,
    capWarned: false,
    capReached: false,
    capStopped: false,
    ledger: new RunLedger(),
    images: [],
  }
}

/**
 * The turn-cap checklist, once, on the first tool result inside the warning window: the local
 * loop's warning, carried the only way into a turn the harness is running. `maxTurns`
 * undefined (an unbounded run) gets none.
 *
 * A cap on steps is counted by `signals.steps`, a step counted as it starts. A cap on tool calls
 * passes `call`, the number of the call this result answers: counting calls, a batch of parallel
 * calls cannot carry the run past the window before a result says so, as it can counting turns.
 */
export function capNote(
  signals: RunSignals,
  maxTurns: number | undefined,
  call?: number,
): string | undefined {
  if (maxTurns === undefined || maxTurns < TURN_CAP_WARNING_MIN_CAP || signals.capWarned) {
    return undefined
  }
  const window = turnCapWarningSteps(maxTurns)
  const left = maxTurns - (call ?? signals.steps)
  // A started step is still to finish; a served call is done.
  if (call === undefined ? left >= window : left > window) return undefined
  signals.capWarned = true
  const unit = call === undefined ? 'step' : 'tool call'
  return withRecord(turnCapChecklist(Math.max(0, left), maxTurns, unit), signals.ledger)
}

/** Fold one tool result into the run's signals. True when this result ended the run. */
export function noteResult(signals: RunSignals, result: ToolResult): boolean {
  if (result.awaitingInput) signals.awaitingInput = true
  if (result.images) signals.images.push(...result.images)
  if (!result.endRun || signals.ended !== undefined) return false
  signals.ended = result.endRun.content
  return true
}

/**
 * The deadline warning, once, on the first tool result inside the wrap-up margin; an
 * extension that moves the deadline back out re-arms it. The local loop's warning is a user
 * turn before the next inference; here it rides on a tool result, which is the only way into a
 * turn the harness is running. A run that calls no tool inside the margin gets no warning and
 * meets the hard timeout as it would anyway.
 */
export function wrapupNote(
  signals: RunSignals,
  options: Pick<AgentLoopOptions, 'deadline' | 'wrapupMarginMs' | 'extraTools'>,
  now = Date.now(),
): string | undefined {
  const deadline = typeof options.deadline === 'function' ? options.deadline() : options.deadline
  if (!deadline) return undefined
  const margin = options.wrapupMarginMs ?? 7 * 60_000
  if (signals.wrapupWarned && now < deadline - margin) signals.wrapupWarned = false
  if (signals.wrapupWarned || now < deadline - margin) return undefined
  signals.wrapupWarned = true
  const minutesLeft = Math.max(1, Math.round((deadline - now) / 60_000))
  const nudge = wrapupNudge(minutesLeft, {
    extension: options.extraTools?.has('request_extension') ?? false,
    endTask: options.extraTools?.has('end_task') ?? false,
  })
  return withRecord(nudge, signals.ledger)
}
