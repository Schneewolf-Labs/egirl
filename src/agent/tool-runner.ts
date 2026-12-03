import type { ChatResponse, ToolCall } from '../providers/types'
import type { Tool, ToolExecutor, ToolResult } from '../tools'
import type { ToolLock } from '../tools/lock'
import type { ToolCallContext } from '../tools/types'
import { previewToolOutput } from '../util/image-preview'
import { log } from '../util/logger'
import { type AgentContext, addMessage } from './context'
import { truncateToolResultSync } from './context-window'
import type { AgentEventHandler } from './events'
import { duplicateToolWarning } from './nudges'
import type { RunLedger } from './run-ledger'
import { publish } from './session-events'

/** Default max tokens per tool result — matches context-window.ts default */
const MAX_TOOL_RESULT_TOKENS = 8000

function toolContext(
  context: AgentContext,
  signal?: AbortSignal,
  events?: AgentEventHandler,
  lock?: ToolLock,
): ToolCallContext {
  const onToolProgress = events?.onToolProgress
  return {
    sessionId: context.sessionId,
    ...(onToolProgress && {
      onToolProgress: (call, text) => onToolProgress(call.id, call.name, text),
    }),
    ...(signal && { signal }),
    ...(context.runImages?.length && { images: context.runImages }),
    ...(context.runUserText && { userText: context.runUserText }),
    ...(lock && { lock }),
  }
}

/**
 * Execute the tool calls from a model response and append the paired
 * assistant/tool messages to the context. Detects repeated identical
 * calls and injects a loop warning so the model changes course.
 */
/**
 * Tells a loop apart from a re-check.
 *
 * The old rule warned on any call whose name and arguments had been seen anywhere in the run,
 * so "run the tests, edit, run the tests again" always drew a loop warning on the second run:
 * a third of otherwise clean bench trajectories carried that nudge, for doing exactly what a
 * careful engineer does after an edit. A loop is the same call again with nothing in between,
 * or the same call for the fifth time; running the tests three or four times over a run is
 * iteration, and the harder tasks in the ladder take exactly that.
 */
export class RepeatDetector {
  private counts = new Map<string, number>()
  private lastBatch = new Set<string>()

  /** Names of the calls in this batch that look like a loop. Records the batch. */
  repeats(calls: { name: string; arguments: unknown }[]): string[] {
    const names: string[] = []
    const batch = new Set<string>()
    for (const call of calls) {
      const key = `${call.name}:${JSON.stringify(call.arguments)}`
      const seen = this.counts.get(key) ?? 0
      if (this.lastBatch.has(key) || seen >= 4) names.push(call.name)
      this.counts.set(key, seen + 1)
      batch.add(key)
    }
    this.lastBatch = batch
    return names
  }
}

