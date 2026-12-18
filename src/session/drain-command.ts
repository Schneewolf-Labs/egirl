import { describeDrain } from '../halt/drain'
import type { HaltSwitch } from '../halt/state'
import type { Caller } from './commands'

/**
 * /drain [reason] and /drain cancel: restart when idle (src/halt/drain.ts), from any chat
 * surface or the terminal. Allowed users only, like /halt; who asked is recorded the same way.
 */
export function drainCommand(
  arg: string,
  halt: HaltSwitch | undefined,
  caller: Caller | undefined,
  surface: string | undefined,
): string {
  if (!halt) return '🔄 /drain is not available here'
  if (caller && !caller.allowed && !caller.owner) return '🔒 /drain is for allowed users'
  const by = caller?.userId ? `${surface ?? 'chat'}:${caller.userId}` : (surface ?? 'cli')
  const drain = halt.drain
  if (arg.trim().toLowerCase() === 'cancel') {
    const before = drain.state()
    if (!before.active) return describeDrain(before)
    drain.cancel(by)
    return '▶️ drain cancelled: carrying on as normal.'
  }
  const state = drain.request({ by, reason: arg })
  return `${describeDrain(state)}\nNothing new starts; each process exits for a restart once it is idle. /drain cancel to stop.`
}
