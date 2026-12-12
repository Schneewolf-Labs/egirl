import type {
  Options as ClaudeAgentOptions,
  query as SdkQuery,
} from '@anthropic-ai/claude-agent-sdk'
import type { AgentContext } from '../agent/context'
import { publish } from '../agent/session-events'
import type { ContextStatus } from '../agent/status'
import { stampIfEnabled } from '../agent/turn-stamp'
import type { AgentLoopOptions, AgentResponse } from '../agent/types'
import type { RuntimeConfig } from '../config'
import { DEFAULT_MAX_TURNS } from '../config/schema'
import type { ThinkingConfig } from '../providers/types'
import { log } from '../util/logger'
import { loadOptionalDep } from '../util/optional-dep'
import { TurnInput, textTurn } from './claude-input'
import { consumeQuery, thinkingOptions, userTurnWithImages } from './claude-messages'
import { createEgirlMcpServer, MCP_SERVER_NAME } from './claude-tools'
import { HostedSession, type HostedSessionDeps } from './hosted'
import type { HarnessOutcome, HarnessTurn } from './hosted-types'
import { describeModel } from './model-info'
import { CAP_GRACE } from './run-cap'
import type { SessionMap } from './session-map'
import type { ModelInfo, Operator } from './types'

/**
 * Claude as the operator: a Claude Code session, run through the Agent SDK on the user's own
 * subscription, whose only tools are egirl's.
 *
 * The SDK owns the loop, the transcript and the context window. The hosted session (./hosted)
 * supplies what makes it this instance rather than a stranger; this file is only the Claude
 * half: the SDK options, the in-process MCP server, and resuming the Claude session that
 * continues this egirl session. What the local loop does to keep a small model on the rails
 * (nudges, spiral and repetition guards, compaction, rollover) is deliberately not rebuilt
 * here: the harness has its own, and the model needs less.
 *
 * Not routing. An instance configured with `[operator] provider = "claude"` is a Claude
 * instance; it never falls back to the local model for a turn, and its background tasks run
 * here too. The local model still does the side work it always did (memory extraction, the
 * permission supervisor, a task's self-review).
 */

export type QueryFn = typeof SdkQuery

export interface ClaudeOperatorDeps extends HostedSessionDeps {
  sessions: SessionMap
  /**
   * Start a new Claude session rather than resume the stored one: a task run that begins
   * clean, as the local loop does when the runner hands it no transcript.
   */
  isFresh?: boolean
  /** The SDK entry point; tests hand in a fake. */
  queryFn?: QueryFn
}

/** The window the SDK reports against. An estimate for /context; the harness is the authority. */
const CLAUDE_CONTEXT_TOKENS = 200_000
/** What the CLI says when asked to resume a session it has no transcript for. */
const STALE_RESUME = 'No conversation found with session ID'

export class ClaudeOperator implements Operator {
  private session: HostedSession
  private config: RuntimeConfig
  private sessions: SessionMap
  private queryFn: QueryFn | undefined
  /** The running turn's input stream, while it takes messages. */
  private input: TurnInput | undefined

  constructor(deps: ClaudeOperatorDeps) {
    this.config = deps.config
    this.sessions = deps.sessions
    this.queryFn = deps.queryFn
    this.session = new HostedSession(deps, this, 'claude', CLAUDE_CONTEXT_TOKENS)
    if (deps.isFresh) this.sessions.delete(deps.sessionId)
  }

  run(message: string, options: AgentLoopOptions = {}): Promise<AgentResponse> {
    return this.session.run(message, options, (turn) => this.drive(turn))
  }

  interrupt(): boolean {
    return this.session.interrupt()
  }

  /**
   * Slip a message into the running turn: it goes down the turn's input stream and Claude reads
   * it at its next step. False once the turn has its result, or when none is running.
   */
  inject(message: string): boolean {
    if (!this.input?.push(stampIfEnabled(this.config, message))) return false
    publish(this.session.sessionId, { t: 'inject', v: message })
    return true
  }

  isRunning(): boolean {
    return this.session.isRunning()
  }

  setThinking(level: ThinkingConfig['level'] | undefined): void {
    this.session.setThinking(level)
  }

  getThinking(): { level: ThinkingConfig['level']; source: 'session' | 'config' } {
    return this.session.getThinking()
  }

  getContext(): AgentContext {
    return this.session.getContext()
  }

