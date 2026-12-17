/**
 * When a code-agent run is stopped: a wall-clock cap, and a stall cap.
 *
 * One fixed deadline cannot tell a long run that is working from one that is stuck. Five
 * minutes cut off real work (two test suites, a large refactor) mid-stride, and a cap long
 * enough for that work waits just as long on an agent hung on a prompt nobody will answer.
 * So the total is generous, and a second, shorter clock starts over each time the agent does
 * something: no activity at all for `idleMs` means it is stuck, whatever the total says.
 */

export interface DeadlineLimits {
  totalMs: number
  /** No activity for this long stops the run; 0 turns the stall check off. */
  idleMs: number
}

export interface RunDeadline {
  /** The agent did something: the stall clock starts over. */
  touch(): void
  /**
   * A permission decision is waiting on a human: neither clock runs until `resume`. The agent is
   * blocked on that answer, not stuck, and the wait has its own timeout (escalation.timeout_ms).
   * Nested pauses (two requests waiting at once) need a `resume` each.
   */
  pause(): void
  resume(): void
  clear(): void
  /** Why the run was stopped, once it has been: a cap, or the caller's signal (`aborted`). */
  readonly expired: StopCause | undefined
  /** How long the run had gone when it was stopped. */
  readonly elapsedMs: number
}

export type StopCause = 'total' | 'idle' | 'aborted'

/**
 * Start both clocks. `signal` is the calling run's: when it fires, the run is stopped through
 * the same `onExpire` as a cap, so every backend kills its agent the one way it already knows.
 */
export function startDeadline(
  limits: DeadlineLimits,
  onExpire: () => void,
  signal?: AbortSignal,
): RunDeadline {
  const started = Date.now()
  let expired: StopCause | undefined
  let stoppedAt = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let totalTimer: ReturnType<typeof setTimeout> | undefined
  let totalLeft = limits.totalMs
  let totalArmedAt = started
  let pauses = 0

  const onAbort = (): void => expire('aborted')
  const expire = (why: StopCause): void => {
    if (expired) return
    expired = why
    stoppedAt = Date.now()
    clearTimeout(totalTimer)
    clearTimeout(idleTimer)
    signal?.removeEventListener('abort', onAbort)
    onExpire()
  }
  const armTotal = (): void => {
    totalArmedAt = Date.now()
    totalTimer = setTimeout(() => expire('total'), totalLeft)
  }
  const armIdle = (): void => {
    clearTimeout(idleTimer)
    // A stall cap at or past the total could never fire first.
    if (limits.idleMs > 0 && limits.idleMs < limits.totalMs) {
      idleTimer = setTimeout(() => expire('idle'), limits.idleMs)
    }
  }
  armTotal()
  armIdle()
  if (signal?.aborted) queueMicrotask(onAbort)
  else signal?.addEventListener('abort', onAbort, { once: true })

  return {
    touch(): void {
      if (!expired && pauses === 0) armIdle()
    },
    pause(): void {
      if (expired || pauses++ > 0) return
      clearTimeout(idleTimer)
      clearTimeout(totalTimer)
      totalLeft = Math.max(0, totalLeft - (Date.now() - totalArmedAt))
    },
    resume(): void {
      if (pauses === 0 || --pauses > 0 || expired) return
      armTotal()
      armIdle()
    },
    clear(): void {
      clearTimeout(totalTimer)
      clearTimeout(idleTimer)
      signal?.removeEventListener('abort', onAbort)
    },
    get expired() {
      return expired
    },
    get elapsedMs() {
      return (expired ? stoppedAt : Date.now()) - started
    },
  }
}

/** The run's limits from config, with the defaults. */
export function deadlineLimits(config: {
  timeoutMs?: number
  idleTimeoutMs?: number
}): DeadlineLimits {
  return {
    totalMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    idleMs: config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  }
}

/** Total cap: 30 minutes. Long enough for a build and two test suites. */
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000

/**
 * Stall cap: 10 minutes with nothing from the agent. Claude Code's own shell commands stop at
 * 10 minutes, so an agent that is working says something well inside this.
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000

/** What the timeout report says about why the run stopped. */
export function stopReason(deadline: RunDeadline, limits: DeadlineLimits): string {
  if (deadline.expired === 'aborted') {
    return 'It was stopped because the run that started it was interrupted (or the instance halted).'
  }
  return deadline.expired === 'idle'
    ? `It had stalled: nothing from the agent for ${secs(limits.idleMs)}.`
    : `It hit the ${secs(limits.totalMs)} limit while still working.`
}

export function secs(ms: number): string {
  return `${(ms / 1000).toFixed(0)}s`
}
