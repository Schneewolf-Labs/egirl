import { log } from '../util/logger'
import {
  type EgirlConfig,
  IMAGE_EXTRAS_MODES,
  IMAGE_PROVIDERS,
  type ImageBackendConfig,
  type ImageExtrasMode,
  type ImageProvider,
  type RuntimeConfig,
} from './schema'

const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com'
const GEMINI_MODEL = 'gemini-nano-banana-3'
const GEMINI_KEY_ENV = 'GEMINI_API_KEY'

/**
 * `[image_gen]`: image servers speaking the OpenAI Images API (the lab's spec, plus anything
 * else that speaks it), or Gemini's generateContent (`provider = "gemini"`, Nano Banana). No
 * backends means no image tools, so the section resolves to undefined. The endpoint is a base
 * URL; a trailing `/v1` (or `/v1beta` for gemini) is accepted and dropped, since the client
 * appends the API path itself.
 */
export function resolveImageGenConfig(
  section: EgirlConfig['image_gen'],
  env: Record<string, string | undefined>,
): RuntimeConfig['imageGen'] {
  const raw = section?.backends ?? []
  if (raw.length === 0) {
    if (section?.default) throw new Error('[image_gen] default is set but no backends are')
    return undefined
  }
  const seen = new Set<string>()
  const backends = raw.map((b, i): ImageBackendConfig => {
    const name = b.name.trim()
    if (!name) throw new Error(`[[image_gen.backends]] #${i + 1} needs a name`)
    if (seen.has(name.toLowerCase())) {
      throw new Error(`[[image_gen.backends]] name "${name}" is used twice`)
    }
    seen.add(name.toLowerCase())
    const provider = (b.provider?.trim().toLowerCase() || 'openai') as ImageProvider
    if (!IMAGE_PROVIDERS.includes(provider)) {
      throw new Error(
        `[[image_gen.backends]] "${name}" provider must be ${IMAGE_PROVIDERS.map((p) => `"${p}"`).join(' or ')}, got "${b.provider}"`,
      )
    }
    const isGemini = provider === 'gemini'
    const rawEndpoint = b.endpoint?.trim() || (isGemini ? GEMINI_ENDPOINT : '')
    const endpoint = rawEndpoint
      .replace(/\/+$/, '')
      .replace(isGemini ? /\/v1(beta)?$/ : /\/v1$/, '')
    if (!/^https?:\/\/./i.test(endpoint)) {
      throw new Error(`[[image_gen.backends]] "${name}" endpoint must be an http(s) URL`)
    }
    const timeoutMs = b.timeout_ms ?? 300_000
    if (!(timeoutMs > 0)) {
      throw new Error(`[[image_gen.backends]] "${name}" timeout_ms must be positive`)
    }
    if (isGemini && b.extras !== undefined) {
      throw new Error(`[[image_gen.backends]] "${name}" extras is only for provider = "openai"`)
    }
    const extras = (b.extras?.trim() || 'fields') as ImageExtrasMode
    if (!IMAGE_EXTRAS_MODES.includes(extras)) {
      throw new Error(
        `[[image_gen.backends]] "${name}" extras must be ${IMAGE_EXTRAS_MODES.map((m) => `"${m}"`).join(' or ')}, got "${b.extras}"`,
      )
    }
    const keyEnv = b.api_key_env ?? (isGemini ? GEMINI_KEY_ENV : undefined)
    let apiKey: string | undefined
    if (keyEnv) {
      apiKey = env[keyEnv]?.trim() || undefined
      if (!apiKey) {
        log.warn('config', `[[image_gen.backends]] "${name}": ${keyEnv} is not set`)
      }
    }
    const model = isGemini ? b.model?.trim() || GEMINI_MODEL : b.model
    return {
      name,
      provider,
      endpoint,
      ...(model && { model }),
      ...(b.description?.trim() && { description: b.description.trim() }),
      ...(apiKey && { apiKey }),
      timeoutMs,
      edits: b.edits ?? true,
      extras,
    }
  })
  const wanted = section?.default?.trim()
  const chosen = wanted
    ? backends.find((b) => b.name.toLowerCase() === wanted.toLowerCase())
    : backends[0]
  if (!chosen) {
    throw new Error(`[image_gen] default "${wanted}" names no backend in [[image_gen.backends]]`)
  }
  return { defaultBackend: chosen.name, backends }
}