  describeModel(): ModelInfo {
    return describeModel(this.config)
  }

  contextStatus(): Promise<ContextStatus> {
    return this.session.contextStatus()
  }

  clearContext(): void {
    this.sessions.delete(this.session.sessionId)
    this.session.clear()
  }

  resetSession(): void {
    this.sessions.delete(this.session.sessionId)
    this.session.reset()
  }

  /**
   * One user turn. A resume id with no transcript behind it (a cleaned ~/.claude, another
   * machine) fails before anything runs: start over once rather than stay stuck on it. Only that
   * error: dropping the id on a network or login failure would lose the conversation for good.
   */
  private async drive(turn: HarnessTurn): Promise<HarnessOutcome> {
    const sessionId = this.session.sessionId
    const outcome = await this.query(turn)
    if (
      !outcome.error?.includes(STALE_RESUME) ||
      outcome.sawAssistant ||
      turn.controller.signal.aborted ||
      !this.sessions.get(sessionId)
    ) {
      return outcome
    }
    log.warn('operator', `Claude session for ${sessionId} would not resume; starting fresh`)
    this.sessions.delete(sessionId)
    return this.query(turn)
  }

  /** One SDK query: a single user turn against the resumed (or new) Claude session. */
  private async query(turn: HarnessTurn): Promise<HarnessOutcome> {
    const sessionId = this.session.sessionId
    const resumeId = this.sessions.get(sessionId)
    const { options } = turn
    const sdkOptions: ClaudeAgentOptions = {
      // A custom prompt replaces the Claude Code preset outright: this is the workspace's persona
      // and instructions, not a coding assistant's. Not snapshotted: by default Claude Code
      // records the first request's prompt in the transcript and replays it on every resume,
      // ignoring the prompt passed later, so the date and the workspace files froze at the
      // session's first turn (a session begun on a Monday still read Monday's date on Friday).
      // HostedSession rebuilds it per turn; an unchanged prompt is byte-identical and cached.
      systemPrompt: {
        type: 'custom',
        prompt: this.session.getContext().systemPrompt,
        snapshot: false,
      },
      // No built-ins. Every tool Claude sees is egirl's, through the one executor and its
      // safety layer, which is why the SDK's own permission gate is bypassed.
      tools: [],
      // Nothing from the machine's own Claude Code setup: no user or project settings, no
      // CLAUDE.md, and no MCP servers but egirl's. Without these the session also picks up the
      // login's claude.ai connectors and the workspace's AGENTS.md a second time.
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: {
        [MCP_SERVER_NAME]: {
          type: 'sdk',
          name: MCP_SERVER_NAME,
          instance: createEgirlMcpServer(turn.tools, turn.callTool),
        },
      },
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      cwd: this.session.getContext().workspaceDir,
      // An unbounded run (a task) ends on its own; the harness's guards stand in for the cap.
      // The cap itself is the session's: past it, tool calls are refused so Claude writes its
      // reply, and a Claude that keeps calling is stopped after the grace steps. The SDK's own
      // cap sits just beyond, as a backstop: at it the SDK ends the run with no turn to reply.
      ...(!options.unbounded && {
        maxTurns:
          (options.maxTurns ?? this.config.conversation.maxTurns ?? DEFAULT_MAX_TURNS) +
          CAP_GRACE +
          1,
      }),
      includePartialMessages: true,
      abortController: turn.controller,
      ...(this.config.operator?.model && { model: this.config.operator.model }),
      ...thinkingOptions(turn.thinking),
      ...(resumeId ? { resume: resumeId } : { sessionId: crypto.randomUUID() }),
    }

    const queryFn =
      this.queryFn ??
      (
        await loadOptionalDep<typeof import('@anthropic-ai/claude-agent-sdk')>(
          '@anthropic-ai/claude-agent-sdk',
          'the Claude operator',
        )
      ).query
    // Built per attempt: an input stream can be read once, and a stale resume retries.
    const input = new TurnInput(
      turn.images?.length ? userTurnWithImages(turn.body, turn.images) : textTurn(turn.body),
    )
    this.input = input
    try {
      return await consumeQuery(
        queryFn({ prompt: input.stream(), options: sdkOptions }),
        turn.controller,
        turn.events,
        (id) => this.sessions.set(sessionId, id),
        () => input.close(),
      )
    } finally {
      input.close()
      if (this.input === input) this.input = undefined
    }
  }
}
