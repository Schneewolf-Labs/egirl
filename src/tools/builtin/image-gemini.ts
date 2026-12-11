import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import type { ImageRequest } from './image-api'

/**
 * Gemini native image generation (Nano Banana) request/response helpers for
 * `POST /v1beta/models/{model}:generateContent`.
 */

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const GEMINI_ASPECT_RATIOS = [
  '1:1',
  '1:4',
  '4:1',
  '1:8',
  '8:1',
  '2:3',
  '3:2',
  '3:4',
  '4:3',
  '4:5',
  '5:4',
  '9:16',
  '16:9',
  '21:9',
].map((label) => {
  const [w, h] = label.split(':').map(Number)
  return { label, value: (w ?? 1) / (h ?? 1) }
})

const SUPPORTED_RATIO_SET = new Set(GEMINI_ASPECT_RATIOS.map((r) => r.label))

function nearestAspectRatio(ratio: number): string {
  let best = '1:1'
  let bestDist = Number.POSITIVE_INFINITY
  for (const r of GEMINI_ASPECT_RATIOS) {
    const dist = Math.abs(Math.log(ratio / r.value))
    if (dist < bestDist) {
      bestDist = dist
      best = r.label
    }
  }
  return best
}

function normalizeTier(tier: string): string {
  return tier === '512' ? '512' : tier.toUpperCase()
}

export interface GeminiImageConfig {
  aspectRatio?: string
  imageSize?: string
}

/**
 * Map a tool `size` string to Gemini's `generationConfig.imageConfig`.
 * Absent or "auto" omits `imageConfig`. For WxH <= 1536, `imageSize` is omitted so the model's
 * 1K default applies (and `gemini-2.5-flash-image`, which does not take `imageSize`, stays happy).
 */
export function geminiImageConfig(rawSize?: string): GeminiImageConfig | undefined {
  if (!rawSize) return undefined
  const s = rawSize.trim().toLowerCase()
  if (!s || s === 'auto') return undefined
  if (/^(512|[1248]k)$/.test(s)) return { imageSize: normalizeTier(s) }
  const ratio = s.match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)(?:\s+(512|[1248]k))?$/)
  if (ratio && Number(ratio[1]) > 0 && Number(ratio[2]) > 0) {
    const exact = `${ratio[1]}:${ratio[2]}`
    const aspectRatio = SUPPORTED_RATIO_SET.has(exact)
      ? exact
      : nearestAspectRatio(Number(ratio[1]) / Number(ratio[2]))
    return {
      aspectRatio,
      ...(ratio[3] && { imageSize: normalizeTier(ratio[3]) }),
    }
  }
  const wh = s.match(/^(\d+)\s*[x×*]\s*(\d+)$/)
  if (wh && Number(wh[1]) > 0 && Number(wh[2]) > 0) {
    const w = Number(wh[1])
    const h = Number(wh[2])
    const maxSide = Math.max(w, h)
    const imageSize =
      maxSide > 6144 ? '8K' : maxSide > 3072 ? '4K' : maxSide > 1536 ? '2K' : undefined
    return {
      aspectRatio: nearestAspectRatio(w / h),
      ...(imageSize && { imageSize }),
    }
  }
  return undefined
}

function sniffMime(path: string, bytes: Buffer): string {
  const byExt = MIME[extname(path).toLowerCase()]
  if (byExt) return byExt
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp'
  if (bytes.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif'
  return 'image/png'
}

export interface GeminiInlineImage {
  mimeType: string
  data: string
}

export function readGeminiInputs(paths: string[]): GeminiInlineImage[] {
  return paths.map((path) => {
    const bytes = readFileSync(path)
    return { mimeType: sniffMime(path, bytes), data: bytes.toString('base64') }
  })
}

export function buildGeminiRequest(
  req: ImageRequest,
  inputs: GeminiInlineImage[],
  seed?: number,
): Record<string, unknown> {
  const parts: Array<Record<string, unknown>> = [{ text: req.prompt }]
  for (const img of inputs) {
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } })
  }
  const imageConfig = geminiImageConfig(req.rawSize ?? req.size)
  return {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['IMAGE'],
      ...(seed !== undefined && { seed }),
      ...(imageConfig && { imageConfig }),
    },
  }
}

