import { buildLearnPrompt } from '../agent/learn-prompt'
import type { ConfigDrift } from '../config/drift'
import { type HaltSwitch, haltedNotice } from '../halt/state'
import type { Operator } from '../operator/types'
import {
  type CommandResult,
  type CommandScope,
  customCommands,
  handleCommand,
  isCommand,
} from '../session/commands'
import { type PendingTurn, SessionController } from '../session/controller'
import type { Skill } from '../skills/types'
import type { TaskRunner, TaskStore } from '../tasks'
import { colors, DIM, RESET } from '../ui/theme'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { VERSION } from '../version'
import { type CommandContext, handleCLICommand } from './cli-commands'
import { CLI_COMMANDS, complete, menuItems } from './cli-complete'
import { renderDrained, renderQueuedMessage } from './cli-events'
import { appendHistory, loadHistory } from './cli-history'
import { type CLIInput, createCLIInput } from './cli-input'
import { interruptCommand } from './cli-interrupt'
import { logCommand } from './cli-log'
import { createStatusLine } from './cli-status'
import { tasksCommand } from './cli-tasks'
import { themeCommand } from './cli-theme'
import type { TerminalTitle } from './cli-title'
import { runTurns } from './cli-turn'
import { createWaitHistory } from './cli-wait'
import type { Channel } from './types'

/** Runtime services resolved asynchronously when the CLI starts before bootstrap finishes. */
export interface CLIReady {
  agent: Operator
  taskStore?: TaskStore
  skills?: Skill[]
  halt?: HaltSwitch
}

function isReadyPromise(value: Operator | Promise<CLIReady>): value is Promise<CLIReady> {
  return typeof (value as Promise<CLIReady>).then === 'function'
}

export interface CLIChannelOptions {
  showThinking?: boolean
  skillsDir?: string
  /** `[conversation] max_turns`: the session's starting turn cap. */
  maxTurns?: number
  /** The tasks.db this process has open, for /tasks. Absent when tasks are off. */
  taskStore?: TaskStore
  /** Loaded skills, for the slash commands they declare (`egirl.command` in SKILL.md). */
  skills?: Skill[]
  /** The config files as read at startup, so /settings can say when they changed since. */
  configDrift?: ConfigDrift
  /** Where ↑ history is saved between runs; absent keeps it for this run only. */
  historyPath?: string
  /** The tab title (`egirl - Juno`, marked while busy or asking); absent leaves it alone. */
  title?: TerminalTitle
  /** The instance's halt switch: /halt and /resume, and no turns while halted. */
  halt?: HaltSwitch
}

const EXIT_WORDS = new Set(['/exit', '/quit', 'exit', 'quit'])

export class CLIChannel implements Channel {
  readonly name = 'cli'
  private input: CLIInput | undefined
  private agent: Operator | undefined
  private ready: Promise<void>
  private isReady: boolean
  private readyError: unknown
  /** Queue, abort handle and mutable settings -- everything that outlives a single turn. */
  private session: SessionController
  /** Target directory for /learn-authored skills; undefined disables the command. */
  private skillsDir: string | undefined
  /** A command or turn is in progress; lines typed now are queued or answered alongside. */
  private busy = false
  /** Piped input only: lines read ahead of the turn, each run as its own turn in order. */
  private backlog: string[] = []
  private waits = createWaitHistory()
  private taskStore: TaskStore | undefined
  private skills: Skill[]
  /** Set once the background runner is up (it is built after the channel it reports to). */
  private taskRunner: TaskRunner | undefined
  private historyPath: string | undefined
  private configDrift: ConfigDrift | undefined
  /** The terminal prompt in use; the next waits for it (see prompt). */
  private prompting: Promise<unknown> = Promise.resolve()
  private title: TerminalTitle | undefined
  private halt: HaltSwitch | undefined

