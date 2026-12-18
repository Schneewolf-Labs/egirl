import { log } from '../util/logger'
import type { DrainSwitch } from './drain'

export interface DrainExitOptions {
  /** Nothing is running in this process: no agent run, task run or code agent. */
  isIdle: () => boolean
  /** Ends the process. In serve and api, the same shutdown SIGTERM runs, then exit 0. */
  exit: (code: number) => void
  /** How often to look. */
  pollMs?: number
  /** How long the process must stay idle before it exits, so a run about to start is not cut. */
  graceMs?: number
}

/**
 * Make this process a supervised one that a drain restarts: register it on the workspace, and
 * while a drain applies to it, exit 0 once it has been idle for `graceMs`. Past the drain's
 * deadline it gives up and carries on, never killing work. A halted process is idle, so a drain
 * restarts it too, and it comes back halted (the halt is on disk).
 *
 * The idle check is this process's own: serve and api each exit when they are idle themselves.
 * Returns a function that stops watching.
 */
export function exitWhenDrained(drain: DrainSwitch, options: DrainExitOptions): () => void {
  const graceMs = options.graceMs ?? 2000
  drain.register()
  let heard: number | undefined
  let idleSince: number | undefined
  let exiting = false

  const check = (): void => {
    if (exiting) return
    drain.settle()
    const state = drain.state()
    if (!state.here) {
      if (heard !== undefined) {
        if (state.generation === heard && state.outcome === 'timed_out') {
          log.warn(
            'drain',
            `DRAIN ${heard} timed out: this process never got idle; carrying on as normal`,
          )
        } else if (state.generation === heard) {
          log.warn('drain', `DRAIN ${heard} lifted (${state.outcome ?? 'ended'}); carrying on`)
        }
      }
      heard = undefined
      idleSince = undefined
      return
    }
    if (heard !== state.generation) {
      heard = state.generation
      idleSince = undefined
      log.warn(
        'drain',
        `DRAINING (drain ${heard} by ${state.by}): starting nothing new; exiting for a restart once idle`,
      )
    }
    if (!options.isIdle()) {
      idleSince = undefined
      return
    }
    const now = Date.now()
    idleSince ??= now
    if (now - idleSince < graceMs) return
    exiting = true
    clearInterval(timer)
    log.warn('drain', `DRAIN ${heard}: idle, exiting for a restart`)
    drain.leave()
    options.exit(0)
  }

  const timer = setInterval(check, options.pollMs ?? 1000)
  // Watching must not keep a process alive.
  timer.unref?.()
  return () => {
    clearInterval(timer)
    drain.unregister()
  }
}
