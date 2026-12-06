import type { AgentEventHandler, ModelActivity } from '../agent/events'
import type { ToolCall } from '../providers/types'
import { log } from '../util/logger'

/**
 * A live status line for a chat turn: one message that says what she is doing, edited in place
 * while she works and removed when the reply lands.
 *
 * Without it a long turn on a chat surface is a typing indicator for minutes and then a wall of
 * text, with the tool calls dumped in front of the reply as a code block. This replaces the dump
 * with something a person would say ("working… running a shell command · 3 steps · 0:42") and
 * keeps it out of the conversation once it is no longer news.
 *
 * Posted only once the turn has run for `thresholdMs` or used a tool, so a quick answer never
 * shows one. Edits are at least `minEditMs` apart (chat APIs rate-limit edits) and, when nothing
 * new happened, only every `clockMs` to move the clock. Everything here is cosmetic: a failed
 * post, edit or delete is logged and the turn carries on.
 */

/** One posted status message. */
export interface StatusMessage {
  edit(text: string): Promise<void>
  remove(): Promise<void>
}

/** How a surface posts a status message. */
export interface StatusSink {
  post(text: string): Promise<StatusMessage>
}

export interface StatusLineOptions {
  thresholdMs?: number
  minEditMs?: number
  clockMs?: number
  tickMs?: number
  now?: () => number
}

export interface StatusLine {
  /** Merge into the run's event handler. */
  events: AgentEventHandler
  /**
   * Part of the reply went out below the status message: take it down, and post a fresh one
   * (below the reply) only when she next calls a tool. Never throws.
   */
  lower(): Promise<void>
  /** The reply is out: stop, and take the status message down. Never throws. */
  finish(): Promise<void>
}

const EXACT: Record<string, string> = {
  web_search: 'searching the web',
  web_research: 'researching on the web',
  web_fetch: 'reading a web page',
  execute_command: 'running a shell command',
  code_agent: 'working with the code agent',
  read_file: 'reading a file',
  write_file: 'writing a file',
  edit_file: 'editing a file',
  list_directory: 'looking through files',
  glob_files: 'looking through files',
  run_code: 'running code',
  memory_set: 'saving a memory',
  report: 'writing up a report',
  peer_message: 'messaging a peer',
}

const FAMILY: Array<[string, string]> = [
  ['browser_', 'using the browser'],
  ['github_', 'checking GitHub'],
  ['gh_', 'checking GitHub'],
  ['git_', 'working in git'],
  ['memory_', 'checking her memory'],
  ['process_', 'running a process'],
  ['task_', 'managing tasks'],
]

/**
 * A known tool in plain words, from the fixed tables above only; undefined for any other name.
 * The Discord presence (discord-presence.ts) relies on this never echoing the name back.
 */
export function knownToolPhrase(name: string): string | undefined {
  if (Object.hasOwn(EXACT, name)) return EXACT[name]
  for (const [prefix, phrase] of FAMILY) {
    if (name.startsWith(prefix)) return phrase
  }
  return undefined
}

/** A tool call in plain words: "running a shell command". */
export function describeToolCall(name: string): string {
  return knownToolPhrase(name) ?? `using ${name.replace(/_/g, ' ').trim()}`
}

/** "812 B", "12.3 KB", "1.4 MB". */
export function formatSize(chars: number): string {
  if (chars < 1024) return `${chars} B`
  if (chars < 1024 * 1024) return `${(chars / 1024).toFixed(1)} KB`
  return `${(chars / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * A tool call the model is still writing, and how far along: "src/foo.ts · 12.3 KB" once its
 * path has streamed, "code_agent call · 1.2k chars" for a call without one.
 */
export function toolInputDetail(name: string, chars: number, path?: string): string {
  if (path) return chars > 0 ? `${path} · ${formatSize(chars)}` : path
  if (chars <= 0) return `${name} call`
  const size = chars >= 1000 ? `${(chars / 1000).toFixed(1)}k` : String(chars)
  return `${name} call · ${size} chars`
}

/** What the model is producing, in plain words: "writing src/foo.ts · 12.3 KB". */
export function describeActivity(activity: ModelActivity): string {
  if (activity.kind === 'thinking') return 'thinking'
  if (activity.kind === 'writing') return 'writing'
  const { name, chars, path } = activity
  return path
    ? `writing ${toolInputDetail(name, chars, path)}`
    : `writing a ${toolInputDetail(name, chars)}`
}

/** "0:42", "1:12", "12:05". */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${seconds.toString().padStart(2, '0')}`
}