  constructor(agent: Operator | Promise<CLIReady>, options?: CLIChannelOptions) {
    if (isReadyPromise(agent)) {
      this.isReady = false
      this.ready = agent.then(
        (resolved) => {
          this.agent = resolved.agent
          if (resolved.taskStore !== undefined) this.taskStore = resolved.taskStore
          if (resolved.skills !== undefined) this.skills = resolved.skills
          if (resolved.halt !== undefined) this.halt = resolved.halt
          this.isReady = true
        },
        (error: unknown) => {
          this.readyError = error
          this.isReady = true
        },
      )
    } else {
      this.agent = agent
      this.isReady = true
      this.ready = Promise.resolve()
    }
    // The configured cap and reasoning display are the starting point; /maxturns and
    // /reasoning change them for this session only.
    this.session = new SessionController({
      ...(options?.maxTurns !== undefined && { maxTurns: options.maxTurns }),
      showReasoning: options?.showThinking ?? true,
    })
    this.skillsDir = options?.skillsDir
    this.taskStore = options?.taskStore
    this.skills = options?.skills ?? []
    this.historyPath = options?.historyPath
    this.configDrift = options?.configDrift
    this.title = options?.title
    this.halt = options?.halt
  }

  private async ensureReady(): Promise<Operator> {
    if (!this.isReady) {
      const status = createStatusLine(
        this.input?.isInteractive ? { sink: (t) => this.input?.setStatus(t) } : {},
      )
      status.set('starting')
      try {
        await this.ready
      } finally {
        status.stop()
      }
    }
    if (this.readyError) throw this.readyError
    if (!this.agent) throw new Error('CLI runtime failed to initialize')
    return this.agent
  }

  useTaskRunner(runner: TaskRunner): void {
    this.taskRunner = runner
  }

  /** `/tasks …`, answered the same at the prompt and mid-turn. Undefined: not that command. */
  private tasks(input: string): string | undefined {
    if (input !== '/tasks' && !input.startsWith('/tasks ')) return undefined
    if (!this.taskStore) return `${DIM}tasks are off in this process${RESET}`
    return tasksCommand(input.slice('/tasks'.length), {
      store: this.taskStore,
      ...(this.taskRunner && { runner: this.taskRunner }),
      notify: (text) => (this.input ? this.input.notice(text) : console.log(text)),
    })
  }

  /** Outbound: print a background task result to stdout */
  async send(_target: string, message: string): Promise<void> {
    const c = colors()
    process.stdout.write(`\n${c.accent}[background]${RESET} ${message}\n\n`)
  }

  async start(): Promise<void> {
    const c = colors()
    console.log(
      `\n${c.secondary}✦ egirl${RESET} ${DIM}${VERSION} — enter sends · esc interrupts · typing mid-turn queues · /exit quits${RESET}`,
    )
    console.log(
      `${DIM}  ${CLI_COMMANDS.map((s) => `/${s.name}`).join(' ')} · tab completes · ctrl-r searches history${RESET}\n`,
    )
    this.input = createCLIInput({
      onLine: (line) => this.onLine(line),
      onEscape: () => {
        if (this.session.interrupt()) this.input?.notice(`${c.warning}interrupting…${RESET}`)
      },
      // stdin can end without anyone calling stop() — a piped command, a redirected file, or
      // Ctrl-D. Whatever was already read still runs; nothing new is asked for.
      onClose: () => {
        this.input = undefined
      },
      complete: (line) =>
        complete(
          line,
          () => this.taskStore?.list().map((t) => t.name) ?? [],
          () => customCommands(this.skills).map((c) => c.name),
        ),
      menu: (prefix) =>
        menuItems(
          prefix,
          () => customCommands(this.skills),
          () => ({ context: this.agent?.contextWindow?.(), thinking: this.agent?.getThinking() }),
        ),
      queue: {
        peek: () => this.session.peek(),
        removeAt: (index) => this.session.removeAt(index),
        insertAt: (index, message) => this.session.insertAt(index, message),
        isBusy: () => this.busy,
      },
      ...(this.historyPath && { history: loadHistory(this.historyPath) }),
    })
    if (this.title) {
      const title = this.title
      title.start()
      // Every way out ends in 'exit' -- /exit, the signal handlers, a crash, stdin running dry.
      process.once('exit', () => title.stop())
    }
    this.idle()
  }

  async stop(): Promise<void> {
    this.input?.close()
    this.input = undefined
    this.title?.stop()
  }

  private idle(): void {
    this.input?.setPrompt(`${colors().primary}✦ you${RESET} `)
  }

  private onLine(line: string): void {
    const text = line.trim()
    if (!text) return
    if (this.historyPath && this.input?.isInteractive) appendHistory(this.historyPath, text)
    if (!this.busy) {
      // The live line is cleared on enter; this leaves what was sent in the scrollback.
      if (this.input?.isInteractive) console.log(`${colors().primary}✦ you${RESET} ${text}`)
      void this.work(text)
      return
    }
    if (!this.input?.isInteractive) {
      this.backlog.push(text)
      return
    }
    if (isCommand(text) && !EXIT_WORDS.has(text)) {
      this.commandMidTurn(text)
      return
    }
    this.session.enqueue(text)
    this.input.notice(renderQueuedMessage(text))
  }

