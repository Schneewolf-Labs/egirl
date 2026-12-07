/**
 * The one owner of the terminal's input line.
 *
 * Two readers used to share stdin during a turn: readline, still live and echoing keystrokes
 * into the middle of streamed output, and a raw parser that queued what it saw. They disagreed
 * -- `helo`, left arrow, `l` showed "hello" and queued "helol" -- and a half-typed line was lost
 * when the turn ended. Now readline does all the editing (history, arrows, Ctrl-U) with its own
 * output muted, and this module draws the input line itself, as the last row of the terminal.
 * While a turn runs its status (spinner, phase, stats) is pinned on its own row just above, so
 * the stats get the full width and the prompt keeps its place.
 *
 * Everything else written to the terminal goes through `cli-screen.ts`, which erases the live
 * line before each write and has it drawn again after. A multi-line paste is held as one
 * message until enter (`cli-paste.ts`), and ↑ history can be seeded with lines saved by an
 * earlier run (`cli-history.ts`) and searched with Ctrl-R (`cli-search.ts`). Typing `/` lists
 * the matching commands above the line (`cli-menu.ts`). ↑ on an empty line takes back the last
 * message queued mid-turn to edit it (`cli-queue-edit.ts`).
 *
 * Without a TTY there is no live line (`cli-input-plain.ts`).
 */

import * as readline from 'node:readline'
import { Writable } from 'node:stream'
import { type Completion, ghostFor } from './cli-complete'
import { HISTORY_SIZE } from './cli-history'
import { createPlainInput } from './cli-input-plain'
import { fitLine, truncateVisible, visibleWidth } from './cli-line'
import { createSlashMenu, type MenuItem } from './cli-menu'
import { createPasteBuffer, PASTE_OFF, PASTE_ON } from './cli-paste'
import { createQueueEditor, type QueueAccess } from './cli-queue-edit'
import { createScreen } from './cli-screen'
import { createHistorySearch, createSearchKeys } from './cli-search'

export interface CLIInput {
  /** Whether a live line is drawn at all (stdin and stdout are both a terminal). */
  readonly isInteractive: boolean
  /** The prompt at the start of the live line. */
  setPrompt(text: string): void
  /** A status pinned on the row above the input line (the turn's spinner); empty hides it. */
  setStatus(text: string): void
  /**
   * Print a line of our own (queued, interrupting, a command's answer). While a reply is
   * streaming mid-line it waits for the next newline instead of splicing into the reply.
   */
  notice(text: string): void
  /**
   * A next input to offer on the empty line (`/continue` after a capped run), drawn dim after
   * the prompt. Tab or → takes it, typing anything else ignores it; it goes at the next enter.
   */
  suggest(text: string | undefined): void
  /**
   * Show `question` as the prompt and resolve with the next line typed. An aborted `signal`
   * withdraws it: the prompt goes back to normal and it resolves with an empty line.
   */
  ask(question: string, signal?: AbortSignal): Promise<string>
  /** Take queued message `index` (0-based) onto the line to edit (`/queue edit N`). */
  editQueued(index: number): boolean
  /** Clear the terminal, leaving the live line drawn at the top. */
  clearScreen(): void
  close(): void
}

export interface CLIInputHooks {
  onLine(line: string): void
  onEscape(): void
  onClose(): void
  /** Completes the text before the cursor; drives Tab and the inline suggestion. */
  complete?(line: string): Completion
  /** Earlier input for ↑, newest first (from `loadHistory`). */
  history?: string[]
  /** The commands for the slash menu, by name prefix (without the slash). */
  menu?(prefix: string): MenuItem[]
  /** The session's queue, for ↑ and `/queue edit` (`cli-queue-edit.ts`). */
  queue?: QueueAccess
}

