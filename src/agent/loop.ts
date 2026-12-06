import type { RuntimeConfig } from '../config'
import { DEFAULT_MAX_TURNS } from '../config/schema'
import type { ConversationStore } from '../conversation'
import type { MemoryManager } from '../memory'
import { withGeneratedImages } from '../operator/codex-images'
import { describeModel } from '../operator/model-info'
import type { ModelInfo, Operator, SessionOptions } from '../operator/types'
import { createLlamaCppTokenizer } from '../providers/llamacpp-tokenizer'
import type {
  ChatMessage,
  ChatResponse,
  LLMProvider,
  ThinkingConfig,
  Tokenizer,
} from '../providers/types'
import { securityFooter } from '../safety/egress-guard'
import type { ToolExecutor } from '../tools'
import { hasStrandedToolCall, stripStrandedToolCalls } from '../tools/format'
import type { ToolLock } from '../tools/lock'
import { errorMessage } from '../util/errors'
import { log } from '../util/logger'
import { runAutoExtraction } from './background'
import { slotFor } from './cache-slots'
import { chatWithContextWindow } from './chat'
import { CompactionScheduler } from './compaction'
import {
  type AgentContext,
  addMessage,
  buildSystemPrompt,
  createAgentContext,
  type SystemPromptOptions,
} from './context'
import {
  applyContextLength,
  type ContextChange,
  type ContextWindowInfo,
  contextWindowInfo,
} from './context-setting'
import { minimumContextLength } from './context-window'
import { publishingEvents } from './events'
import { forceFinalResponse } from './final-response'
import { buildHandoffRecord } from './handoff'
import { ConversationHistory } from './history'
import { DEFAULT_VALIDATION_FEEDBACK, validationFailedNudge } from './nudges'
import { attemptRecovery, resolveRecoveryCaps } from './recovery'
import { createRolloverTools, performRollover, type RolloverRequest } from './rollover'
import { createRunState } from './run-state'
import { endRun, publish, startRun } from './session-events'
import type { SessionMutex } from './session-mutex'
import { isReasoningLooping, SpiralDetector, turnSignature } from './spiral-guard'
import { type ContextStatus, computeContextStatus } from './status'
import { reportTokenBudget, TokenBudgetTracker } from './token-budget'
import { RepeatDetector, runToolCalls } from './tool-runner'
import { applyTurnNudges, mergeTools, prepareRunInput } from './turn-prep'
import { stampIfEnabled } from './turn-stamp'
import type { AgentLoopDeps, AgentLoopOptions, AgentResponse } from './types'

/**
 * Hard turn ceiling for an unbounded run. Not a normal stop — the failure detectors and the
 * agent's own conclusion end a healthy run long before this. Reaching it means every detector
 * failed to catch a runaway, which is logged as an error. High enough to never bound real work.
 */
const UNBOUNDED_SAFETY_CEILING = 10_000

/** Per-session operators; see src/operator. Kept under this name for the surfaces that use it. */
export type AgentFactory = (sessionId: string, opts?: SessionOptions) => Operator

export class AgentLoop implements Operator {
  private config: RuntimeConfig
  private toolExecutor: ToolExecutor
  private localProvider: LLMProvider
  private auxProvider: LLMProvider
  private memory: MemoryManager | null
  /** Where automatic learning goes: `memory`, or null when this loop only recalls. */
  private learnInto: MemoryManager | null
  private context: AgentContext
  private tokenizer: Tokenizer
  private conversationStore: ConversationStore | null
  private promptOptions: SystemPromptOptions
  private mutex: SessionMutex | null
  private history: ConversationHistory
  /** Set when the constructor reloaded a saved transcript; the first run briefs and clears it. */
  private resumed: { lastActiveAt?: number } | undefined
  private compactor = new CompactionScheduler()
  /** Prompt tokens of the last model call, kept past the run for the context readout. */
  private lastPromptTokens: number | undefined
  /**
   * The in-flight run, if any — the handle interrupt() and inject() act through. run() admits
   * one run at a time per loop (see `runChain`), so a single slot suffices.
   */
  private activeRun: { controller: AbortController; pendingInjections: string[] } | null = null
  /**
   * Settles when the last run admitted to this loop ends. Model: formal/ChatTurns.tla.
   */
  private runChain: Promise<void> = Promise.resolve()
  /**
   * The session's thinking setting when it differs from config.
   */
  private thinkingOverride: ThinkingConfig | undefined

