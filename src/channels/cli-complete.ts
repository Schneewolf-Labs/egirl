/**
 * What the terminal can complete: slash commands, their arguments, and task names.
 *
 * One table for the CLI's commands, used by Tab completion, the inline suggestion, the slash
 * menu and the startup banner, so they cannot drift apart. It is a constant, not a registry: a command
 * added to the CLI is added here by hand, like every other hardcoded thing in this codebase.
 */

import { CONTEXT_PRESETS, type ContextWindowInfo, formatTokens } from '../agent/context-setting'
import type { ThinkingConfig } from '../providers/types'
import { THINKING_LEVELS } from '../session/commands'
import { listThemes } from '../ui/theme'
import { LOG_LEVELS } from './cli-log'
import type { MenuItem } from './cli-menu'

export interface CommandSpec {
  name: string
  /** Fixed argument words. `tasks` is special-cased: its targets are live task names. */
  args?: readonly string[]
  /** What it does, for the slash menu; the same words as /help. */
  summary: string
  /** The argument words the menu lists after `/name `, each with what it does, from live state. */
  choices?: (state: MenuState) => ArgChoice[]
}

/** What the argument menu needs to know about the session to describe and mark its choices. */
export interface MenuState {
  /** Absent where a hosted harness owns the window. */
  context?: ContextWindowInfo
  thinking?: { level: ThinkingConfig['level']; source: 'session' | 'config' }
}

export interface ArgChoice {
  word: string
  summary: string
  isCurrent?: boolean
}

const CONTEXT_WORDS = [...CONTEXT_PRESETS.map(formatTokens), 'default']

/** How a preset compares to the configured window, in the words of the menu. */
function presetSummary(size: number, info: ContextWindowInfo): string {
  if (info.serverSlot !== undefined && size > info.serverSlot) {
    return `over the server's ${formatTokens(info.serverSlot)} slot · refused`
  }
  const configured = formatTokens(info.configured)
  if (size === info.configured) return 'the config value'
  const ratio = size / info.configured
  const share: Record<number, string> = {
    0.125: 'an eighth',
    0.25: 'a quarter',
    0.375: '3/8',
    0.5: 'half',
    0.75: '3/4',
  }
  if (ratio < 1) {
    const of = share[ratio] ?? `${Math.round(ratio * 100)}%`
    return `${of} of ${configured} · compacts sooner, cheaper turns`
  }
  const unknown = info.serverSlot === undefined ? ' · limit unknown' : ''
  return `${Number(ratio.toFixed(2))}× ${configured} · compacts later, costlier turns${unknown}`
}

function contextChoices(state: MenuState): ArgChoice[] {
  const info = state.context
  if (!info) return []
  const presets = CONTEXT_PRESETS.map((size) => ({
    word: formatTokens(size),
    summary: presetSummary(size, info),
    isCurrent: size === info.length,
  }))
  return [
    ...presets,
    {
      word: 'default',
      summary: `back to the config value, ${formatTokens(info.configured)}`,
      isCurrent: info.source === 'config' && !presets.some((p) => p.isCurrent),
    },
  ]
}

const THINK_SUMMARIES: Record<string, string> = {
  on: 'thinking at medium',
  default: 'back to the config value',
  off: 'no reasoning · fastest replies',
  low: 'a little reasoning',
  medium: 'reasoning on most turns',
  high: 'the most reasoning · slowest replies',
}

function thinkChoices(state: MenuState): ArgChoice[] {
  return ['on', 'default', ...THINKING_LEVELS].map((word) => ({
    word,
    summary: THINK_SUMMARIES[word] ?? '',
    isCurrent: state.thinking?.level === word,
  }))
}

const QUEUE_CHOICES: ArgChoice[] = [
  {
    word: 'edit',
    summary: '/queue edit N · put message N on the line; enter requeues, esc keeps it',
  },
  { word: 'drop', summary: '/queue drop N · remove message N' },
  { word: 'clear', summary: 'drop every queued message' },
]

