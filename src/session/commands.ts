/**
 * Slash commands, one vocabulary for every surface.
 *
 * `/think off` typed in a terminal, sent from a Matrix room, or posted by the console has to
 * mean one thing, so the parsing lives in one place and acts on the one object all of those
 * share: the session's Operator. The terminal has state a chat channel does not (a queue, a
 * turn cap, a run mode); those commands take the SessionController and are refused, not
 * silently ignored, where there isn't one.
 *
 * None of this touches the model. A command answers at once, including while a turn is
 * running -- that is what makes /status a way to ping the harness rather than the LLM.
 * Replies are plain text with an emoji lead so they read the same on a terminal, in a
 * Matrix body and in a Discord message.
 */

import { type ContextStatus, managerName, windowFill } from '../agent/status'
import type { ConfigDrift } from '../config/drift'
import type { Operator } from '../operator/types'
import type { ThinkingConfig } from '../providers/types'
import type { Skill } from '../skills/types'
import type { SessionController } from './controller'
import type { VerbosityStore } from './verbosity'

/** A command and what it did, or why it did nothing. */
export interface CommandResult {
  handled: boolean
  message?: string
  quit?: boolean
  /**
   * A custom command expands into this text, which the caller runs as a normal turn. It is
   * the one kind of command that does reach the model: the skill's instructions plus the
   * user's arguments, so `/draw a fox` is "please draw a fox" with the drawing skill loaded.
   */
  turn?: string
  /** The harness wrote `turn` (/continue), not the user: run it with no proactive recall. */
  isHarnessTurn?: boolean
}

/** Who is asking, as the channel knows them. Absent on the terminal, which is the owner. */
export interface Caller {
  userId?: string
  /** On the channel's allowed-users list (or the list is empty, which allows everyone). */
  allowed: boolean
  /** On the channel's owner list. */
  owner: boolean
}

export interface CommandScope {
  agent: Operator
  /** Terminal-only state. Absent on a chat channel. */
  session?: SessionController
  /** Skills that may declare commands (see `egirl.command` in SKILL.md). */
  skills?: Skill[]
  caller?: Caller
  /**
   * Who may run the built-ins other than /help (/think, /status, /context, /settings) on this
   * channel. Unset means everyone, as before; a public server sets `owner`.
   */
  builtinPermission?: CommandPermission
  /** Per-conversation display verbosity, for /tools, /reasoning, /verbose, /quiet. */
  verbosity?: VerbosityStore
  /** Config files changed since startup, for /settings to warn that a restart is due. */
  configDrift?: ConfigDrift
}

export type CommandPermission = NonNullable<
  NonNullable<NonNullable<Skill['metadata']['egirl']>['command']>['permission']
>

/** A slash command declared by a skill. */
export interface CustomCommand {
  name: string
  description: string
  args?: string
  permission: CommandPermission
  /** The declaring skill's name, for logs and the Discord picker. */
  skill: string
}

/**
 * What `/continue` sends. The capped run ended on a forced summary of what was done and what
 * remains, so "left off" has something concrete to point at.
 */
export const CONTINUE_PROMPT =
  'Continue where you left off: pick up the unfinished work from your last summary.'

const BUILTIN = new Set([
  'continue',
  'think',
  'status',
  'context',
  'settings',
  'help',
  'auto',
  'stats',
  'markdown',
  'maxturns',
  'reasoning',
  'tools',
  'verbose',
  'quiet',
  'queue',
  'clear',
  'quit',
  'exit',
])

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

/**
 * The commands a set of skills declares. A skill whose command name collides with a built-in
 * is dropped: the built-in vocabulary is the same on every surface and must stay that way.
 */
export function customCommands(skills: Skill[]): CustomCommand[] {
  const out: CustomCommand[] = []
  const seen = new Set<string>()
  for (const s of skills) {
    const c = s.metadata.egirl?.command
    if (!c || !s.enabled) continue
    const name = slug(c.name ?? s.name)
    if (!name || BUILTIN.has(name) || seen.has(name)) continue
    seen.add(name)
    out.push({
      name,
      description: c.description?.trim() || s.description,
      ...(c.args ? { args: c.args } : {}),
      permission: c.permission ?? 'everyone',
      skill: s.name,
    })
  }
  return out
}

function permitted(permission: CommandPermission, caller: Caller | undefined): boolean {
  if (!caller) return true // the terminal: the owner is typing
  if (permission === 'everyone') return true
  if (permission === 'allowed') return caller.allowed || caller.owner
  return caller.owner
}

const locked = (cmd: string, permission: CommandPermission): CommandResult =>
  reply(`🔒 /${cmd} is for ${permission === 'owner' ? 'the owner' : 'allowed users'}`)

