import type { LLMProvider, SamplingParams, ThinkingConfig, Tokenizer } from '../providers/types'
import { log } from '../util/logger'
import { chatWithContextWindow } from './chat'
import { type AgentContext, addMessage } from './context'
import type { AgentEventHandler } from './events'
import { MAX_TURNS_SUMMARY_NUDGE } from './nudges'
import { type RunLedger, withRecord } from './run-ledger'

export interface ForceFinalResponseParams {
  provider: LLMProvider
  context: AgentContext
  contextLength: number
  tokenizer: Tokenizer
  cacheSlot?: number
  ledger: RunLedger
  totalUsage: { input_tokens: number; output_tokens: number }
  thinking?: ThinkingConfig
  events?: AgentEventHandler
  signal?: AbortSignal
  sampling?: SamplingParams
}

/**
 * Force a final text response after max turns are exhausted mid-tool-flow.
 * Runs one extra inference with no tools so the model summarizes where it
 * got to, instead of returning a stale assistant message from history.
 */
export async function forceFinalResponse(params: ForceFinalResponseParams): Promise<string> {
  const {
    provider,
    context,
    contextLength,
    tokenizer,
    cacheSlot,
    ledger,
    totalUsage,
    thinking,
    events,
    signal,
    sampling,
  } = params

  addMessage(context, {
    role: 'user',
    content: withRecord(MAX_TURNS_SUMMARY_NUDGE, ledger),
  })

  try {
    const result = await chatWithContextWindow({
      provider,
      systemPrompt: context.systemPrompt,
      messages: context.messages,
      conversationSummary: context.conversationSummary,
      tools: [],
      contextLength,
      tokenizer,
      cacheSlot,
      onToken: events?.onToken,
      onThinkingToken: events?.onThinkingToken,
      onPromptProgress: events?.onPromptProgress,
      thinking,
      signal,
      sampling,
    })
    events?.onModelTurn?.({
      messages: result.sentMessages,
      tools: [],
      thinking,
      response: result.response,
    })

    totalUsage.input_tokens += result.response.usage.input_tokens
    totalUsage.output_tokens += result.response.usage.output_tokens

    const content = result.response.content.trim()
    if (content) {
      addMessage(context, { role: 'assistant', content: result.response.content })
      return result.response.content
    }
  } catch (error) {
    log.warn('agent', 'Forced final response failed:', error)
  }

  return '[Agent reached maximum turns without producing a final response]'
}