export function createCLIInput(hooks: CLIInputHooks): CLIInput {
  if (!(process.stdin.isTTY && process.stdout.isTTY)) return createPlainInput(hooks)

  let prompt = ''
  let status = ''
  let asking: { question: string; resolve: (line: string) => void } | undefined
  let closed = false
  let suggestion: string | undefined
  // What → would accept, as drawn by the last paint: only offered while it is on screen.
  let acceptable: string | undefined

  // readline edits into a sink; the live line below is the only thing that draws it.
  const muted = new Writable({ write: (_chunk, _enc, done) => done() }) as Writable & {
    isTTY: boolean
    columns: number
  }
  muted.isTTY = true
  Object.defineProperty(muted, 'columns', { get: () => process.stdout.columns || 80 })
  const rl = readline.createInterface({
    input: process.stdin,
    output: muted,
    terminal: true,
    historySize: HISTORY_SIZE,
    history: hooks.history ?? [],
    // Tab. A unique hit gets a trailing space so the next argument can follow; several hits
    // complete their common prefix and are listed by the inline hint, since this output is muted.
    completer: (line: string): [string[], string] => {
      if (search.isActive) return [[], line]
      if (line === '' && suggestion) return [[suggestion], '']
      const c = hooks.complete?.(line)
      if (!c || c.candidates.length === 0) return [[], line]
      if (c.candidates.length === 1) return [[`${c.candidates[0]} `], c.token]
      return [c.candidates, c.token]
    },
  })
  const editor = rl as unknown as { line: string; cursor: number; history: string[] }
  // The whole line, leaving the cursor at its end.
  const setLine = (text: string): void => {
    rl.write(null, { ctrl: true, name: 'e' })
    rl.write(null, { ctrl: true, name: 'u' })
    if (text) rl.write(text)
  }
  const paste = createPasteBuffer()
  const search = createHistorySearch(() => editor.history)
  const searchKeys = createSearchKeys(search, {
    text: () => editor.line,
    set: setLine,
    history: () => editor.history,
  })
  const menu = createSlashMenu((prefix) => hooks.menu?.(prefix) ?? [], {
    text: () => editor.line,
    cursor: () => editor.cursor,
    set: setLine,
    history: () => editor.history,
    setHistory(history) {
      editor.history = history
    },
  })
  const noQueue: QueueAccess = {
    peek: () => [],
    removeAt: () => undefined,
    insertAt() {},
    isBusy: () => false,
  }
  const queueEdit = createQueueEditor(
    hooks.queue ?? noQueue,
    {
      text: () => editor.line,
      set: setLine,
      history: () => editor.history,
      setHistory(history) {
        editor.history = history
      },
      historyUp: () => rl.write(null, { name: 'up' }),
    },
    (text) => screen.notice(text),
  )
  // Where ↑ may take back a queued message: nothing else owns the line or the arrows.
  const isQueueFree = (): boolean =>
    !asking && !search.isActive && !menu.isOpen && paste.held() === 0

  const paint = (): void => {
    queueEdit.sync(isQueueFree())
    if (closed || screen.isMidLine) return
    const columns = process.stdout.columns || 80
    let head = asking ? asking.question : prompt
    if (search.isActive) head = '\x1b[2msearch:\x1b[0m '
    const held = paste.held()
    if (held > 0) head += `\x1b[2m‹${held} pasted line${held === 1 ? '' : 's'}›\x1b[0m `
    const editing = queueEdit.editing
    if (editing !== undefined) head += `\x1b[2m‹editing queued #${editing} · esc keeps it›\x1b[0m `
    // A head that fills the row would leave nowhere to type; trim it to leave 24 columns rather
    // than wrap, because a wrapped live line can no longer be erased with one row's clear.
    head = truncateVisible(head, Math.max(16, columns - 24))
    const room = Math.max(8, columns - visibleWidth(head) - 1)
    const { shown, back } = fitLine(editor.line, editor.cursor, room)
    const searching = searchKeys.hint()
    const offered =
      searching !== undefined
        ? { text: searching }
        : back === 0 && !asking
          ? (ghostFor(editor.line, suggestion, hooks.complete) ?? queueHint())
          : undefined
    // The menu already lists the choices; only a unique completion is worth repeating inline.
    const ghost = menu.isOpen && !offered?.accept ? undefined : offered
    acceptable = ghost?.accept
    const spare = room - visibleWidth(shown)
    const hint = ghost && spare > 1 ? truncateVisible(ghost.text, spare - 1) : ''
    const left = back + visibleWidth(hint)
    const tail = hint ? `\x1b[2m${hint}\x1b[0m` : ''
    const above = [...(status ? [truncateVisible(status, columns - 1)] : []), ...menu.rows(columns)]
    screen.draw(`${head}${shown}${tail}${left > 0 ? `\x1b[${left}D` : ''}`, above)
  }
  const screen = createScreen(paint)
  const queueHint = (): { text: string; accept?: string } | undefined => {
    const text = queueEdit.hint()
    return text ? { text } : undefined
  }

  rl.on('line', (typed) => {
    const chosen = menu.isOpen ? menu.onEnter(typed) : searchKeys.onEnter(typed)
    if (chosen === undefined) {
      paint()
      return
    }
    const line = paste.take(chosen)
    if (line === undefined) {
      // A line ended inside a paste: held, and kept out of ↑ history.
      if (editor.history[0] === chosen) editor.history.shift()
      return
    }
    suggestion = undefined
    if (!asking && queueEdit.onEnter(line)) {
      paint()
      return
    }
    if (asking) {
      const { resolve } = asking
      asking = undefined
      resolve(line)
      return
    }
    hooks.onLine(line)
  })

  // Ctrl-C clears a half-typed line first, as a shell does; on an empty line it is the real
  // SIGINT, so the shutdown handlers run and the process ends.
  rl.on('SIGINT', () => {
    if (searchKeys.onInterrupt()) {
      paint()
      return
    }
    if (queueEdit.editing !== undefined) {
      paste.clear()
      queueEdit.cancel()
      paint()
      return
    }
    if (editor.line.length > 0 || paste.held() > 0) {
      paste.clear()
      rl.write(null, { ctrl: true, name: 'u' })
      paint()
      return
    }
    process.kill(process.pid, 'SIGINT')
  })

  rl.on('close', () => {
    restore()
    hooks.onClose()
  })

  // Registered after readline's own listener, so the line and cursor are already updated.
  const onKeypress = (
    _s: string | undefined,
    key: { name?: string; ctrl?: boolean } | undefined,
  ): void => {
    if (queueEdit.onKey(key, isQueueFree())) {
      menu.sync(!asking && !search.isActive && paste.held() === 0)
      paint()
      return
    }
    if (!asking && searchKeys.onKey(key)) {
      paint()
      return
    }
    const isMenuKey = menu.onKey(key)
    menu.sync(!asking && !search.isActive && paste.held() === 0)
    if (isMenuKey) {
      paint()
      return
    }
    if (key?.name === 'escape') hooks.onEscape()
    if (key?.name === 'paste-start') paste.start()
    if (key?.name === 'paste-end') paste.end()
    // → at the end of the line takes the dim suggestion, as in fish. readline's own → is a
    // no-op there, so nothing is lost; `acceptable` is what the previous paint showed.
    if (key?.name === 'right' && acceptable) rl.write(acceptable)
    paint()
  }
  process.stdin.on('keypress', onKeypress)
  screen.raw(PASTE_ON)

  const restore = (): void => {
    if (closed) return
    closed = true
    process.stdin.off('keypress', onKeypress)
    screen.restore()
    process.stdout.write(PASTE_OFF)
  }

  return {
    isInteractive: true,
    setPrompt(text) {
      prompt = text
      paint()
    },
    setStatus(text) {
      status = text
      paint()
    },
    suggest(text) {
      suggestion = text
      paint()
    },
    notice: (text) => screen.notice(text),
    ask(question, signal) {
      return new Promise((resolve) => {
        if (signal?.aborted) return resolve('')
        // The question takes the line; a message being edited goes back unchanged first.
        queueEdit.cancel()
        const entry = { question, resolve }
        asking = entry
        paint()
        signal?.addEventListener(
          'abort',
          () => {
            if (asking !== entry) return
            asking = undefined
            paint()
            resolve('')
          },
          { once: true },
        )
      })
    },
    editQueued(index) {
      const ok = queueEdit.edit(index)
      paint()
      return ok
    },
    clearScreen() {
      screen.clear()
    },
    close() {
      restore()
      rl.close()
    },
  }
}
