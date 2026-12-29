import { attachmentNote, saveImageAttachments } from '../agent/attachments'
import { runAutoExtraction } from '../agent/background'
import {
  type AgentContext,
  addMessage,
  buildSystemPrompt,
  createAgentContext,
  type SystemPromptOptions,
} from '../agent/context'
import { type AgentEventHandler, publishingEvents } from '../agent/events'
import { ConversationHistory } from '../agent/history'
import { RECALL_PREFIX } from '../agent/recall'
import { endRun, publish, startRun } from '../agent/session-events'
import type { SessionMutex } from '../agent/session-mutex'
import type { ContextManager, ContextStatus } from '../agent/status'
import { turnLimitPlaceholder } from '../agent/turn-limit'
import { stampIfEnabled } from '../agent/turn-stamp'
import type { AgentLoopOptions, AgentResponse } from '../agent/types'
import type { RuntimeConfig } from '../config'
import { DEFAULT_MAX_TURNS } from '../config/schema'
import type { ConversationStore } from '../conversation'
import type { MemoryManager } from '../memory'
import { retrieveForContext } from '../memory/retrieval'
import type { LLMProvider, ThinkingConfig } from '../providers/types'
import { sanitizeContent } from '../safety/injection-scanner'
import type { Skill } from '../skills/types'
import type { ToolExecutor } from '../tools'
import type { ToolLock } from '../tools/lock'
import type { ToolCallContext, ToolResult } from '../tools/types'
import { errorMessage } from '../util/errors'
import { previewToolOutput } from '../util/image-preview'
import { log } from '../util/logger'
import { withGeneratedImages } from './codex-images'
import type { Drive, HarnessOutcome, ServedTool } from './hosted-types'
import {
  CAP_WRAPUP_MS,
  type CapUnit,
  capLimitName,
  capPlaceholder,
  capReachedNote,
  capRefusal,
  capVerdict,
  type RunCap,
} from './run-cap'
import { capNote, createRunSignals, noteResult, type RunSignals, wrapupNote } from './run-signals'
import type { Operator } from './types'

/**
 * The half of a hosted operator that is egirl's, whatever harness runs the model.
 *
 * A hosted harness (Claude Code, Codex) owns the loop, the transcript and the context window.
 * What makes the session this instance's rather than a stranger's is the same for every
 * harness: the system prompt built from the workspace, recall before a turn and extraction
 * after it, the conversation mirror the console reads, one run at a time per session, the
 * session bus, and every tool call served through the one executor with its run signals.
 * That lives here once; a harness supplies only `drive`, which runs one user turn.
 */

export interface HostedSessionDeps {
  config: RuntimeConfig
  toolExecutor: ToolExecutor
  sessionId: string
  /** The local model: memory extraction after a turn still runs there. */
  localProvider: LLMProvider
  auxProvider?: LLMProvider
  memory?: MemoryManager
  conversationStore?: ConversationStore
  skills?: Skill[]
  additionalContext?: string
  sessionMutex?: SessionMutex
}

/**
 * How long HostedSession waits for aborted in-flight tools to settle after a harness turn ends.
 * Covers execute_command's SIGTERM grace (5s) + hard-deadline slack (2s) without hanging forever
 * if a tool ignores AbortSignal.
 */
const TOOL_ABORT_DRAIN_MS = 8_000

async function drainPromises(
  pending: ReadonlySet<Promise<unknown>>,
  timeoutMs: number,
): Promise<void> {
  if (pending.size === 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.allSettled([...pending]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs)
    }),
  ])
  clearTimeout(timer)
}

interface ServeScope {
  toolCtx: ToolCallContext
  options: AgentLoopOptions
  events: AgentEventHandler
  signals: RunSignals
  controller: AbortController
  /** The run's turn cap; undefined for an unbounded run. */
  cap: RunCap | undefined
  /** The cap call has been served: the time budget for the reply starts. */
  onCapReached(): void
  /** Stop a run that will not wrap up at its cap. */
  stopAtCap(): void
  /** True once the run has published its terminal event (endRun). */
  isClosed(): boolean
}

