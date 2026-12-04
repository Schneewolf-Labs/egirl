import { colors, DIM, RESET } from '../ui/theme'
import { isCollapsible, RepeatCollapser, type Schedule } from './log-collapse'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

interface LogEntry {
  level: LogLevel
  category: string
  message: string
  data?: unknown
  timestamp: Date
}

/**
 * Render an Error the way a person reads one.
 *
 * `JSON.stringify(new Error('boom'))` is `{}` — `message`, `stack` and `name` are all
 * non-enumerable, so the one field anybody wanted is the one field dropped. Every
 * `log.error(category, message, error)` call in this codebase was printing its message and then a
 * literal `{}` underneath it.
 *
 * `cause` is followed because that chain is usually where the real failure is: a config load that
 * failed because a TOML parse failed because a file was unreadable reports only the outermost of
 * the three without it.
 */
function describeError(error: Error): string {
  const lines: string[] = [error.stack ?? `${error.name}: ${error.message}`]

  let cause: unknown = error.cause
  // Bounded: cause chains are short in practice, but a cycle would otherwise spin here forever.
  for (let depth = 0; cause instanceof Error && depth < 8; depth++) {
    lines.push(`caused by: ${cause.stack ?? `${cause.name}: ${cause.message}`}`)
    cause = cause.cause
  }

  return lines.join('\n')
}

/** An Error nested inside a payload loses its message exactly the way a top-level one does. */
function errorReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack }
  }
  return value
}

function formatData(data: unknown): string {
  if (typeof data === 'string') return data
  if (data instanceof Error) return describeError(data)

  try {
    // Errors are not the only thing this expression got wrong: a circular reference makes
    // JSON.stringify throw, and a throw inside the logger takes down the call site that was only
    // trying to report a problem.
    return JSON.stringify(data, errorReplacer, 2) ?? String(data)
  } catch {
    return String(data)
  }
}

function levelColor(level: LogLevel): string {
  const c = colors()
  switch (level) {
    case 'debug':
      return c.muted
    case 'info':
      return c.info
    case 'warn':
      return c.warning
    case 'error':
      return c.error
  }
}

export interface LoggerDeps {
  /** Where a finished line goes. Default: stderr, via console.error. */
  write?: (line: string) => void
  now?: () => number
  schedule?: Schedule
  /** Collapse repeated lines (see log-collapse.ts). Default: on unless EGIRL_LOG_COLLAPSE=0. */
  collapse?: boolean
}

function unrefTimeout(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms)
  // A pending summary must never keep a process alive.
  timer.unref?.()
  return () => clearTimeout(timer)
}

export class Logger {
  private minLevel: LogLevel = 'info'
  private write: (line: string) => void
  private now: () => number
  private collapser: RepeatCollapser | undefined

  constructor(deps: LoggerDeps = {}) {
    // Logs go to stderr so stdout carries only the program's actual output. That is what makes
    // `egirl cli -m "..." --json 2>/dev/null | jq` work; with logs on stdout the two are
    // interleaved and nothing downstream can parse the result.
    this.write = deps.write ?? ((line) => console.error(line))
    this.now = deps.now ?? Date.now
    const shouldCollapse = deps.collapse ?? process.env.EGIRL_LOG_COLLAPSE !== '0'
    if (shouldCollapse) {
      this.collapser = new RepeatCollapser({
        emit: (line) => this.print({ ...line, timestamp: new Date(this.now()) }),
        now: this.now,
        schedule: deps.schedule ?? unrefTimeout,
      })
    }
  }

  setLevel(level: LogLevel): void {
    this.minLevel = level
  }

  getLevel(): LogLevel {
    return this.minLevel
  }

  private shouldLog(level: LogLevel): boolean {
    const levels: LogLevel[] = ['debug', 'info', 'warn', 'error']
    return levels.indexOf(level) >= levels.indexOf(this.minLevel)
  }

  private formatMessage(entry: LogEntry): string {
    const color = levelColor(entry.level)
    const time = entry.timestamp.toISOString().slice(11, 23)
    const levelPad = entry.level.toUpperCase().padEnd(5)

    let msg = `${color}[${time}] ${levelPad}${RESET} ${DIM}[${entry.category}]${RESET} ${entry.message}`

    if (entry.data !== undefined) {
      msg += `\n${formatData(entry.data)}`
    }

    return msg
  }

  private print(entry: LogEntry): void {
    this.write(this.formatMessage(entry))
  }

  private log(level: LogLevel, category: string, message: string, data?: unknown): void {
    if (!this.shouldLog(level)) return

    // A line with data is never collapsed: the payload is the part that differs. Debug is left
    // alone too; it is on only while someone is watching.
    if (this.collapser && isCollapsible(level)) {
      if (data === undefined) {
        if (this.collapser.offer(level, category, message)) return
      } else {
        this.collapser.notePrinted(category)
      }
    }

    this.print({ level, category, message, data, timestamp: new Date(this.now()) })
  }

  /** Write out every pending repeat count. Called on process exit. */
  flushPending(): void {
    this.collapser?.flushAll()
  }

  debug(category: string, message: string, data?: unknown): void {
    this.log('debug', category, message, data)
  }

  info(category: string, message: string, data?: unknown): void {
    this.log('info', category, message, data)
  }

  warn(category: string, message: string, data?: unknown): void {
    this.log('warn', category, message, data)
  }

  error(category: string, message: string, data?: unknown): void {
    this.log('error', category, message, data)
  }
}

export const log = new Logger()

// Best effort: `process.exit` (which egirl's SIGINT/SIGTERM handler ends with) and a natural exit
// both fire this, and console.error is synchronous, so counts still pending make it out.
process.on('exit', () => log.flushPending())