/** The turn a custom command becomes. The skill body rides along so a small model cannot miss it. */
function expandCommand(cmd: CustomCommand, skill: Skill, arg: string): string {
  const request = arg
    ? `Request: ${arg}`
    : `The user gave no arguments${cmd.args ? ` (this command takes: ${cmd.args})` : ''}; ask for what you need or proceed if the skill says how.`
  return [
    `The user invoked /${cmd.name}. Follow the "${skill.name}" skill below for this request.`,
    '',
    skill.content.trim(),
    '',
    request,
  ].join('\n')
}

type ThinkingLevel = ThinkingConfig['level']
export const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'low', 'medium', 'high']

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value)
}

// A word right after the slash. `/etc/hosts is wrong` is a sentence about a path, not a
// mistyped command, and goes to the model like any other text.
const COMMAND_SHAPE = /^\/[a-z]+(\s|$)/i

/** Whether the text is a slash command -- so a channel can answer it ahead of its turn queue. */
export function isCommand(text: string): boolean {
  return COMMAND_SHAPE.test(text)
}

const THINK_USAGE = 'usage: /think <on|off|default>'

/** Parse a `/think` argument. `on` is a level, not a return to config: config may be off. */
function parseThinking(arg: string): ThinkingLevel | 'default' | undefined {
  const word = arg.toLowerCase()
  if (word === 'on') return 'medium'
  if (word === 'default') return 'default'
  return THINKING_LEVELS.find((l) => l === word)
}

/** Parse an on/off/toggle argument for a display switch; empty or "toggle" flips `current`. */
function parseOnOff(arg: string, current: boolean): boolean | undefined {
  const word = arg.toLowerCase().trim()
  if (word === '' || word === 'toggle') return !current
  if (word === 'on' || word === 'show') return true
  if (word === 'off' || word === 'hide') return false
  return undefined
}

function describeThinking(agent: Operator): string {
  const { level, source } = agent.getThinking()
  return `${level} (${source})`
}

function reply(message: string): CommandResult {
  return { handled: true, message }
}

function terminalOnly(cmd: string): CommandResult {
  return reply(`🖥️ /${cmd} is only available in the terminal`)
}

function thinkCommand(arg: string, agent: Operator): CommandResult {
  if (!arg) return reply(`🧠 thinking: ${describeThinking(agent)}\n${THINK_USAGE}`)
  const level = parseThinking(arg)
  if (!level) return reply(`🧠 ${THINK_USAGE}`)
  const before = describeThinking(agent)
  agent.setThinking(level === 'default' ? undefined : level)
  return reply(`🧠 thinking: ${before} → ${describeThinking(agent)}`)
}

/** A ten-cell text bar; renders the same in every font, which a Unicode block gauge does not. */
function bar(fraction: number): string {
  const filled = Math.round(Math.min(1, Math.max(0, fraction)) * 10)
  return '▓'.repeat(filled) + '░'.repeat(10 - filled)
}

const t = (n: number) => `${n.toLocaleString()}t`

async function contextCommand(agent: Operator): Promise<CommandResult> {
  const s = await agent.contextStatus()
  if (s.managedBy) return reply(managedContext(s, managerName(s.managedBy)))
  const fill = windowFill(s)
  const pct = Math.round(fill.fraction * 100)
  const lines = [
    `📊 context ${pct}% ${bar(fill.fraction)} ${fill.used.toLocaleString()} / ${s.contextLength.toLocaleString()}`,
  ]
  // Measured: the sent prompt, after stale tool output was cleared. The stored history below
  // can be larger, and past 100%, without the model ever seeing that much.
  if (fill.isMeasured) lines.push(`last prompt sent · stored history ~${t(s.totalUsed)}`)
  lines.push(
    `system prompt ~${t(s.systemPromptTokens)} · ${s.messageCount} messages ~${t(s.messageTokens)}`,
  )
  if (s.hasSummary) lines.push(`summary ~${t(s.summaryTokens)} (compacted)`)
  const available = fill.isMeasured ? Math.max(0, s.contextLength - fill.used) : s.available
  lines.push(`available ~${t(available)}`)
  return reply(lines.join('\n'))
}

/**
 * A hosted harness's own window: it compacts by itself, so there is no percentage of egirl's
 * limit to show and nothing to warn about. What egirl does know is still worth a line.
 */
function managedContext(s: ContextStatus, manager: string): string {
  const lines = [
    `📊 context managed by ${manager} · it compacts automatically; egirl's limit does not apply`,
  ]
  if (s.lastPromptTokens !== undefined) lines.push(`last prompt ${t(s.lastPromptTokens)}`)
  lines.push(`system prompt ~${t(s.systemPromptTokens)} · ${s.messageCount} messages`)
  return lines.join('\n')
}