interface GeminiPart {
  thought?: boolean
  text?: unknown
  inlineData?: { mimeType?: unknown; data?: unknown }
  inline_data?: { mime_type?: unknown; data?: unknown }
}

interface GeminiCandidate {
  content?: { parts?: unknown }
  finishReason?: unknown
  finishMessage?: unknown
}

interface GeminiResponse {
  candidates?: unknown
  promptFeedback?: { blockReason?: unknown; blockReasonMessage?: unknown }
  modelVersion?: unknown
}

export type GeminiParseResult =
  | { ok: true; images: Buffer[]; model?: string }
  | { ok: false; error: string }

/**
 * Decode a 2xx generateContent response into image buffers. Interim thinking drafts
 * (`part.thought === true`) are skipped. When no image comes back, block/finish reasons and any
 * non-thought text are surfaced so the agent sees why.
 */
export function parseGeminiResponse(backend: string, body: string): GeminiParseResult {
  let parsed: GeminiResponse
  try {
    parsed = JSON.parse(body) as GeminiResponse
  } catch {
    return { ok: false, error: `Image backend ${backend} returned a response that is not JSON` }
  }
  const candidates = Array.isArray(parsed.candidates)
    ? (parsed.candidates as GeminiCandidate[])
    : []
  const images: Buffer[] = []
  const texts: string[] = []
  const reasons: string[] = []

  for (const candidate of candidates) {
    const parts = Array.isArray(candidate?.content?.parts)
      ? (candidate.content?.parts as GeminiPart[])
      : []
    for (const part of parts) {
      if (!part || part.thought === true) continue
      const inline = part.inlineData ?? part.inline_data
      if (inline && typeof inline.data === 'string' && inline.data.length > 0) {
        const mime =
          typeof (inline as { mimeType?: unknown }).mimeType === 'string'
            ? (inline as { mimeType: string }).mimeType
            : typeof (inline as { mime_type?: unknown }).mime_type === 'string'
              ? (inline as { mime_type: string }).mime_type
              : undefined
        if (!mime || mime.startsWith('image/')) {
          const buf = Buffer.from(inline.data.replace(/^data:[^,]*,/, ''), 'base64')
          if (buf.byteLength > 0) images.push(buf)
        }
      } else if (typeof part.text === 'string' && part.text.trim()) {
        texts.push(part.text.trim())
      }
    }
    if (typeof candidate?.finishReason === 'string' && candidate.finishReason !== 'STOP') {
      const msg =
        typeof candidate.finishMessage === 'string' && candidate.finishMessage.trim()
          ? `: ${candidate.finishMessage.trim()}`
          : ''
      reasons.push(`${candidate.finishReason}${msg}`)
    }
  }

  if (images.length > 0) {
    const model = typeof parsed.modelVersion === 'string' ? parsed.modelVersion : undefined
    return { ok: true, images, ...(model && { model }) }
  }

  if (typeof parsed.promptFeedback?.blockReason === 'string') {
    const msg =
      typeof parsed.promptFeedback.blockReasonMessage === 'string' &&
      parsed.promptFeedback.blockReasonMessage.trim()
        ? `: ${parsed.promptFeedback.blockReasonMessage.trim()}`
        : ''
    reasons.unshift(`prompt blocked (${parsed.promptFeedback.blockReason}${msg})`)
  }
  if (texts.length > 0) reasons.push(texts.join(' ').slice(0, 300))

  const detail = reasons.length > 0 ? `: ${reasons.join('; ')}` : ''
  return { ok: false, error: `Image backend ${backend} returned no image${detail}` }
}
