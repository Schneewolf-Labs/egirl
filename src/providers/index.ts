import type { RuntimeConfig } from '../config'
import { antigravityHome } from '../tools/builtin/code-agent/antigravity'
import { createCodexProvider } from './codex'
import { createAuxFallbackProvider } from './fallback'
import { createLlamaCppProvider } from './llamacpp'
import type { LLMProvider } from './types'
import {
  createWitchgridActivityToucher,
  createWitchgridPromoter,
  createWitchgridReresolver,
} from './witchgrid'

export { type ApiMessage, toApiMessages } from './chat-format'
export { createLlamaCppProvider } from './llamacpp'
export { createLlamaCppTokenizer } from './llamacpp-tokenizer'
export {
  type ChatMessage,
  type ChatRequest,
  type ChatResponse,
  type ContentPart,
  ContextSizeError,
  getTextContent,
  type ImageContent,
  type LLMProvider,
  type TextContent,
  type ThinkingConfig,
  type Tokenizer,
  type ToolCall,
  type ToolDefinition,
  thinkingBudget,
} from './types'

export interface ProviderRegistry {
  local: LLMProvider
  /**
   * Optional smaller model for side work — compaction summaries and memory extraction.
   *
   * Those run on every compaction and every few turns, and they neither need the operator model's
   * capability nor should they occupy its slot: a summary generated under context pressure is what
   * turned a sixteen-search research run into "fresh project scaffolded", and it was produced by
   * the same 27B that was mid-task. Undefined means "use the main provider", which is the previous
   * behaviour exactly.
   */
  auxiliary?: LLMProvider
}

const NONE_PROVIDER: LLMProvider = {
  name: 'none',
  async chat() {
    return {
      content: '',
      toolCalls: [],
      usage: { input_tokens: 0, output_tokens: 0 },
      model: 'none',
    }
  },
}

export function createProviderRegistry(config: RuntimeConfig): ProviderRegistry {
  if (config.local.isCodex) return { local: createCodexProvider(config.local.model) }
  if (config.local.isAntigravity) {
    const binary =
      config.operator?.antigravityPath ?? config.channels.codeAgent?.antigravityPath ?? ''
    const home = antigravityHome({
      antigravityHome:
        config.operator?.antigravityHome ?? config.channels.codeAgent?.antigravityHome,
    })
    const model = config.local.model
    let inner: Promise<LLMProvider> | undefined
    const getInner = (): Promise<LLMProvider> => {
      inner ??= import('./antigravity').then((m) =>
        m.createAntigravityProvider({ binary, home, model }),
      )
      return inner
    }
    return {
      local: {
        name: model ? `antigravity:${model}` : 'antigravity',
        chat: async (req) => (await getInner()).chat(req),
      },
    }
  }
  if (config.local.isNone) return { local: NONE_PROVIDER }
  const local = createLlamaCppProvider(
    config.local.endpoint,
    config.local.model,
    config.local.staleStreamTimeoutMs,
    config.local.maxConcurrent,
    config.local.temperature,
    config.local.apiKey,
    config.local.witchgrid
      ? createWitchgridReresolver(config.local.witchgrid, config.local)
      : undefined,
    config.local.witchgrid
      ? createWitchgridPromoter(config.local.witchgrid, config.local)
      : undefined,
    config.local.isHosted,
    config.local.witchgrid
      ? createWitchgridActivityToucher(config.local.witchgrid, config.local)
      : undefined,
    config.local.witchgrid,
  )

  const aux = config.local.auxiliary
  if (!aux) return { local }

  const auxModel = createLlamaCppProvider(
    aux.endpoint,
    aux.model,
    config.local.staleStreamTimeoutMs,
    aux.maxConcurrent ?? 1,
    // Summaries and extractions want determinism far more than variety.
    aux.temperature ?? 0,
  )
  // A configured auxiliary that is down must not take side work down with it. With a configured
  // aux temperature, each side runs at its own model's temperature: the aux at that value, the
  // fallback at the operator's. Unset, both get the request as the caller sent it.
  const isPinned = aux.temperature !== undefined
  return {
    local,
    auxiliary: createAuxFallbackProvider({
      auxiliary: isPinned ? withTemperature(auxModel, aux.temperature) : auxModel,
      operator: isPinned ? withTemperature(local, config.local.temperature) : local,
      endpoint: aux.endpoint,
    }),
  }
}

/**
 * A provider whose temperature is fixed, whatever the request asks for.
 *
 * Every side-work caller sends `temperature: 0.1` per request, which wins over a provider
 * default, so an explicitly configured `[local.auxiliary] temperature` would otherwise never
 * apply. `undefined` drops the request's value, so the provider's own default (or the server's)
 * applies. Client `sampling` (the OpenAI-compatible API) still wins, as it does everywhere.
 */
export function withTemperature(
  provider: LLMProvider,
  temperature: number | undefined,
): LLMProvider {
  return {
    name: provider.name,
    chat: (req) => provider.chat({ ...req, temperature }),
  }
}