export class HostedSession {
  private config: RuntimeConfig
  private executor: ToolExecutor
  private context: AgentContext
  private history: ConversationHistory
  private promptOptions: SystemPromptOptions
  private mutex: SessionMutex | null
  private memory: MemoryManager | null
  private sideProvider: LLMProvider
  private thinkingOverride: ThinkingConfig | undefined
  private activeRun: { controller: AbortController } | null = null
  private runChain: Promise<void> = Promise.resolve()
  private lastContextTokens = 0
  private nextCall = 0

  constructor(
    deps: HostedSessionDeps,
    /** The operator this session belongs to: what the bus hands to interrupt and inject. */
    private owner: Operator,
    /** `provider` on the response; the harness's name, and who manages the context window. */
    private provider: ContextManager,
    /** The window /context measures against until the harness reports its own. */
    private contextWindow: number,
    /** What the harness's turn cap counts: Claude's SDK counts steps; Codex's is egirl's, on calls. */
    private capUnit: CapUnit = 'step',
  ) {
    this.config = deps.config
    this.executor = deps.toolExecutor
    this.mutex = deps.sessionMutex ?? null
    this.memory = deps.memory ?? null
    this.sideProvider = deps.auxProvider ?? deps.localProvider
    this.promptOptions = { skills: deps.skills, additionalContext: deps.additionalContext }
    this.context = createAgentContext(deps.config, deps.sessionId, {
      ...this.promptOptions,
      tools: deps.toolExecutor.getDefinitions(),
    })
    this.history = new ConversationHistory(deps.conversationStore ?? null, deps.sessionId)
    this.history.hydrate(this.context)
  }

  get sessionId(): string {
    return this.context.sessionId
  }

  interrupt(): boolean {
    if (!this.activeRun) return false
    this.activeRun.controller.abort('interrupt')
    return true
  }

  isRunning(): boolean {
    return this.activeRun !== null
  }

  setThinking(level: ThinkingConfig['level'] | undefined): void {
    this.thinkingOverride = level === undefined ? undefined : { level }
  }

  getThinking(): { level: ThinkingConfig['level']; source: 'session' | 'config' } {
    if (this.thinkingOverride) return { level: this.thinkingOverride.level, source: 'session' }
    return { level: this.config.thinking.level, source: 'config' }
  }

  getContext(): AgentContext {
    return this.context
  }

  async contextStatus(): Promise<ContextStatus> {
    const systemPromptTokens = Math.ceil(this.context.systemPrompt.length / 4)
    const totalUsed = Math.max(this.lastContextTokens, systemPromptTokens)
    const window = this.contextWindow
    return {
      contextLength: window,
      systemPromptTokens,
      messageCount: this.context.messages.length,
      messageTokens: Math.max(0, totalUsed - systemPromptTokens),
      summaryTokens: 0,
      totalUsed,
      available: window - totalUsed,
      utilization: totalUsed / window,
      hasSummary: false,
      sessionId: this.context.sessionId,
      // What the harness reported for its last call; before one, only the estimate above.
      ...(this.lastContextTokens > 0 && { lastPromptTokens: this.lastContextTokens }),
      managedBy: this.provider,
    }
  }

  /** Forget the live conversation; the operator forgets its harness session alongside. */
  clear(): void {
    this.context = createAgentContext(this.config, this.context.sessionId, {
      ...this.promptOptions,
      tools: this.executor.getDefinitions(),
    })
    this.history.reset()
    this.lastContextTokens = 0
  }

  reset(): void {
    this.history.deleteStored()
    this.clear()
  }

