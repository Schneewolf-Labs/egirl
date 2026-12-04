/**
 * Collapse a log line that repeats into a count and the occasional summary.
 *
 * A long-running `serve` logs the same few lines for days: a heartbeat every 30 minutes, a
 * failing MCP poll every 2 minutes. Printed verbatim they bury everything else in the log file.
 *
 * The rule, per key (level + category + exact message):
 * - A line is a repeat if the same key was last seen less than its repeat window ago (2 h for
 *   info, 30 min for warn and error). A repeat is counted, not printed. A line that recurs less
 *   often than that is never a repeat and prints as itself.
 * - While repeats keep coming, a summary goes out at the summary cadence (every 6 h for info,
 *   every 15 min for warn and error): `… still happening: ×7 since …`. Routine lines are grouped
 *   hard; a persistent failure stays visible in a log file.
 * - When the key goes quiet for a whole repeat window, or the category prints something else, or
 *   the process exits, the leftover count goes out as `… ×N more since …`.
 *
 * Summaries are written as new lines, never by rewriting an earlier one in place, even on a TTY:
 * the logger cannot tell whether anything else wrote to the terminal since its last line (Bun's
 * `console.*` does not go through `process.stderr.write`, child processes write to the fd
 * directly, and on a terminal stdout and stderr share the screen with the REPL prompt), and a
 * cursor-up over someone else's line corrupts the output.
 */

import type { LogLevel } from './logger'

const MINUTE = 60 * 1000

/** The longest quiet gap after which the same line still counts as a repeat. */
const REPEAT_WINDOW_MS: Record<'info' | 'warn' | 'error', number> = {
  info: 120 * MINUTE,
  warn: 30 * MINUTE,
  error: 30 * MINUTE,
}

/** How often a `still happening` summary goes out while repeats continue. Failures stay loud. */
const SUMMARY_EVERY_MS: Record<'info' | 'warn' | 'error', number> = {
  info: 360 * MINUTE,
  warn: 15 * MINUTE,
  error: 15 * MINUTE,
}

/** Past this many remembered keys, quiet keys are forgotten on the next printed line. */
const SWEEP_AT = 256

export interface CollapsedLine {
  level: LogLevel
  category: string
  message: string
}

interface Run extends CollapsedLine {
  window: number
  cadence: number
  lastSeen: number
  lastOutput: number
  pending: number
  firstPending: number
}

export type Schedule = (fn: () => void, ms: number) => () => void

export interface CollapserDeps {
  emit: (line: CollapsedLine) => void
  now: () => number
  schedule: Schedule
}

export function isCollapsible(level: LogLevel): level is 'info' | 'warn' | 'error' {
  return level !== 'debug'
}

/** `HH:MM:SS`, UTC, matching the clock in the log line prefix. */
function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19)
}

export class RepeatCollapser {
  private runs = new Map<string, Run>()
  private cancelTimer: (() => void) | undefined

  constructor(private deps: CollapserDeps) {}

  /**
   * Offer a line about to be logged. Returns true when it is a repeat and must not be printed;
   * otherwise it may first emit summaries that belong before it.
   */
  offer(level: 'info' | 'warn' | 'error', category: string, message: string): boolean {
    const now = this.deps.now()
    const key = `${level}\u0000${category}\u0000${message}`
    const run = this.runs.get(key)

    if (run && now - run.lastSeen < run.window) {
      if (run.pending === 0) run.firstPending = now
      run.pending++
      run.lastSeen = now
      if (now - run.lastOutput >= run.cadence) this.summarize(run, 'still', now)
      this.arm()
      return true
    }

    this.notePrinted(category)
    this.runs.delete(key)
    this.runs.set(key, {
      level,
      category,
      message,
      window: REPEAT_WINDOW_MS[level],
      cadence: SUMMARY_EVERY_MS[level],
      lastSeen: now,
      lastOutput: now,
      pending: 0,
      firstPending: 0,
    })
    if (this.runs.size > SWEEP_AT) this.sweep(now)
    return false
  }

  /** A line is about to print in `category`: its pending counts go out first, so order holds. */
  notePrinted(category: string): void {
    const now = this.deps.now()
    for (const run of this.runs.values()) {
      if (run.category === category && run.pending > 0) this.summarize(run, 'more', now)
    }
  }

  /** Summarize every key that has gone quiet for a whole repeat window, and forget it. */
  flushDue(): void {
    this.sweep(this.deps.now())
  }

  /** Summarize everything pending. For process exit. */
  flushAll(): void {
    const now = this.deps.now()
    for (const run of this.runs.values()) {
      if (run.pending > 0) this.summarize(run, 'more', now)
    }
    this.cancelTimer?.()
    this.cancelTimer = undefined
  }

  private sweep(now: number): void {
    for (const [key, run] of this.runs) {
      if (now - run.lastSeen < run.window) continue
      if (run.pending > 0) this.summarize(run, 'more', now)
      this.runs.delete(key)
    }
  }

  private summarize(run: Run, kind: 'still' | 'more', now: number): void {
    const span = `since ${clock(run.firstPending)} (last ${clock(run.lastSeen)})`
    const suffix =
      kind === 'still' ? `still happening: ×${run.pending} ${span}` : `×${run.pending} more ${span}`
    run.pending = 0
    run.lastOutput = now
    this.deps.emit({
      level: run.level,
      category: run.category,
      message: `${run.message} ${suffix}`,
    })
  }

  /** One timer, only while something is pending, for the earliest key that could go quiet. */
  private arm(): void {
    this.cancelTimer?.()
    this.cancelTimer = undefined
    let due = Number.POSITIVE_INFINITY
    for (const run of this.runs.values()) {
      if (run.pending > 0) due = Math.min(due, run.lastSeen + run.window)
    }
    if (due === Number.POSITIVE_INFINITY) return

    this.cancelTimer = this.deps.schedule(
      () => {
        this.cancelTimer = undefined
        this.flushDue()
        this.arm()
      },
      Math.max(0, due - this.deps.now()),
    )
  }
}