  constructor(deps: AgentLoopDeps) {
    this.config = deps.config
    this.toolExecutor = deps.toolExecutor
    this.localProvider = deps.localProvider
    this.auxProvider = deps.auxProvider ?? deps.localProvider
    this.memory = deps.memory ?? null
    this.learnInto = deps.isMemoryReadOnly ? null : this.memory
    this.conversationStore = deps.conversationStore ?? null
    this.mutex = deps.sessionMutex ?? null
    this.promptOptions = { skills: deps.skills, additionalContext: deps.additionalContext }
    this.context = createAgentContext(deps.config, deps.sessionId, {
      ...this.promptOptions,
      tools: deps.toolExecutor.getDefinitions(),
    })
    const local = deps.config.local
    this.tokenizer = createLlamaCppTokenizer(() => local.endpoint, local.apiKey, {
      estimateOnly: local.isHosted === true,
    })
    this.history = new ConversationHistory(this.conversationStore, deps.sessionId)
    const hydrated = this.history.hydrate(this.context)
    if (deps.seedMessages) this.history.seed(this.context, deps.seedMessages)
    else if (hydrated) this.resumed = hydrated
  }

  private cacheSlot(): number | undefined {
    return slotFor(this.context.sessionId, this.config.local.cacheSlots)
  }

  /** Run a tool phase under the shared-state lock, which its tools release during external waits. */
  private async exclusive<T>(fn: (lock?: ToolLock) => Promise<T>): Promise<T> {
    return this.mutex ? this.mutex.hold(fn) : fn()
  }

  /** Abort the in-flight run, if any. Returns false when nothing is running. */
  interrupt(): boolean {
    if (!this.activeRun) return false
    this.activeRun.controller.abort('interrupt')
    return true
  }

  /** Queue a message into the in-flight run, delivered at the next turn boundary. */
  inject(message: string): boolean {
    if (!this.activeRun) return false
    this.activeRun.pendingInjections.push(stampIfEnabled(this.config, message)) // when it arrived
    publish(this.context.sessionId, { t: 'inject', v: message })
    return true
  }

  isRunning(): boolean {
    return this.activeRun !== null
  }

  /** Set the session's thinking level; `undefined` returns to the config default. */
  setThinking(level: ThinkingConfig['level'] | undefined): void {
    this.thinkingOverride = level === undefined ? undefined : { level }
  }

  /** The thinking level the next run will use, and whether it came from the session or config. */
  getThinking(): { level: ThinkingConfig['level']; source: 'session' | 'config' } {
    if (this.thinkingOverride) return { level: this.thinkingOverride.level, source: 'session' }
    return { level: this.config.thinking.level, source: 'config' }
  }

