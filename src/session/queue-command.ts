/**
 * `/queue` and its subcommands: list, edit, drop and clear the messages typed while a turn runs.
 *
 * Editing needs the terminal's input line, which this module cannot reach, so `/queue edit N`
 * only checks N and says which message; the terminal takes it out and puts it on the line.
 */

import type { SessionController } from './controller'

export interface QueueCommandResult {
  message?: string
  /** `/queue edit N`: the 0-based index to take out of the queue and put on the input line. */
  editQueued?: number
}

const USAGE = '/queue edit N · /queue drop N · /queue clear'

/** One line of a queued message, cut to `max` characters. */
export function previewQueued(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

const plural = (n: number): string => `${n} message${n === 1 ? '' : 's'}`

/** Parse N against the queue: the 0-based index, or the error naming the valid range. */
function pickIndex(
  word: string | undefined,
  count: number,
  verb: string,
): number | { error: string } {
  if (count === 0) return { error: `📥 queue empty — nothing to ${verb}` }
  const range = count === 1 ? '1' : `1–${count}`
  const n = Number(word)
  if (!word || !Number.isInteger(n) || n < 1 || n > count) {
    const got = word ? `no message ${word}` : `/queue ${verb} needs a number`
    return { error: `📥 ${got} — the queue has ${plural(count)}, pick ${range}` }
  }
  return n - 1
}

export function queueCommand(arg: string, session: SessionController): QueueCommandResult {
  const [sub, n, ...extra] = arg.trim().split(/\s+/).filter(Boolean)
  const q = session.peek()
  const verb = sub?.toLowerCase()

  if (!verb) {
    if (q.length === 0) return { message: '📥 queue empty' }
    const list = q.map((m, i) => `  ${i + 1}. ${m.text}`).join('\n')
    return { message: `📥 queued:\n${list}\n${USAGE}` }
  }

  if (verb === 'clear' && !n) {
    return { message: `🧹 dropped ${plural(session.clearQueue())} from the queue` }
  }

  if ((verb === 'drop' || verb === 'edit') && extra.length === 0) {
    const at = pickIndex(n, q.length, verb)
    if (typeof at !== 'number') return { message: at.error }
    if (verb === 'edit') return { editQueued: at }
    const dropped = session.removeAt(at)
    const left = session.peek().length
    return {
      message: `🗑️ dropped ${at + 1}: ${previewQueued(dropped?.text ?? '')}${left > 0 ? ` · ${left} still queued` : ''}`,
    }
  }

  return { message: `📥 usage: /queue · ${USAGE}` }
}

/** What /clear says about the queue it leaves alone: nothing when it is empty. */
export function clearNotice(session: SessionController): string | undefined {
  const n = session.peek().length
  if (n === 0) return undefined
  return `📥 ${plural(n)} still queued · /queue clear drops them`
}