  /** A slash command typed mid-turn is answered now; one that is a turn waits its turn. */
  private commandMidTurn(text: string): void {
    const c = colors()
    const tasks = this.tasks(text)
    if (tasks !== undefined) {
      this.input?.notice(tasks)
      return
    }
    const word = text.split(/\s+/)[0] ?? ''
    // Read-only terminal commands answer at once; the ones that change the session or start a
    // run of their own would collide with the turn in flight, so they say so instead of
    // falling through to "unknown command".
    if (word === '/log') {
      this.input?.notice(logCommand(text.slice(word.length)))
      return
    }
    if (word === '/theme') {
      this.input?.notice(themeCommand(text.slice('/theme'.length)))
      return
    }
    const agent = this.agent
    if (!agent) {
      this.input?.notice(`${DIM}still starting up — try again in a moment${RESET}`)
      return
    }
    if (word === '/interrupt') {
      this.input?.notice(
        interruptCommand(text.slice(word.length), { agent, session: this.session }),
      )
      return
    }
    if (word === '/prompt' || word === '/debug') {
      void handleCLICommand(word, this.commandCtx(agent))
      return
    }
    if (['/compact', '/wipe', '/plan', '/learn'].includes(word)) {
      this.input?.notice(
        `${c.warning}${word} can't run during a turn${RESET} ${DIM}— run it when this one ends, or press esc to stop it${RESET}`,
      )
      return
    }
    handleCommand(text, this.commandScope(agent))
      .then((r) => {
        this.screenAndQueue(r)
        if (r.turn) {
          this.session.enqueue(r.turn, { isHarnessTurn: r.isHarnessTurn })
          this.input?.notice(renderQueuedMessage(text))
        }
        if (r.message) this.input?.notice(`${c.accent}${r.message}${RESET}`)
      })
      .catch((error) => log.warn('cli', `command failed: ${errorMessage(error)}`))
  }

  private commandScope(agent: Operator): CommandScope {
    return {
      agent,
      session: this.session,
      skills: this.skills,
      ...(this.configDrift && { configDrift: this.configDrift }),
      ...(this.halt && { halt: this.halt, surface: 'cli' }),
    }
  }

  private commandCtx(agent: Operator): CommandContext {
    return {
      agent,
      showThinking: this.session.get().showReasoning,
      askApproval: () => this.askApproval(),
    }
  }

  /** True: handled. A turn: a command that expands into one (/continue). */
  private async handleCommand(input: string, agent: Operator): Promise<boolean | PendingTurn> {
    const tasks = this.tasks(input)
    if (tasks !== undefined) {
      console.log(`${tasks}\n`)
      return true
    }
    if (input === '/interrupt' || input.startsWith('/interrupt ')) {
      console.log(
        `${interruptCommand(input.slice('/interrupt'.length), { agent, session: this.session })}\n`,
      )
      return true
    }
    if (await handleCLICommand(input, this.commandCtx(agent))) return true
    // /learn is a turn, not a command: the caller rewrites it and runs it.
    if (input === '/learn' || input.startsWith('/learn ')) return false
    const shared = await handleCommand(input, this.commandScope(agent))
    if (!shared.handled) return false
    if (shared.quit) await this.quit()
    this.screenAndQueue(shared)
    if (shared.turn) return { text: shared.turn, isHarnessTurn: shared.isHarnessTurn }
    if (shared.message) console.log(`${colors().accent}${shared.message}${RESET}\n`)
    return true
  }

  /** What a shared command asks of the terminal itself: a clean screen, a message to edit. */
  private screenAndQueue(r: CommandResult): void {
    if (r.clearScreen) {
      if (this.input) this.input.clearScreen()
      else console.clear()
    }
    if (r.editQueued !== undefined && !this.input?.editQueued(r.editQueued)) {
      const c = colors()
      this.input?.notice(`${c.warning}/queue edit needs the interactive terminal${RESET}`)
    }
  }

  private async quit(): Promise<never> {
    console.log('Goodbye!')
    await this.stop()
    process.exit(0)
  }