export const CLI_COMMANDS: readonly CommandSpec[] = [
  { name: 'help', summary: 'commands and what they do' },
  {
    name: 'think',
    args: ['on', 'default', ...THINKING_LEVELS],
    summary: 'thinking for this session',
    choices: thinkChoices,
  },
  { name: 'plan', summary: 'plan first, run it once approved' },
  { name: 'learn', summary: 'turn what this session worked out into a skill' },
  { name: 'status', summary: 'busy or idle, context, thinking' },
  { name: 'halt', summary: 'stop every run and anything autonomous until /resume' },
  { name: 'resume', summary: 'lift a halt' },
  { name: 'drain', args: ['cancel'], summary: 'restart once idle, for an update' },
  {
    name: 'context',
    args: CONTEXT_WORDS,
    summary: 'how full the window is; /context 64k sets its size until restart',
    choices: contextChoices,
  },
  { name: 'compact', summary: 'summarize older context now' },
  {
    name: 'tasks',
    args: ['all', 'run', 'pause', 'resume'],
    summary: 'background tasks: list, details, run, pause, resume',
  },
  { name: 'continue', summary: 'pick up a run that stopped at its turn cap' },
  { name: 'maxturns', args: ['10', '25', '50', '100'], summary: 'turn cap for a run' },
  { name: 'auto', summary: 'continue past the turn cap without asking' },
  {
    name: 'stats',
    args: ['on', 'off'],
    summary: 'step, tokens, rate and context on the status line',
  },
  {
    name: 'log',
    args: [...LOG_LEVELS],
    summary: 'how much of the log reaches the terminal: debug, info, warn, error',
  },
  {
    name: 'theme',
    args: listThemes().map((t) => t.name),
    summary: 'color theme for this session, with swatches',
  },
  {
    name: 'markdown',
    args: ['on', 'off'],
    summary: 'render bold, code, headings and tables in replies',
  },
  { name: 'reasoning', summary: 'show reasoning inline' },
  { name: 'verbose', summary: 'show tool calls and reasoning' },
  { name: 'quiet', summary: 'hide tool calls and reasoning' },
  {
    name: 'queue',
    args: ['edit', 'drop', 'clear'],
    summary: 'messages waiting for the next turn; ↑ on an empty line edits the last',
    choices: () => QUEUE_CHOICES,
  },
  { name: 'clear', summary: 'clear the screen (queued messages stay)' },
  {
    name: 'interrupt',
    summary: 'send queued messages into the running turn now (/interrupt 2: oldest two)',
  },
  { name: 'settings', summary: 'current settings, and which apply now or at restart' },
  { name: 'wipe', summary: 'start the session over' },
  { name: 'prompt', summary: 'the system prompt' },
  { name: 'debug', summary: 'the session messages' },
  { name: 'exit', summary: 'quit' },
]

/**
 * The commands whose name starts with `prefix`, the CLI's own first, then skill commands. A
 * prefix with a space (`context 6`) lists that command's argument choices instead.
 */
export function menuItems(
  prefix: string,
  skillCommands: () => { name: string; description: string }[] = () => [],
  state: () => MenuState = () => ({}),
): MenuItem[] {
  const space = prefix.indexOf(' ')
  if (space >= 0) {
    const name = prefix.slice(0, space)
    const partial = prefix.slice(space + 1)
    const spec = CLI_COMMANDS.find((c) => c.name === name)
    if (!spec?.choices) return []
    return spec
      .choices(state())
      .filter((c) => c.word.startsWith(partial))
      .map((c) => ({
        name: `${name} ${c.word}`,
        label: c.word,
        summary: c.summary,
        ...(c.isCurrent && { isCurrent: true }),
      }))
  }
  const all = [
    ...CLI_COMMANDS.map((c) => ({ name: c.name, summary: c.summary })),
    ...skillCommands().map((c) => ({ name: c.name, summary: c.description })),
  ]
  return all.filter((m) => m.name.startsWith(prefix))
}

export interface Completion {
  /** The word being completed: the text before the cursor back to the last space. */
  token: string
  /** Every full word that would replace it, in table order. */
  candidates: string[]
}

/**
 * Complete the last word of `line` (the text before the cursor). Only slash input completes:
 * a plain message is prose, and suggesting words into it would be noise.
 */
export function complete(
  line: string,
  taskNames: () => string[] = () => [],
  skillCommands: () => string[] = () => [],
): Completion {
  const none = { token: '', candidates: [] }
  if (!line.startsWith('/')) return none
  const words = line.split(' ')
  const token = words.at(-1) ?? ''
  if (words.length === 1) {
    const names = [...CLI_COMMANDS.map((c) => `/${c.name}`), ...skillCommands().map((n) => `/${n}`)]
    return { token, candidates: names.filter((n) => n.startsWith(token)) }
  }
  const spec = CLI_COMMANDS.find((c) => `/${c.name}` === words[0])
  if (!spec) return none
  let options: readonly string[] = []
  if (words.length === 2) options = spec.args ?? []
  // `/tasks run <name>`: the third word is a task.
  const verb = words[1] ?? ''
  if (spec.name === 'tasks' && ['run', 'pause', 'resume'].includes(verb) && words.length === 3) {
    options = taskNames()
  }
  // `/tasks <name>` shows one task: offer names alongside the verbs.
  if (spec.name === 'tasks' && words.length === 2) options = [...options, ...taskNames()]
  return { token, candidates: options.filter((o) => o.startsWith(token) && o !== token) }
}

/** The text a unique completion would add, or undefined when there is not exactly one. */
export function uniqueSuffix(c: Completion): string | undefined {
  if (c.candidates.length !== 1) return undefined
  const [only] = c.candidates as [string]
  return only.slice(c.token.length)
}

/**
 * The dim text drawn after the cursor, and what → would accept: the empty line's suggestion,
 * the rest of a unique completion, or the choices when there are several (not acceptable).
 */
export function ghostFor(
  line: string,
  suggestion: string | undefined,
  completer: ((line: string) => Completion) | undefined,
): { text: string; accept?: string } | undefined {
  if (line === '') return suggestion ? { text: suggestion, accept: suggestion } : undefined
  const c = completer?.(line)
  if (!c || c.candidates.length === 0) return undefined
  const suffix = uniqueSuffix(c)
  if (suffix) return { text: suffix, accept: suffix }
  if (c.candidates.length < 2) return undefined
  return { text: `  ${c.candidates.join(' ')}` }
}