export async function runToolCalls(args: {
  response: ChatResponse
  context: AgentContext
  executor: ToolExecutor
  /** Loop-intrinsic tools (context rollover), run inline instead of through the executor. */
  intrinsic?: Map<string, Tool>
  seenToolCalls: RepeatDetector
  events?: AgentEventHandler
  signal?: AbortSignal
  /** The run's record of tool outcomes, for its wrap-up. */
  ledger?: RunLedger
  /** The shared-state lock this phase holds; tools release it during external waits. */
  lock?: ToolLock
}): Promise<{
  awaitingInput: boolean
  endRun?: { content: string }
  canEndSilently?: boolean
  security: string[]
  images: string[]
}> {
  const { response, context, executor, intrinsic, seenToolCalls, events, signal, lock } = args
  const calls = response.tool_calls ?? []

  const duplicateNames = seenToolCalls.repeats(calls)

  addMessage(context, {
    role: 'assistant',
    content: response.content,
    tool_calls: calls,
  })

  if (response.content && events?.onThinking) events.onThinking(response.content)
  events?.onToolCallStart?.(calls)

  let awaitingInput = false
  let endRun: { content: string } | undefined
  let canEndSilently = false
  const security: string[] = []
  const images: string[] = []
  const toolResults = await executeToolsWithHooks({
    toolCalls: calls,
    context,
    executor,
    intrinsic,
    events,
    signal,
    lock,
  })

  for (const [callId, result] of toolResults) {
    if (result.awaitingInput) awaitingInput = true
    if (result.endRun && !endRun) endRun = result.endRun
    if (result.canEndSilently) canEndSilently = true
    if (result.images) images.push(...result.images)
    for (const notice of result.security ?? []) {
      security.push(notice)
      publish(context.sessionId, { t: 'security', v: notice })
    }
    const preview = previewToolOutput(result.output, result.isImage)
    log.debug(
      'agent',
      `Tool ${callId}: ${preview.substring(0, 100)}${preview.length > 100 ? '...' : ''}`,
    )

    const call = calls.find((c) => c.id === callId)
    if (call) args.ledger?.record(call.name, call.arguments, result)
    events?.onToolCallComplete?.(callId, call?.name ?? 'unknown', result)

    // Full-payload tool record: post-mortems need the actual command and the actual output,
    // and the journal on the bus keeps it.
    publish(context.sessionId, {
      t: 'tool_done',
      v: {
        name: call?.name ?? 'unknown',
        success: result.success,
        args: JSON.stringify(call?.arguments ?? {}),
        output: preview,
      },
    })

    // Truncate oversized tool results at ingestion to prevent context bloat.
    const truncatedOutput = truncateToolResultSync(result.output, MAX_TOOL_RESULT_TOKENS)

    addMessage(context, {
      role: 'tool',
      content: truncatedOutput,
      tool_call_id: callId,
    })
  }

  if (duplicateNames.length > 0) {
    const names = [...new Set(duplicateNames)].join(', ')
    log.warn('agent', `Tool loop detected: repeated call(s) to ${names}`)
    addMessage(context, { role: 'user', content: duplicateToolWarning(names) })
    publish(context.sessionId, { t: 'repeat_warning', v: [...new Set(duplicateNames)] })
  }

  return {
    awaitingInput,
    security,
    images,
    ...(endRun && { endRun }),
    ...(canEndSilently && { canEndSilently }),
  }
}

async function executeToolsWithHooks(args: {
  toolCalls: ToolCall[]
  context: AgentContext
  executor: ToolExecutor
  intrinsic?: Map<string, Tool>
  events?: AgentEventHandler
  signal?: AbortSignal
  lock?: ToolLock
}): Promise<Map<string, ToolResult>> {
  const { toolCalls, context, executor, intrinsic, events, signal, lock } = args

  // Don't start new tools after the run is aborted — emit skip results so
  // tool messages stay paired with their tool_calls in history.
  const skippedResult = (): ToolResult => ({
    success: false,
    output: 'Skipped: agent run was cancelled',
  })

  // Intrinsic tools only touch the loop's own state, so they bypass the executor (and its
  // safety path) and the hooks. Results are reassembled in call order at the end.
  const intrinsicResults = new Map<string, ToolResult>()
  const external: ToolCall[] = []
  for (const call of toolCalls) {
    const tool = intrinsic?.get(call.name)
    if (!tool) {
      external.push(call)
      continue
    }
    intrinsicResults.set(call.id, await tool.execute(call.arguments, context.workspaceDir))
  }
  if (intrinsicResults.size > 0) {
    const externalResults = await executeToolsWithHooks({ ...args, toolCalls: external })
    return new Map(
      toolCalls.map((call) => [
        call.id,
        intrinsicResults.get(call.id) ?? externalResults.get(call.id) ?? skippedResult(),
      ]),
    )
  }

  if (!events?.onBeforeToolExec && !events?.onAfterToolExec) {
    if (signal?.aborted) {
      return new Map(toolCalls.map((call) => [call.id, skippedResult()]))
    }
    return executor.executeAll(
      toolCalls,
      context.workspaceDir,
      toolContext(context, undefined, events, lock),
    )
  }

  const results = new Map<string, ToolResult>()

  for (const call of toolCalls) {
    if (signal?.aborted) {
      results.set(call.id, skippedResult())
      continue
    }

    if (events?.onBeforeToolExec) {
      const shouldRun = await events.onBeforeToolExec(call)
      if (shouldRun === false) {
        const skipped: ToolResult = {
          success: false,
          output: `Tool ${call.name} skipped by hook`,
        }
        events?.onAfterToolExec?.(call, skipped)
        results.set(call.id, skipped)
        continue
      }
    }

    const result = await executor.execute(
      call,
      context.workspaceDir,
      toolContext(context, signal, events, lock),
    )
    events?.onAfterToolExec?.(call, result)

    results.set(call.id, result)
  }

  return results
}
