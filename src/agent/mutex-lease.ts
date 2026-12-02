import type { ToolLock } from '../tools/lock'
import { log } from '../util/logger'

interface Lockable {
  acquire(): Promise<void>
  release(): void
}

/**
 * One tool phase's hold on the SessionMutex, which its tools may let go of during pure waits.
 *
 * A phase can run several calls at once (the executor runs reads beside the mutating calls),
 * so the lock is released only while EVERY call in flight is inside `releaseDuring`: a call
 * still doing real work keeps it. A call leaving its wait takes the lock back before it
 * continues, queuing FIFO behind any run that took it meanwhile. Calls leaving their waits
 * together share one reacquire.
 *
 * Invariant: when `held` is false, every call in flight is waiting or reacquiring, so nothing
 * of this phase touches shared state without the lock.
 */
export class MutexLease implements ToolLock {
  private calls = 0
  private waiting = 0
  private held = true
  private reacquiring: Promise<void> | undefined

  constructor(private mutex: Lockable) {}

  async track<T>(call: () => Promise<T>): Promise<T> {
    this.calls++
    try {
      await this.ensureHeld()
      return await call()
    } finally {
      this.calls--
      this.maybeRelease()
    }
  }

  async releaseDuring<T>(wait: () => Promise<T>): Promise<T> {
    this.waiting++
    this.maybeRelease()
    try {
      return await wait()
    } finally {
      this.waiting--
      await this.ensureHeld()
    }
  }

  /** The phase is over: give the lock back if this lease still holds it. */
  end(): void {
    if (!this.held) return
    this.held = false
    this.mutex.release()
  }

  private maybeRelease(): void {
    if (!this.held || this.calls === 0 || this.waiting < this.calls) return
    this.held = false
    log.debug('mutex', 'Tool phase released the lock for an external wait')
    this.mutex.release()
  }

  private ensureHeld(): Promise<void> {
    if (this.held) return Promise.resolve()
    if (!this.reacquiring) {
      this.reacquiring = this.mutex.acquire().then(
        () => {
          this.held = true
          this.reacquiring = undefined
          // Everyone may have gone back to waiting while we queued.
          this.maybeRelease()
        },
        (error: unknown) => {
          this.reacquiring = undefined
          throw error
        },
      )
    }
    return this.reacquiring
  }
}