  /** Run what was typed at the prompt -- a command, a turn, or both -- then whatever queued. */
  private async work(text: string): Promise<void> {
    this.busy = true
    // /exit is not a turn: the title goes straight back, with no ⏳ flash on the way out.
    if (!EXIT_WORDS.has(text.toLowerCase())) this.title?.setBusy(true)
    this.input?.setPrompt(`${colors().secondary}♡${RESET} `)
    try {
      if (EXIT_WORDS.has(text.toLowerCase())) await this.quit()
      if (text === '/clear') {
        if (this.input) this.input.clearScreen()
        else console.clear()
        return
      }
      if (text === '/theme' || text.startsWith('/theme ')) {
        console.log(`${colors().accent}${themeCommand(text.slice('/theme'.length))}${RESET}\n`)
        return
      }
      if (text === '/log' || text.startsWith('/log ')) {
        console.log(`${colors().accent}${logCommand(text.slice('/log'.length))}${RESET}\n`)
        return
      }
      const agent = await this.ensureReady()
      let pending = await this.toTurn(text, agent)
      // A command can take a while (/plan, /compact); anything typed meanwhile goes next.
      if (pending === undefined) {
        const before = this.session.peek().length
        pending = this.session.drainTurn()
        const queued = before - this.session.peek().length
        if (pending) console.log(renderDrained(pending.text, queued))
      }
      const halted = pending !== undefined ? this.halt?.state() : undefined
      if (halted?.halted) {
        console.log(`${colors().warning}${haltedNotice(halted)}${RESET}\n`)
        pending = undefined
      }
      if (pending !== undefined) {
        await runTurns(pending, {
          agent,
          session: this.session,
          input: this.input,
          waits: this.waits,
        })
      }
    } catch (error) {
      console.error(`\n${colors().error}Error:${RESET} ${errorMessage(error)}\n`)
    } finally {
      this.busy = false
      this.title?.setBusy(false)
      this.idle()
    }
    const next = this.backlog.shift()
    if (next !== undefined) void this.work(next)
  }

  /** What `text` sends to the model, or undefined when it was a command that answered itself. */
  private async toTurn(text: string, agent: Operator): Promise<PendingTurn | undefined> {
    const command = await this.handleCommand(text, agent)
    if (command === true) return undefined
    if (typeof command === 'object') return command
    // /learn rewrites the input and then runs as an ordinary turn -- the agent does the
    // distillation with its own tools, so interrupt/queue/status behave as in any turn.
    if (text === '/learn' || text.startsWith('/learn ')) {
      if (!this.skillsDir) {
        console.log(
          `${DIM}No skills directory configured — add [skills] dirs to egirl.toml.${RESET}\n`,
        )
        return undefined
      }
      return { text: buildLearnPrompt(text.slice('/learn'.length), this.skillsDir) }
    }
    return { text }
  }

  /**
   * Ask the terminal a question mid-turn (a gated permission request): `context` is printed
   * above, `question` takes the input line. One at a time, so two requests never share the line.
   * Undefined when there is no live terminal or the question was withdrawn (`signal`).
   */
  prompt(context: string, question: string, signal?: AbortSignal): Promise<string | undefined> {
    const run = async (): Promise<string | undefined> => {
      if (!this.input?.isInteractive || signal?.aborted) return undefined
      this.input.notice(`${colors().warning}${context}${RESET}`)
      const line = await this.asking(
        this.input.ask(`${colors().warning}${question}${RESET}`, signal),
      )
      return signal?.aborted ? undefined : line
    }
    const next = this.prompting.then(run, run)
    this.prompting = next.catch(() => undefined)
    return next
  }

  /** A line of our own above the input (an answer's acknowledgement). */
  notice(text: string): void {
    if (this.input) this.input.notice(`${DIM}${text}${RESET}`)
    else console.log(text)
  }

  /** The tab shows `❓` while the terminal waits on an answer. */
  private asking<T>(wait: Promise<T>): Promise<T> {
    return this.title ? this.title.asking(wait) : wait
  }

  private async askApproval(): Promise<boolean> {
    if (!this.input) return false
    const c = colors()
    const answer = await this.asking(
      this.input.ask(`${c.warning}Execute this plan?${RESET} ${DIM}(y/n)${RESET} `),
    )
    const lower = answer.trim().toLowerCase()
    return lower === 'y' || lower === 'yes'
  }
}

export function createCLIChannel(
  agent: Operator | Promise<CLIReady>,
  options?: CLIChannelOptions,
): CLIChannel {
  return new CLIChannel(agent, options)
}
