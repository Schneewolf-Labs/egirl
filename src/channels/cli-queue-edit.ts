/**
 * ↑ on an empty line takes back the last message queued mid-turn, to edit it.
 *
 * A message typed while a turn runs is queued, and until now the only fix for a typo in it was
 * dropping the whole queue. So while something is queued and the line is empty, ↑ takes the
 * most recent message out of the queue and puts it on the line. Enter puts the edited text back
 * where it came from; Esc (or Ctrl-C) puts the original back unchanged, so a stray key never
 * loses a message. One message at a time: ↑ on the line being edited is history as usual.
 * `/queue edit N` does the same for any message.
 *
 * readline applies ↑ (history) before this sees it, so while ↑ would pull a message the
 * history is swapped out for an empty one, as the slash menu does while it is open. The menu
 * wins: it only opens on a non-empty line, and nothing is taken while it is open. If the queue
 * drained between the swap and the key, the history comes back and ↑ is replayed on it.
 */

import { isCommand } from '../session/commands'
import type { QueuedMessage } from '../session/controller'
import { previewQueued } from '../session/queue-command'
import { colors, DIM, RESET } from '../ui/theme'

/** The session's queue as the editor needs it. */
export interface QueueAccess {
  peek(): readonly QueuedMessage[]
  removeAt(index: number): QueuedMessage | undefined
  insertAt(index: number, message: QueuedMessage): void
  /** A turn or command is running, so Enter would queue rather than send. */
  isBusy(): boolean
}

/** The live line as the editor needs it. */
export interface EditLine {
  text(): string
  /** The whole line, cursor at its end. */
  set(text: string): void
  /** readline's own history (newest first). */
  history(): string[]
  setHistory(history: string[]): void
  /** Apply ↑ to the line as readline would. */
  historyUp(): void
}

type Key = { name?: string; ctrl?: boolean } | undefined

export interface QueueEditor {
  /** 1-based queue position of the message on the line, or undefined when not editing. */
  readonly editing: number | undefined
  /** A key after readline applied it; `allowed` false (menu, search, a question) leaves it be. True: consumed. */
  onKey(key: Key, allowed: boolean): boolean
  /** Arm ↑ for the line as it is now, or disarm it. */
  sync(allowed: boolean): void
  /** Take message `index` (0-based) out of the queue and onto the line. */
  edit(index: number): boolean
  /** Enter with `typed`: true when it was taken care of here, false to handle it as usual. */
  onEnter(typed: string): boolean
  /** Put the message being edited back unchanged and clear the line. */
  cancel(): void
  /** The dim hint for the empty line, when ↑ would edit a queued message mid-turn. */
  hint(): string | undefined
}

export const QUEUE_HINT = '↑ edit queued · /queue to list'

export function createQueueEditor(
  queue: QueueAccess,
  line: EditLine,
  notify: (text: string) => void,
): QueueEditor {
  let held: { index: number; message: QueuedMessage } | undefined
  // The real history while ↑ is armed (readline has an empty stand-in).
  let stash: string[] | undefined

  const release = (): void => {
    if (!stash) return
    line.setHistory(stash)
    stash = undefined
  }
  const position = (message: QueuedMessage): number => queue.peek().indexOf(message) + 1
  const putBack = (message: QueuedMessage, index: number): number => {
    queue.insertAt(index, message)
    return position(message)
  }
  const take = (index: number): boolean => {
    const message = queue.removeAt(index)
    if (!message) return false
    release()
    held = { index, message }
    line.set(message.text)
    return true
  }
  const say = (mark: string, words: string): string =>
    `  ${colors().accent}${mark}${RESET} ${DIM}${words}${RESET}`

  const editor: QueueEditor = {
    get editing() {
      return held ? held.index + 1 : undefined
    },
    onKey(key, allowed) {
      if (key?.name === 'up' && stash) {
        const last = queue.peek().length - 1
        // Not consumed: the slash menu sees it as a recall and stays shut on the pulled line.
        if (allowed && last >= 0) {
          take(last)
          return false
        }
        // The queue drained under the armed line: ↑ is history after all.
        release()
        line.historyUp()
        return false
      }
      release()
      if (key?.name !== 'escape' || !held || !allowed) return false
      editor.cancel()
      return true
    },
    sync(allowed) {
      const isArmed = allowed && !held && line.text() === '' && queue.peek().length > 0
      if (isArmed && !stash) {
        stash = line.history()
        line.setHistory([])
      } else if (!isArmed) release()
    },
    edit(index) {
      if (held) editor.cancel()
      return take(index)
    },
    onEnter(typed) {
      if (!held) return false
      const { index, message } = held
      held = undefined
      const text = typed.trim()
      if (!text || isCommand(text)) {
        // Nothing to queue, or a command to run: the original goes back as it was.
        const at = putBack(message, index)
        notify(say('↩', `kept queued #${at} unchanged`))
        return !text
      }
      if (!queue.isBusy() && queue.peek().length === 0) return false
      const { isHarnessTurn: _, ...rest } = message
      const at = putBack(text === message.text ? message : { ...rest, text }, index)
      notify(say('↩', `requeued #${at}: ${previewQueued(text)}`))
      return true
    },
    cancel() {
      if (!held) return
      const { index, message } = held
      held = undefined
      line.set('')
      notify(say('↩', `kept queued #${putBack(message, index)} unchanged`))
    },
    hint() {
      return stash && queue.isBusy() ? QUEUE_HINT : undefined
    },
  }
  return editor
}