/** The harness at a glance: is she busy, and where does this session stand. */
async function statusCommand(agent: Operator): Promise<CommandResult> {
  const s = await agent.contextStatus()
  const state = agent.isRunning() ? '⏳ running' : '🟢 idle'
  const context = s.managedBy
    ? `context managed by ${managerName(s.managedBy)}`
    : `context ${Math.round(windowFill(s).fraction * 100)}%`
  return reply(`${state} · ${s.sessionId} · ${context} · thinking ${describeThinking(agent)}`)
}

function settingsCommand(scope: CommandScope): CommandResult {
  const parts = [`🧠 thinking ${describeThinking(scope.agent)}`]
  if (scope.session) {
    const s = scope.session.get()
    parts.push(
      `🔁 mode ${s.mode}`,
      `🔢 maxTurns ${s.maxTurns}`,
      `💭 reasoning ${s.showReasoning ? 'on' : 'off'}`,
      `📈 stats ${s.showStats ? 'on' : 'off'}`,
      `📝 markdown ${s.renderMarkdown ? 'on' : 'off'}`,
    )
  }
  if (scope.verbosity) {
    const v = scope.verbosity.get()
    parts.push(`🛠️ tools ${v.tools ? 'on' : 'off'}`, `💭 reasoning ${v.thinking ? 'on' : 'off'}`)
  }
  // Which settings take effect when: an operator changed max_turns in its config file mid-run
  // and could not tell that it would only apply after a restart.
  const lines = [
    `⚡ now (set by command, back to the config on restart): ${parts.join(' · ')}`,
    '📄 at startup: egirl.toml and egirl.d/ (model, tools, channels, tasks, the max_turns ' +
      'default) and skills. Edit, then restart. The workspace files (SOUL.md and the rest) ' +
      'are read at startup and again on /wipe.',
  ]
  const drift = scope.configDrift?.changed() ?? []
  if (drift.length > 0) {
    lines.push(`⚠️ changed since startup, restart to apply: ${drift.join(', ')}`)
  }
  return reply(lines.join('\n'))
}

function helpCommand(scope: CommandScope): CommandResult {
  const gate = scope.builtinPermission ?? 'everyone'
  const mark = scope.caller && gate !== 'everyone' ? ` (${gate})` : ''
  const lines = [
    `🧠 /think <on|off|default> — thinking for this session${mark}`,
    `🟢 /status — busy or idle, context, thinking${mark}`,
    `📊 /context — how full the window is${mark}`,
    `⚙️ /settings — current settings, and which apply now or at restart${mark}`,
    `▶️ /continue — pick up a run that stopped at its turn cap${mark}`,
  ]
  for (const c of customCommands(scope.skills ?? [])) {
    const who = c.permission === 'everyone' ? '' : ` (${c.permission})`
    lines.push(`✨ /${c.name}${c.args ? ` <${c.args}>` : ''} — ${c.description}${who}`)
  }
  if (scope.verbosity) {
    lines.push(
      `🛠️ /tools <on|off> — show or hide tool-call lines${mark}`,
      `💭 /reasoning <on|off> — show or hide her reasoning${mark}`,
      `📢 /verbose · 🔇 /quiet — both at once${mark}`,
    )
  }
  if (scope.session) {
    lines.push(
      '🔁 /auto — continue past the turn cap without asking',
      '📈 /stats [on|off] — step, tokens, rate and context on the status line',
      '📝 /markdown [on|off] — render bold, code, headings and tables in replies',
      '🎨 /theme [name] — color theme for this session, with swatches',
      '🪵 /log [level] — log verbosity for this session: debug, info, warn, error',
      '🔢 /maxturns <1-500> — turn cap for a run',
      '💭 /reasoning — show reasoning inline',
      '🗺️ /plan <request> — plan first, run it once approved',
      '📚 /learn — turn what this session worked out into a skill',
      '🗜️ /compact — summarize older context now',
      '🧽 /wipe — start the session over',
      '📜 /prompt · 🐞 /debug — the system prompt, the session messages',
      '📋 /tasks — background tasks: list, details, run, pause, resume',
      '📥 /queue — messages waiting for the next turn',
      '🧹 /clear — drop queued messages',
      '↪️ /interrupt [n] — send the queued messages (or the oldest n) into the running turn now',
      '👋 /quit — exit',
    )
  }
  return reply(lines.join('\n'))
}

