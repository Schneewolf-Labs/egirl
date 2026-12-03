import { log } from '../util/logger'
import {
  type EgirlConfig,
  IMAGE_EXTRAS_MODES,
  type ImageBackendConfig,
  type ImageExtrasMode,
  type RuntimeConfig,
} from './schema'

/**
 * `[image_gen]`: image servers speaking the OpenAI Images API (the lab's spec, plus anything
 * else that speaks it). No backends means no image tools, so the section resolves to undefined.
 * The endpoint is a base URL; a trailing `/v1` is accepted and dropped, since the client appends
 * `/v1/images/...` itself.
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
    const endpoint = b.endpoint.trim().replace(/\/+$/, '').replace(/\/v1$/, '')
    if (!/^https?:\/\/./i.test(endpoint)) {
      throw new Error(`[[image_gen.backends]] "${name}" endpoint must be an http(s) URL`)
    }
    const timeoutMs = b.timeout_ms ?? 300_000
    if (!(timeoutMs > 0)) {
      throw new Error(`[[image_gen.backends]] "${name}" timeout_ms must be positive`)
    }
    const extras = (b.extras?.trim() || 'fields') as ImageExtrasMode
    if (!IMAGE_EXTRAS_MODES.includes(extras)) {
      throw new Error(
        `[[image_gen.backends]] "${name}" extras must be ${IMAGE_EXTRAS_MODES.map((m) => `"${m}"`).join(' or ')}, got "${b.extras}"`,
      )
    }
    let apiKey: string | undefined
    if (b.api_key_env) {
      apiKey = env[b.api_key_env]?.trim() || undefined
      if (!apiKey) {
        log.warn('config', `[[image_gen.backends]] "${name}": ${b.api_key_env} is not set`)
      }
    }
    return {
      name,
      endpoint,
      ...(b.model && { model: b.model }),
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