  async run(userMessage: string, options: AgentLoopOptions = {}): Promise<AgentResponse> {
    const previous = this.runChain
    let release = () => {}
    this.runChain = new Promise((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await this.runAdmitted(userMessage, options)
    } finally {
      release()
    }
  }

  private async runAdmitted(
    userMessage: string,
    options: AgentLoopOptions,
  ): Promise<AgentResponse> {
    if (this.compactor.isPending) {
      options.events?.onPhase?.('compacting')
      await this.compactor.drain()
      options.events?.onPhase?.('waiting')
    }

    // Refresh once per admitted user turn; every inference step of this run sends this snapshot.
    // Unchanged files rebuild byte-identical, so the server's cached prompt prefix still hits.
    const parts = buildSystemPrompt(this.config, {
      ...this.promptOptions,
      tools: this.toolExecutor.getDefinitions(),
    })
    this.context.systemPrompt = parts.full
    this.context.stablePromptPrefix = parts.stable
    this.context.volatilePromptSuffix = parts.volatile

    const { planningMode } = options
    const events = publishingEvents(this.context.sessionId, options.events)
    const runController = new AbortController()
    const externalSignal = options.signal
    const forwardAbort = () => runController.abort(externalSignal?.reason ?? 'external')
    if (externalSignal) {
      if (externalSignal.aborted) forwardAbort()
      else externalSignal.addEventListener('abort', forwardAbort, { once: true })
    }
    const signal = runController.signal
    this.activeRun = { controller: runController, pendingInjections: [] }
    const maxTurns = options.unbounded
      ? UNBOUNDED_SAFETY_CEILING
      : (options.maxTurns ?? this.config.conversation.maxTurns ?? DEFAULT_MAX_TURNS)
    const turnStartedAt = Date.now()

    const thinking: ThinkingConfig = this.thinkingOverride ?? {
      level: this.config.thinking.level,
      budgetTokens: this.config.thinking.budgetTokens,
    }

    const resumed = this.resumed
    this.resumed = undefined
    await prepareRunInput({
      userMessage,
      planningMode,
      images: options.images,
      isHarnessTurn: options.isHarnessTurn,
      resumed,
      context: this.context,
      memory: this.memory,
      config: this.config,
    })
    // The request is on disk before the first model call: a restart mid-run keeps it.
    this.history.persistNew(this.context.messages)

    const state = createRunState()
    const recoveryCaps = resolveRecoveryCaps({
      ...this.config.recovery,
      ...(options.sampling?.max_tokens !== undefined && { continuationRetries: 0 }),
    })
    const totalUsage = { input_tokens: 0, output_tokens: 0 }
    let finalContent = ''
    const provider = this.localProvider

    const budgetTracker = new TokenBudgetTracker(this.config.local.contextLength)

    let lastThinking: string | undefined
    let isPlanning = !!planningMode
    const seenToolCalls = new RepeatDetector()
    const spiral = new SpiralDetector()
    const consolidationInterval =
      options.consolidationInterval ?? this.config.conversation.consolidationInterval ?? 0
    const rolloverEnabled =
      options.contextRollover ?? this.config.conversation.contextRollover ?? false
    let rolloverRequest: RolloverRequest | undefined
    const intrinsicTools = rolloverEnabled
      ? createRolloverTools({
          contextLength: this.config.local.contextLength,
          lastInputTokens: () => state.lastInputTokens,
          requestRollover: (request) => {
            rolloverRequest = request
          },
        })
      : undefined
    const runTools = mergeTools(intrinsicTools, options.extraTools)
    const intrinsicDefs = [...(runTools?.values() ?? [])].map((t) => t.definition)
    const deadlineOpt = options.deadline
    const deadlineAt =
      typeof deadlineOpt === 'function' ? deadlineOpt : () => deadlineOpt as number | undefined
    const wrapupMarginMs = options.wrapupMarginMs ?? 7 * 60_000
    const wrapupTools = {
      extension: runTools?.has('request_extension') ?? false,
      endTask: runTools?.has('end_task') ?? false,
    }

    let runError: unknown
    let turnLimitReached = false
    let truncated = false
    startRun(this.context.sessionId, this, userMessage)
    try {
      while (state.turns < maxTurns) {
        if (signal?.aborted) {
          log.info('agent', 'Agent run aborted by signal')
          break
        }

        state.turns++

        applyTurnNudges({
          context: this.context,
          state,
          pendingInjections: this.activeRun?.pendingInjections,
          consolidationInterval,
          rolloverEnabled,
          contextLength: this.config.local.contextLength,
          unbounded: options.unbounded,
          maxTurns,
          deadline: deadlineAt(),
          wrapupMarginMs,
          wrapupTools,
        })

        const tools = isPlanning ? [] : [...this.toolExecutor.getDefinitions(), ...intrinsicDefs]

        let response: ChatResponse
        const inferenceStart = Date.now()
        try {
          const result = await chatWithContextWindow({
            provider,
            systemPrompt: this.context.systemPrompt,
            messages: this.context.messages,
            conversationSummary: this.context.conversationSummary,
            tools,
            contextLength: this.config.local.contextLength,
            tokenizer: this.tokenizer,
            onToken: events?.onToken,
            onThinkingToken: events?.onThinkingToken,
            onPromptProgress: events?.onPromptProgress,
            onToolInputProgress: (progress) =>
              events?.onModelActivity?.({ kind: 'tool_input', ...progress }),
            thinking,
            signal,
            cacheSlot: this.cacheSlot(),
            rollover: rolloverEnabled ? {} : undefined,
            sampling: options.sampling,
          })
          response = result.response
          events?.onModelTurn?.({ messages: result.sentMessages, tools, thinking, response })

          if (result.rollover) {
            this.rollOver(result.rollover, result.droppedMessages)
            state.lastContextBreakTurn = -Infinity
          } else if (result.wasTrimmed && this.config.conversation.contextCompaction) {
            this.scheduleCompaction(result.droppedMessages)
          }
        } catch (error) {
          if (signal?.aborted) {
            log.info('agent', 'Agent run aborted during inference')
            break
          }
          const err = error instanceof Error ? error : new Error(String(error))
          events?.onError?.(err)
          throw error
        }
        const inferenceDuration = Date.now() - inferenceStart

        state.lastInputTokens = response.usage.input_tokens
        if (response.usage.input_tokens > 0) this.lastPromptTokens = response.usage.input_tokens
        totalUsage.input_tokens += response.usage.input_tokens
        totalUsage.output_tokens += response.usage.output_tokens

        const turn = {
          model: response.model ?? provider.name,
          input_tokens: response.usage.input_tokens,
          output_tokens: response.usage.output_tokens,
          duration_ms: inferenceDuration,
          content: response.content ?? '',
          thinking: response.thinking ?? '',
          tool_calls: (response.tool_calls ?? []).map((c) => c.name).join(','),
        }
        publish(this.context.sessionId, { t: 'turn', v: turn })

        reportTokenBudget({
          tracker: budgetTracker,
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
          context: this.context,
          events,
        })

        if (response.thinking) {
          lastThinking = response.thinking
          events?.onThinking?.(response.thinking)
        }

        if (isReasoningLooping(response.thinking)) {
          log.warn(
            'agent',
            `Reasoning is looping within a turn (turn ${state.turns}) — aborting run`,
          )
          finalContent =
            `${state.accumulatedContent + response.content}\n\n` +
            `[Run aborted: the agent's reasoning entered a repetition loop.]`
          addMessage(this.context, { role: 'assistant', content: response.content })
          break
        }

        if (response.tool_calls && response.tool_calls.length > 0) {
          if (
            spiral.record(turnSignature(response.content, response.tool_calls, response.thinking))
          ) {
            log.warn(
              'agent',
              `Agent is repeating the same action across turns (turn ${state.turns}) — aborting run`,
            )
            finalContent =
              `${state.accumulatedContent + response.content}\n\n` +
              `[Run aborted: the agent began repeating the same action without progress.]`
            addMessage(this.context, { role: 'assistant', content: response.content })
            break
          }

          const toolOutcome = await this.exclusive((lock) =>
            runToolCalls({
              response,
              context: this.context,
              executor: this.toolExecutor,
              intrinsic: runTools,
              seenToolCalls,
              events,
              signal,
              ledger: state.ledger,
              lock,
            }),
          )
          // A whole tool round at once: the call never reaches the store without its results.
          this.history.persistNew(this.context.messages)
          if (toolOutcome.awaitingInput) state.awaitingInput = true
          state.securityNotices.push(...toolOutcome.security)
          state.generatedImages.push(...toolOutcome.images)

          state.toolsRan = true
          state.canEndSilently = toolOutcome.canEndSilently === true

          if (toolOutcome.endRun) {
            finalContent = toolOutcome.endRun.content
            events?.onResponseComplete?.()
            break
          }

          if (rolloverRequest) {
            const record = buildHandoffRecord(this.context.messages, {
              reason: 'requested',
              handoff: rolloverRequest.handoff,
            })
            rolloverRequest = undefined
            this.rollOver(record, this.context.messages)
            state.lastContextBreakTurn = -Infinity
          }

          if (signal?.aborted) {
            log.info('agent', 'Agent run aborted after tool execution')
            break
          }
          continue
        }

        const recovery = attemptRecovery(response, state, this.context, recoveryCaps)
        if (recovery.action === 'retry') continue
        if (recovery.action === 'abort') {
          finalContent = recovery.finalContent
          addMessage(this.context, { role: 'assistant', content: finalContent })
          break
        }

        const finalPiece = hasStrandedToolCall(response.content)
          ? stripStrandedToolCalls(response.content)
          : response.content

        finalContent = state.accumulatedContent + finalPiece
        truncated = response.finish_reason === 'length'
        addMessage(this.context, { role: 'assistant', content: finalPiece })

        if (events?.onPostResponseValidation && !state.validationRetried) {
          const validation = await events.onPostResponseValidation(finalContent)
          if (!validation.valid) {
            state.validationRetried = true
            const feedback = validation.feedback ?? DEFAULT_VALIDATION_FEEDBACK
            log.info('agent', `Post-response validation failed: ${feedback.slice(0, 100)}`)
            addMessage(this.context, { role: 'user', content: validationFailedNudge(feedback) })
            state.accumulatedContent = ''
            state.continuationRetries = 0
            continue
          }
        }

        events?.onResponseComplete?.()

        if (isPlanning) {
          isPlanning = false
          return {
            content: finalContent,
            provider: provider.name,
            usage: totalUsage,
            turns: state.turns,
            isPlan: true,
            thinking: lastThinking,
          }
        }

        if (
          this.activeRun?.pendingInjections.length &&
          !signal?.aborted &&
          state.turns < maxTurns
        ) {
          state.accumulatedContent = ''
          continue
        }
        break
      }

      if (state.turns >= maxTurns && !finalContent && !signal?.aborted) {
        if (options.unbounded) {
          log.error(
            'agent',
            `Unbounded run hit the ${UNBOUNDED_SAFETY_CEILING}-turn safety ceiling — a failure detector should have stopped it sooner`,
          )
        } else {
          log.warn('agent', `Exhausted max turns (${maxTurns}) without a final response`)
        }
        turnLimitReached = true
        finalContent = await forceFinalResponse({
          provider: this.localProvider,
          context: this.context,
          contextLength: this.config.local.contextLength,
          tokenizer: this.tokenizer,
          cacheSlot: this.cacheSlot(),
          ledger: state.ledger,
          totalUsage,
          thinking,
          events,
          signal,
          sampling: options.sampling,
        })
        events?.onResponseComplete?.()
      }

      this.maybeRunAutoExtraction()

      // Images the run's tools made are named in the reply, as a Codex operator's own are.
      const withImages = withGeneratedImages(finalContent, state.generatedImages)
      if (withImages !== finalContent)
        events?.onToken?.(withImages.slice(finalContent.trimEnd().length))
      finalContent = withImages

      if (state.securityNotices.length > 0 && this.config.safety.notifyUser) {
        const footer = securityFooter(state.securityNotices)
        events?.onToken?.(footer)
        finalContent += footer
      }

      return {
        content: finalContent,
        provider: provider.name,
        usage: totalUsage,
        turns: state.turns,
        thinking: lastThinking,
        continuationRetries: state.continuationRetries > 0 ? state.continuationRetries : undefined,
        aborted: signal?.aborted ? true : undefined,
        awaitingInput: state.awaitingInput ? true : undefined,
        turnLimitReached: turnLimitReached ? true : undefined,
        truncated: truncated ? true : undefined,
        securityNotices: state.securityNotices.length > 0 ? state.securityNotices : undefined,
      }
    } catch (error) {
      runError = error
      throw error
    } finally {
      this.activeRun = null
      this.context.runImages = undefined
      this.context.runUserText = undefined
      externalSignal?.removeEventListener('abort', forwardAbort)
      this.history.persistNew(this.context.messages)
      if (runError !== undefined) {
        endRun(this.context.sessionId, {
          t: 'error',
          v: errorMessage(runError),
        })
      } else {
        endRun(this.context.sessionId, {
          t: 'run_end',
          v: {
            content: finalContent,
            input_tokens: totalUsage.input_tokens,
            output_tokens: totalUsage.output_tokens,
            turns: state.turns,
            duration_ms: Date.now() - turnStartedAt,
            aborted: signal?.aborted ?? false,
            awaiting: state.awaitingInput,
            ...(turnLimitReached && { turn_limit_reached: true }),
          },
        })
      }
    }
  }

  private rollOver(record: ChatMessage, dropped: ChatMessage[]): void {
    performRollover({
      context: this.context,
      history: this.history,
      record,
      dropped,
      provider: this.auxProvider,
      memory: this.learnInto,
      conversationStore: this.conversationStore,
    })
  }

  private scheduleCompaction(droppedMessages: ChatMessage[]): void {
    this.compactor.schedule({
      droppedMessages,
      context: this.context,
      history: this.history,
      provider: this.auxProvider,
      memory: this.learnInto,
      conversationStore: this.conversationStore,
    })
  }

  private maybeRunAutoExtraction(): void {
    if (!this.learnInto || !this.config.memory.autoExtract) return

    const newMessages = this.history.takeUnextracted(
      this.context.messages,
      this.config.memory.extractionMinMessages,
    )
    if (newMessages.length === 0) return

    runAutoExtraction({
      messages: newMessages,
      provider: this.auxProvider,
      memory: this.learnInto,
      sessionId: this.context.sessionId,
      minMessages: this.config.memory.extractionMinMessages,
      maxExtractions: this.config.memory.extractionMaxPerTurn,
    })
  }

  getContext(): AgentContext {
    return this.context
  }

  /** Get a snapshot of the current context window usage */
  contextStatus(): Promise<ContextStatus> {
    return computeContextStatus(this.config, this.tokenizer, this.context, this.lastPromptTokens)
  }

  contextWindow(): ContextWindowInfo {
    return contextWindowInfo(this.config.local)
  }

  /** The window for every session of this process until restart; the config is shared. */
  async setContextLength(size: number | undefined): Promise<ContextChange> {
    const tools = this.toolExecutor.getDefinitions()
    const minimum = await minimumContextLength(this.context.systemPrompt, tools, this.tokenizer)
    return applyContextLength(this.config.local, size, minimum)
  }

  describeModel(): ModelInfo {
    return describeModel(this.config)
  }

  /** Manually trigger context compaction on the current conversation */
  async compactNow(): Promise<{ messagesBefore: number; messagesAfter: number }> {
    await this.compactor.drain()

    const messagesBefore = this.context.messages.length
    if (messagesBefore < 4) {
      return { messagesBefore, messagesAfter: messagesBefore }
    }

    const keepCount = 4
    const dropCount = messagesBefore - keepCount
    const droppedMessages = this.context.messages.slice(0, dropCount)
    const keptMessages = this.context.messages.slice(dropCount)

    this.scheduleCompaction(droppedMessages)
    this.lastPromptTokens = undefined

    this.context.messages = keptMessages
    this.history.replaceAll(keptMessages)

    return { messagesBefore, messagesAfter: keptMessages.length }
  }

  clearContext(): void {
    this.context = createAgentContext(this.config, this.context.sessionId, {
      ...this.promptOptions,
      tools: this.toolExecutor.getDefinitions(),
    })
    this.history.reset()
    this.compactor.reset()
    this.lastPromptTokens = undefined
  }

  resetSession(): void {
    this.history.deleteStored()
    this.clearContext()
  }
}

export function createAgentLoop(deps: AgentLoopDeps): AgentLoop {
  return new AgentLoop({
    ...deps,
    sessionId: deps.sessionId ?? crypto.randomUUID(),
  })
}