/** Interpret a slash command. `handled: false` means the text is for the model. */
export async function handleCommand(input: string, scope: CommandScope): Promise<CommandResult> {
  if (!isCommand(input)) return { handled: false }

  const [word, ...rest] = input.slice(1).trim().split(/\s+/)
  const cmd = (word ?? '').toLowerCase()
  const arg = rest.join(' ')
  const { agent, session } = scope
  if (!BUILTIN.has(cmd)) {
    const custom = customCommands(scope.skills ?? []).find((c) => c.name === cmd)
    if (custom) {
      if (!permitted(custom.permission, scope.caller)) return locked(custom.name, custom.permission)
      const skill = (scope.skills ?? []).find((sk) => sk.name === custom.skill)
      if (!skill) return reply(`⚠️ /${custom.name}: its skill is no longer loaded`)
      return { handled: true, turn: expandCommand(custom, skill, arg) }
    }
  }

  // /help stays open: it is how a stranger finds out what the talent does.
  const builtin = scope.builtinPermission ?? 'everyone'
  if (BUILTIN.has(cmd) && cmd !== 'help' && !permitted(builtin, scope.caller))
    return locked(cmd, builtin)

  switch (cmd) {
    case 'think':
      return thinkCommand(arg, agent)

    case 'status':
      return statusCommand(agent)

    case 'context':
      return contextCommand(agent)

    case 'settings':
      return settingsCommand(scope)

    case 'help':
      return helpCommand(scope)

    case 'continue':
      return { handled: true, turn: CONTINUE_PROMPT, isHarnessTurn: true }

    case 'auto':
      if (!session) return terminalOnly(cmd)
      return reply(`🔁 ${session.toggleMode()}`)

    case 'markdown': {
      if (!session) return terminalOnly(cmd)
      const next = parseOnOff(arg, session.get().renderMarkdown)
      if (next === undefined) return reply('📝 usage: /markdown [on|off]')
      return reply(`📝 ${session.set('renderMarkdown', next)}`)
    }

    case 'stats': {
      if (!session) return terminalOnly(cmd)
      const next = parseOnOff(arg, session.get().showStats)
      if (next === undefined) return reply('📈 usage: /stats [on|off]')
      return reply(`📈 ${session.set('showStats', next)}`)
    }

    case 'maxturns': {
      if (!session) return terminalOnly(cmd)
      const n = Number(arg)
      if (!Number.isInteger(n) || n < 1 || n > 500) return reply('🔢 usage: /maxturns <1-500>')
      return reply(`🔢 ${session.set('maxTurns', n)}`)
    }

    case 'reasoning': {
      if (session) return reply(`💭 ${session.set('showReasoning', !session.get().showReasoning)}`)
      if (scope.verbosity) {
        const next = parseOnOff(arg, scope.verbosity.get().thinking)
        if (next === undefined) return reply('💭 usage: /reasoning <on|off>')
        scope.verbosity.set({ thinking: next })
        return reply(`💭 reasoning ${next ? 'shown' : 'hidden'}`)
      }
      return terminalOnly(cmd)
    }

    case 'tools': {
      if (!scope.verbosity) return reply('🛠️ /tools is not available here')
      const next = parseOnOff(arg, scope.verbosity.get().tools)
      if (next === undefined) return reply('🛠️ usage: /tools <on|off>')
      scope.verbosity.set({ tools: next })
      return reply(`🛠️ tool-call lines ${next ? 'shown' : 'hidden'}`)
    }

    case 'verbose':
      if (!scope.verbosity && !session) return reply('📢 /verbose is not available here')
      scope.verbosity?.set({ tools: true, thinking: true })
      session?.set('showReasoning', true)
      return reply('📢 verbose — tool-call lines and reasoning shown')

    case 'quiet':
      if (!scope.verbosity && !session) return reply('🔇 /quiet is not available here')
      scope.verbosity?.set({ tools: false, thinking: false })
      session?.set('showReasoning', false)
      return reply('🔇 quiet — tool-call lines and reasoning hidden')

    case 'queue': {
      if (!session) return terminalOnly(cmd)
      const q = session.peek()
      if (q.length === 0) return reply('📥 queue empty')
      return reply(`📥 queued:\n${q.map((m, i) => `  ${i + 1}. ${m.text}`).join('\n')}`)
    }

    case 'clear':
      if (!session) return terminalOnly(cmd)
      return reply(`🧹 dropped ${session.clearQueue()} queued message(s)`)

    case 'quit':
    case 'exit':
      if (!session) return terminalOnly(cmd)
      return { handled: true, quit: true }

    // Unknown slash input is reported rather than sent to the model: a mistyped command that
    // silently becomes a chat message is confusing in a way a plain error is not.
    default:
      return reply(`❓ unknown command: /${cmd} — try /help`)
  }
}
