import type { ImageRequest, ImageRunInfo } from './image-api'

/** The parameters generate_image and edit_image share, parsed and checked for the request. */

export const MAX_IMAGES = 4
/** Long side of the size an aspect ratio ("16:9") is mapped to. */
export const ASPECT_LONG_SIDE = 1024

const TIER_PX: Record<string, number> = {
  '512': 512,
  '1k': 1024,
  '2k': 2048,
  '4k': 4096,
  '8k': 8192,
}

/**
 * The `size` to send to OpenAI backends: "WxH" and "auto" pass through; a resolution tier
 * ("512", "1K", "2K", "4K", "8K") becomes a square WxH; an aspect ratio "W:H" (optionally
 * followed by a tier like "16:9 2K") becomes a WxH with that tier (default 1024) as the long
 * side and the short side rounded to a multiple of 64.
 */
export function resolveSize(size: unknown): { size?: string } | { error: string } {
  if (size === undefined || size === null || size === '') return {}
  if (typeof size !== 'string') return { error: 'size must be a string like "1024x1024" or "16:9"' }
  const s = size.trim().toLowerCase()
  if (s === 'auto') return { size: 'auto' }
  const wh = s.match(/^(\d+)\s*[x×*]\s*(\d+)$/)
  if (wh && Number(wh[1]) > 0 && Number(wh[2]) > 0)
    return { size: `${Number(wh[1])}x${Number(wh[2])}` }
  const tierOnly = TIER_PX[s]
  if (tierOnly !== undefined) return { size: `${tierOnly}x${tierOnly}` }
  const ratio = s.match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)(?:\s+(512|[1248]k))?$/)
  if (ratio && Number(ratio[1]) > 0 && Number(ratio[2]) > 0) {
    const w = Number(ratio[1])
    const h = Number(ratio[2])
    const longSide = ratio[3] ? (TIER_PX[ratio[3]] ?? ASPECT_LONG_SIDE) : ASPECT_LONG_SIDE
    const short = Math.max(64, Math.round((longSide * Math.min(w, h)) / Math.max(w, h) / 64) * 64)
    return { size: w >= h ? `${longSide}x${short}` : `${short}x${longSide}` }
  }
  return {
    error: `size "${size}" is not "WxH", "auto", a tier like "2K", or an aspect ratio like "16:9"`,
  }
}

function optionalInt(params: Record<string, unknown>, key: string): number | undefined | string {
  const v = params[key]
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(v)
  return Number.isInteger(n) ? n : `${key} must be an integer`
}

/** The request from the call's params, or an error message for the model. */
export function parseRequest(params: Record<string, unknown>): ImageRequest | string {
  const prompt = typeof params.prompt === 'string' ? params.prompt.trim() : ''
  if (!prompt) return 'prompt is required'
  const size = resolveSize(params.size)
  if ('error' in size) return size.error
  const n = optionalInt(params, 'n') ?? 1
  if (typeof n === 'string') return n
  if (n < 1) return 'n must be at least 1'
  const seed = optionalInt(params, 'seed')
  if (typeof seed === 'string') return seed
  const steps = optionalInt(params, 'steps')
  if (typeof steps === 'string') return steps
  const guidance =
    params.guidance === undefined || params.guidance === null ? undefined : Number(params.guidance)
  if (guidance !== undefined && !Number.isFinite(guidance)) return 'guidance must be a number'
  const negativePrompt =
    typeof params.negative_prompt === 'string' ? params.negative_prompt.trim() : ''
  const rawSize = typeof params.size === 'string' ? params.size.trim() : ''
  return {
    prompt,
    n: Math.min(n, MAX_IMAGES),
    ...size,
    ...(rawSize && { rawSize }),
    ...(seed !== undefined && { seed }),
    ...(steps !== undefined && { steps }),
    ...(negativePrompt && { negativePrompt }),
    ...(guidance !== undefined && { guidance }),
  }
}

export function describeInfo(info: ImageRunInfo | undefined): string {
  if (!info) return ''
  const parts = [
    info.model && `model ${info.model}`,
    info.seed !== undefined && `seed ${info.seed}`,
    info.size && `size ${info.size}`,
    info.steps !== undefined && `${info.steps} steps`,
    info.elapsedMs !== undefined && `${(info.elapsedMs / 1000).toFixed(1)}s`,
  ].filter(Boolean)
  return parts.length ? ` (${parts.join(', ')})` : ''
}
