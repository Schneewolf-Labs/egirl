/**
 * The terminal tab's title while the interactive CLI runs: `egirl - Juno`, with a mark while
 * the tab may be in the background and something is going on — `⏳` while a turn runs, `❓`
 * while she waits on an answer at the terminal. The title in place before is pushed onto the
 * xterm title stack at start and popped back at exit; a terminal without the stack ignores both.
 *
 * OSC 0, not OSC 2: OSC 2 sets only the window title, and Terminal.app and iTerm2 label the
 * *tab* from the icon name (OSC 1). OSC 0 sets both, and every terminal that honours OSC 2
 * (xterm, VTE, Konsole, kitty, Alacritty, WezTerm, Windows Terminal, tmux) honours OSC 0 too.
 * The push and pop use Ps=0 to match, so both names go back as they were.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export type TitleState = 'idle' | 'busy' | 'asking'

const MARKS: Record<TitleState, string> = { idle: '', busy: '⏳ ', asking: '❓ ' }
const MAX_NAME = 60

export const TITLE_PUSH = '\x1b[22;0t'
export const TITLE_POP = '\x1b[23;0t'

export function titleSequence(title: string): string {
  return `\x1b]0;${title}\x07`
}

/** Control characters out (an ESC or BEL in a name would end the sequence early), spaces folded. */
export function sanitizeTitle(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
  const clean = text.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ')
  return clean.trim().slice(0, MAX_NAME).trim()
}

/** The first line under `## Name` in IDENTITY.md, as the persona templates write it. */
export function identityName(identity: string): string | undefined {
  const lines = identity.split('\n')
  const start = lines.findIndex((l) => /^#{1,6}\s*name\s*$/i.test(l.trim()))
  if (start === -1) return undefined
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line.trim())) return undefined
    const name = sanitizeTitle(line)
    if (name) return name
  }
  return undefined
}

/** IDENTITY.md's name, else the instance name; undefined leaves the title as plain `egirl`. */
export function resolveTitleName(workspaceDir: string, instance?: string): string | undefined {
  let identity = ''
  try {
    identity = readFileSync(join(workspaceDir, 'IDENTITY.md'), 'utf8')
  } catch {
    // No IDENTITY.md yet: the instance name is next.
  }
  return identityName(identity) || (instance && sanitizeTitle(instance)) || undefined
}

export function titleText(name: string | undefined, state: TitleState): string {
  const clean = name ? sanitizeTitle(name) : ''
  return `${MARKS[state]}${clean ? `egirl - ${clean}` : 'egirl'}`
}

export interface TitleEnv {
  isTTY: boolean
  term: string | undefined
  env: string | undefined
  /** `[cli] terminal_title`. */
  isConfigured: boolean
}

/** Only a real terminal gets escapes: not a pipe, not TERM=dumb, not when switched off. */
export function isTitleEnabled(e: TitleEnv): boolean {
  if (!e.isTTY || e.term === 'dumb' || !e.isConfigured) return false
  const env = e.env?.trim().toLowerCase()
  return env !== '0' && env !== 'false' && env !== 'off'
}

export interface TerminalTitle {
  start(): void
  setBusy(isBusy: boolean): void
  /** `❓` until `wait` settles; the mark before it comes back after. */
  asking<T>(wait: Promise<T>): Promise<T>
  /** Pops the title back. Safe to call more than once; nothing is written after it. */
  stop(): void
}

export interface TerminalTitleDeps {
  name: string | undefined
  write: (text: string) => void
  /** legacy conhost reads process.title, not OSC; elsewhere it is the process name in ps. */
  setProcessTitle?: (title: string) => string
}

export function createTerminalTitle(deps: TerminalTitleDeps): TerminalTitle {
  let isStarted = false
  let isStopped = false
  let isBusy = false
  let asks = 0
  let shown: string | undefined
  let previousProcessTitle: string | undefined

  const render = (): void => {
    if (!isStarted || isStopped) return
    const state: TitleState = asks > 0 ? 'asking' : isBusy ? 'busy' : 'idle'
    const title = titleText(deps.name, state)
    if (title === shown) return
    shown = title
    deps.write(titleSequence(title))
  }

  return {
    start() {
      if (isStarted) return
      isStarted = true
      deps.write(TITLE_PUSH)
      if (deps.setProcessTitle)
        previousProcessTitle = deps.setProcessTitle(titleText(deps.name, 'idle'))
      render()
    },
    setBusy(busy) {
      isBusy = busy
      render()
    },
    async asking(wait) {
      asks++
      render()
      try {
        return await wait
      } finally {
        asks--
        render()
      }
    },
    stop() {
      if (!isStarted || isStopped) return
      isStopped = true
      deps.write(TITLE_POP)
      if (deps.setProcessTitle && previousProcessTitle !== undefined) {
        deps.setProcessTitle(previousProcessTitle)
      }
    },
  }
}

/** The real terminal: stdout, and process.title for conhost. Undefined when it is not wanted. */
export function terminalTitleFor(
  name: string | undefined,
  isConfigured: boolean,
): TerminalTitle | undefined {
  const isEnabled = isTitleEnabled({
    isTTY: process.stdout.isTTY === true,
    term: process.env.TERM,
    env: process.env.EGIRL_TERMINAL_TITLE,
    isConfigured,
  })
  if (!isEnabled) return undefined
  // The write as it is now, before the CLI's screen intercepts stdout: through the screen, a
  // title (which ends in BEL, not a newline) counts as a reply left mid-line, and the prompt is
  // never drawn again.
  const write = process.stdout.write.bind(process.stdout)
  return createTerminalTitle({
    name,
    write: (text) => {
      write(text)
    },
    setProcessTitle: (title) => {
      const before = process.title
      process.title = title
      return before
    },
  })
}