function steps(n: number): string {
  return n === 1 ? '1 step' : `${n} steps`
}

export function startStatusLine(sink: StatusSink, opts: StatusLineOptions = {}): StatusLine {
  const thresholdMs = opts.thresholdMs ?? 4_000
  const minEditMs = opts.minEditMs ?? 2_000
  const clockMs = opts.clockMs ?? 10_000
  const now = opts.now ?? Date.now
  const startedAt = now()

  let stepCount = 0
  let doing = 'thinking'
  let isDirty = false
  let isFinished = false
  // Lowered by a streamed paragraph: only a tool call after `stepsAtLower` brings it back.
  let isLowered = false
  let stepsAtLower = 0
  let posting: Promise<StatusMessage | undefined> | undefined
  let editing: Promise<void> | undefined
  let lastEditAt = 0
  let shown = ''

  const render = (): string => {
    const parts = [`working… ${doing}`]
    if (stepCount > 0) parts.push(steps(stepCount))
    parts.push(formatElapsed(now() - startedAt))
    return parts.join(' · ')
  }

  const post = (): void => {
    const text = render()
    shown = text
    lastEditAt = now()
    isDirty = false
    posting = sink.post(text).catch((error) => {
      log.debug('status', 'Status message not posted:', error)
      return undefined
    })
  }

  const edit = (message: StatusMessage): void => {
    const text = render()
    lastEditAt = now()
    isDirty = false
    if (text === shown) return
    shown = text
    editing = message
      .edit(text)
      .catch((error) => log.debug('status', 'Status message not edited:', error))
      .finally(() => {
        editing = undefined
      })
  }

  const update = (): void => {
    if (isFinished) return
    if (!posting) {
      const isDue = isLowered
        ? stepCount > stepsAtLower
        : stepCount > 0 || now() - startedAt >= thresholdMs
      if (isDue) post()
      return
    }
    if (editing) return
    const since = now() - lastEditAt
    if (since < minEditMs) return
    if (!isDirty && since < clockMs) return
    const current = posting
    void current.then((message) => {
      if (message && !isFinished && !editing && posting === current) edit(message)
    })
  }

  const timer = setInterval(update, opts.tickMs ?? 1_000)

  const events: AgentEventHandler = {
    onToolCallStart(calls: ToolCall[]) {
      stepCount += calls.length
      const last = calls[calls.length - 1]
      if (last) doing = describeToolCall(last.name)
      isDirty = true
      update()
    },
    onToolCallComplete() {
      doing = 'thinking it over'
      isDirty = true
    },
    // A call being written grows ("writing src/foo.ts · 12.3 KB"); the edit throttle above
    // keeps that to one edit per `minEditMs`, however often the provider reports.
    onModelActivity(activity: ModelActivity) {
      const next = describeActivity(activity)
      if (next === doing) return
      doing = next
      isDirty = true
    },
  }

  const lower = async (): Promise<void> => {
    if (isFinished) return
    isLowered = true
    stepsAtLower = stepCount
    const current = posting
    posting = undefined
    const message = await current
    if (!message) return
    await editing
    await message
      .remove()
      .catch((error) => log.debug('status', 'Status message not lowered:', error))
  }

  const finish = async (): Promise<void> => {
    if (isFinished) return
    isFinished = true
    clearInterval(timer)
    const message = await posting
    if (!message) return
    await editing
    try {
      await message.remove()
    } catch (error) {
      log.debug('status', 'Status message not removed; leaving a footer:', error)
      const footer = `-# worked ${formatElapsed(now() - startedAt)} · ${steps(stepCount)}`
      await message.edit(footer).catch((e) => log.debug('status', 'Footer edit failed:', e))
    }
  }

  return { events, lower, finish }
}