  /** Runs on one session are serialized, as on the local loop. */
  async run(userMessage: string, options: AgentLoopOptions, drive: Drive): Promise<AgentResponse> {
    const previous = this.runChain
    let release = () => {}
    this.runChain = new Promise((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await this.runAdmitted(userMessage, options, drive)
    } finally {
      release()
    }
  }

  private async runAdmitted(
    userMessage: string,
    options: AgentLoopOptions,
    drive: Drive,
  ): Promise<AgentResponse> {
    const sessionId = this.context.sessionId
    const events = publishingEvents(sessionId, options.events)
    const controller = new AbortController()
    const external = options.signal
    const forwardAbort = () => controller.abort(external?.reason ?? 'external')
    if (external) {
      if (external.aborted) forwardAbort()
      else external.addEventListener('abort', forwardAbort, { once: true })
    }
    // Dedicated abort controller for this turn's tool calls: mirrors `controller` AND aborts
    // when `drive()` exits (e.g. a crashed ACP harness) without flipping `controller.signal.aborted`.
    const toolController = new AbortController()
    const forwardToolAbort = () => toolController.abort(controller.signal.reason)
    if (controller.signal.aborted) forwardToolAbort()
    else controller.signal.addEventListener('abort', forwardToolAbort, { once: true })
    const inFlightTools = new Set<Promise<ServedTool>>()
    let runClosed = false
    this.activeRun = { controller }
    startRun(sessionId, this.owner, userMessage)
    const startedAt = Date.now()
    const signals = createRunSignals()
    const cap = this.runCap(options)
    let capTimer: ReturnType<typeof setTimeout> | undefined
    const stopAtCap = (): void => {
      if (!cap || signals.capStopped || controller.signal.aborted) return
      signals.capStopped = true
      log.warn(
        'operator',
        `${this.provider} run did not wrap up at its ${capLimitName(cap)}; stopping it`,
      )
      controller.abort('turn_limit')
    }
    const onCapReached = (): void => {
      if (capTimer || !cap) return
      log.info(
        'operator',
        `${this.provider} run reached its ${capLimitName(cap)}; refusing further tool calls so it writes its reply`,
      )
      capTimer = setTimeout(stopAtCap, CAP_WRAPUP_MS)
    }
    let persisted = false

    try {
      // Refresh once per admitted user turn; keep this snapshot throughout the harness run.
      const parts = buildSystemPrompt(this.config, {
        ...this.promptOptions,
        tools: this.executor.getDefinitions(),
      })
      this.context.systemPrompt = parts.full
      this.context.stablePromptPrefix = parts.stable
      this.context.volatilePromptSuffix = parts.volatile

      const onToolProgress = events.onToolProgress
      const toolCtx: ToolCallContext = {
        sessionId,
        signal: toolController.signal,
        ...(!options.isHarnessTurn && { callerInstruction: userMessage }),
        // Calls here are named by the tool, as onToolCallComplete names them below.
        ...(onToolProgress && {
          onToolProgress: (call, text) => onToolProgress(call.name, call.name, text),
        }),
      }
      // The harness keeps its own transcript, so the arrival stamp rides in the turn's text.
      let text = stampIfEnabled(this.config, userMessage)
      let imagePaths: string[] | undefined
      if (options.images?.length) {
        const saved = saveImageAttachments(this.context.workspaceDir, sessionId, options.images)
        imagePaths = saved.map((s) => s.path)
        toolCtx.images = imagePaths
        const note = attachmentNote(saved)
        if (note) text = `${text}\n\n${note}`
      }
      addMessage(this.context, { role: 'user', content: text })
      // Mirrored before the harness starts: a restart mid-turn keeps the request.
      this.history.persistNew(this.context.messages)
      const extra = [...(options.extraTools?.values() ?? [])].map((t) => t.definition)
      const scope: ServeScope = {
        toolCtx,
        options,
        events,
        signals,
        controller,
        cap,
        onCapReached,
        stopAtCap,
        isClosed: () => runClosed,
      }
      let outcome: HarnessOutcome
      try {
        outcome = await drive({
          body: await this.withRecall(userMessage, text, options.isHarnessTurn),
          ...(options.images?.length && { images: options.images, imagePaths }),
          options,
          // Each harness step that calls tools is what its turn cap counts: the cap checklist
          // on the tool results needs to know how far in the run is.
          events: {
            ...events,
            onToolCallStart(calls) {
              signals.steps++
              events.onToolCallStart?.(calls)
            },
          },
          controller,
          thinking: this.getThinking().level,
          tools: [...this.executor.getDefinitions(), ...extra],
          callTool: (name, args) => {
            const pending = this.serve(name, args, scope)
            inFlightTools.add(pending)
            pending.then(
              () => inFlightTools.delete(pending),
              () => inFlightTools.delete(pending),
            )
            return pending
          },
        })
      } finally {
        toolController.abort('turn_ended')
        if (inFlightTools.size > 0) {
          log.warn(
            'operator',
            `${this.provider} turn ended with ${inFlightTools.size} in-flight tool call(s); aborting and draining`,
          )
          await drainPromises(inFlightTools, TOOL_ABORT_DRAIN_MS)
        }
      }
      if (outcome.error && !outcome.turnLimitReached && !controller.signal.aborted) {
        throw new Error(outcome.error)
      }

      // end_task stops the harness by aborting it; that is the run ending, not being cancelled.
      // So does a run stopped for calling past its cap.
      const aborted =
        controller.signal.aborted && signals.ended === undefined && !signals.capStopped
      // A run that reached its cap was told to wrap up: its reply, if it wrote one, stands,
      // and the runner still hears that the cap was hit.
      const turnLimitReached = outcome.turnLimitReached || signals.capReached
      // Out of turns: what the model last said stands, as the local loop's forced reply does.
      // Images the run's tools made are named in the reply, as a Codex operator's own are.
      const content = withGeneratedImages(
        signals.ended ??
          (outcome.content ||
            (turnLimitReached
              ? cap
                ? capPlaceholder(cap)
                : turnLimitPlaceholder(outcome.turns)
              : '')),
        signals.images,
      )
      addMessage(this.context, { role: 'assistant', content })
      this.history.persistNew(this.context.messages)
      persisted = true
      this.lastContextTokens = outcome.contextTokens || this.lastContextTokens
      if (outcome.contextWindow) this.contextWindow = outcome.contextWindow
      events.onResponseComplete?.()
      this.maybeRunAutoExtraction()
      runClosed = true
      endRun(sessionId, {
        t: 'run_end',
        v: {
          content,
          input_tokens: outcome.usage.input_tokens,
          output_tokens: outcome.usage.output_tokens,
          turns: outcome.turns,
          duration_ms: Date.now() - startedAt,
          aborted,
          awaiting: signals.awaitingInput,
          ...(turnLimitReached && { turn_limit_reached: true }),
        },
      })
      return {
        content,
        provider: this.provider,
        usage: outcome.usage,
        turns: outcome.turns,
        ...(outcome.thinking && { thinking: outcome.thinking }),
        ...(aborted && { aborted: true }),
        ...(signals.awaitingInput && { awaitingInput: true }),
        ...(turnLimitReached && { turnLimitReached: true }),
      }
    } catch (error) {
      runClosed = true
      endRun(sessionId, { t: 'error', v: errorMessage(error) })
      throw error
    } finally {
      runClosed = true
      // A failed turn's user message is kept, as on the local loop.
      if (!persisted) this.history.persistNew(this.context.messages)
      clearTimeout(capTimer)
      controller.signal.removeEventListener('abort', forwardToolAbort)
      external?.removeEventListener('abort', forwardAbort)
      this.activeRun = null
    }
  }

  /**
   * One tool call the harness asked for. The run's own tools run inline, never through the
   * shared executor, as the local loop runs them; everything else goes through the executor
   * and its safety layer, under the shared-state lock.
   */
  private async serve(
    name: string,
    args: Record<string, unknown>,
    scope: ServeScope,
  ): Promise<ServedTool> {
    if (scope.toolCtx.signal?.aborted) {
      return { result: { success: false, output: 'Tool call cancelled: the run was stopped' } }
    }
    const cwd = this.context.workspaceDir
    const { cap, signals } = scope
    // Calls are counted as they arrive, so parallel ones each get their own number.
    const count = this.capUnit === 'tool call' ? ++signals.calls : signals.steps
    const verdict = cap ? capVerdict(count, cap) : 'run'
    if (cap && (verdict === 'refuse' || verdict === 'stop')) {
      signals.capReached = true
      const refused = capRefusal(cap)
      this.reportServed(name, args, refused, scope)
      // Past the grace allowance: stop once this refusal is on its way back.
      if (verdict === 'stop') setTimeout(scope.stopAtCap, 0)
      return { result: refused }
    }
    const extra = scope.options.extraTools?.get(name)
    const call = (lock?: ToolLock) =>
      this.executor.execute(
        { id: `call_${this.nextCall++}`, name, arguments: args },
        cwd,
        lock ? { ...scope.toolCtx, lock } : scope.toolCtx,
      )
    const result = extra
      ? await extra.execute(args, cwd, scope.toolCtx)
      : await (this.mutex ? this.mutex.hold(call) : call())
    signals.ledger.record(name, args, result)
    this.reportServed(name, args, result, scope)
    // No further turns after end_task: stop the harness once this result is on its way back.
    if (noteResult(signals, result)) setTimeout(() => scope.controller.abort('end_task'), 0)
    const notes = [wrapupNote(signals, scope.options)]
    if (cap && verdict === 'last') {
      // One call is the last on a call cap; every call of the last step is, on a step cap, and
      // the model hears it once. (A parallel call refused first must not silence it.)
      if (this.capUnit === 'tool call' || !signals.capReached) notes.push(capReachedNote(cap))
      signals.capReached = true
      signals.capWarned = true
      scope.onCapReached()
    } else {
      notes.push(capNote(signals, cap?.max, this.capUnit === 'tool call' ? count : undefined))
    }
    const note = notes.filter(Boolean).join('\n\n')
    return { result, ...(note && { note }) }
  }

  /** A served (or refused) call, as the surfaces and the session bus hear of it. */
  private reportServed(
    name: string,
    args: Record<string, unknown>,
    result: ToolResult,
    scope: ServeScope,
  ): void {
    if (scope.isClosed()) return
    scope.events.onToolCallComplete?.(name, name, result)
    publish(this.context.sessionId, {
      t: 'tool_done',
      v: {
        name,
        success: result.success,
        args: JSON.stringify(args),
        output: previewToolOutput(result.output, result.isImage),
      },
    })
  }

  /** The run's turn cap, in the unit the harness counts; none for an unbounded run. */
  private runCap(options: AgentLoopOptions): RunCap | undefined {
    if (options.unbounded) return undefined
    const max = options.maxTurns ?? this.config.conversation.maxTurns ?? DEFAULT_MAX_TURNS
    return { max, unit: this.capUnit }
  }

  /** The turn's text, prefixed with recalled memory when proactive retrieval is on. */
  private async withRecall(
    userMessage: string,
    text: string,
    isHarnessTurn: boolean | undefined,
  ): Promise<string> {
    if (!this.memory || !this.config.memory.proactiveRetrieval) return text
    const recalled = await retrieveForContext(
      userMessage,
      this.memory,
      {
        scoreThreshold: this.config.memory.scoreThreshold,
        minMatchQuality: this.config.memory.minMatchQuality,
        maxResults: this.config.memory.maxResults,
        maxTokensBudget: this.config.memory.maxTokensBudget,
      },
      { isHarnessTurn },
    )
    return recalled ? `${RECALL_PREFIX}\n${sanitizeContent(recalled)}\n\n${text}` : text
  }

  private maybeRunAutoExtraction(): void {
    if (!this.memory || !this.config.memory.autoExtract) return
    if (this.config.local.isNone && !this.config.local.auxiliary) return
    const fresh = this.history.takeUnextracted(
      this.context.messages,
      this.config.memory.extractionMinMessages,
    )
    if (fresh.length === 0) return
    runAutoExtraction({
      messages: fresh,
      provider: this.sideProvider,
      memory: this.memory,
      sessionId: this.context.sessionId,
      minMessages: this.config.memory.extractionMinMessages,
      maxExtractions: this.config.memory.extractionMaxPerTurn,
    })
  }
}
