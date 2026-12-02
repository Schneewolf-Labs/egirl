/**
 * The shared-state lock (SessionMutex) as one tool phase holds it.
 *
 * A tool phase holds the process-wide lock so its tools cannot race another session's tools on
 * the workspace. Some tools spend nearly all of that time waiting on something outside the
 * process: a human's answer, a peer's HTTP reply, a code agent's subprocess. Holding the lock
 * across those waits stalled every other session and task for as long as the wait lasted.
 * A tool opts out at the exact await that is a pure wait, through `releaseDuring`.
 */
export interface ToolLock {
  /**
   * Let the lock go while `wait` runs, and take it back (FIFO, behind whoever queued in the
   * meantime) before returning. Only for an await that touches no shared local state. The lock
   * is actually released only once every call of the phase is in such a wait.
   */
  releaseDuring<T>(wait: () => Promise<T>): Promise<T>
  /** Count one tool call in flight under this lock. The executor wraps every call in it. */
  track<T>(call: () => Promise<T>): Promise<T>
}

/** Run `wait` with the caller's lock released, or plainly when the call holds no lock. */
export function releaseDuring<T>(lock: ToolLock | undefined, wait: () => Promise<T>): Promise<T> {
  return lock ? lock.releaseDuring(wait) : wait()
}
