import { describeHalt, type HaltSwitch } from '../halt/state'
import type { Caller } from './commands'

/**
 * /halt [reason] and /resume: the ripcord (src/halt) from any chat surface or the terminal.
 * Allowed users only, never everyone: a caller on the channel's allow list (the terminal is the
 * owner). Who pulled it is recorded as `<surface>:<user id>`, or the surface alone when the
 * channel does not say who is asking.
 */
export function haltCommand(
  cmd: 'halt' | 'resume',
  arg: string,
  halt: HaltSwitch | undefined,
  caller: Caller | undefined,
  surface: string | undefined,
): string {
  if (!halt) return `🛑 /${cmd} is not available here`
  if (caller && !caller.allowed && !caller.owner) return `🔒 /${cmd} is for allowed users`
  const by = caller?.userId ? `${surface ?? 'chat'}:${caller.userId}` : (surface ?? 'cli')
  const before = halt.state()
  if (cmd === 'halt') {
    if (before.halted) return `${describeHalt(before)}\n(already halted; /resume to continue)`
    return `${describeHalt(halt.halt({ by, reason: arg }))}\nEvery run here was stopped and nothing new starts. /resume to continue.`
  }
  if (!before.halted) return describeHalt(before)
  halt.resume({ by, reason: arg })
  return `▶️ resumed. Scheduled work picks up on its next tick.`
}
