import { readFileSync } from 'node:fs'
import { basename, extname } from 'node:path'
import type { ImageBackendConfig } from '../../config'
import { errorMessage } from '../../util/errors'
import {
  buildGeminiRequest,
  type GeminiInlineImage,
  parseGeminiResponse,
  readGeminiInputs,
} from './image-gemini'

/**
 * HTTP client for `[image_gen]` backends: OpenAI Images API (POST /v1/images/generations and
 * /v1/images/edits, always asking for `b64_json`, with `extras = "sd_cpp"` for sd-server) and
 * Google Gemini native image generation (`provider = "gemini"`, Nano Banana over
 * POST /v1beta/models/{model}:generateContent). Every failure comes back as a value, never a
 * throw, so the tool can hand the model a readable error.
 */

export interface ImageRequest {
  prompt: string
  n: number
  size?: string
  /** Original size string before OpenAI WxH conversion (used by Gemini's imageConfig). */
  rawSize?: string
  seed?: number
  steps?: number
  negativePrompt?: string
  guidance?: number
}

/** The optional `schneewolf` block: the values the server actually used. */
export interface ImageRunInfo {
  model?: string
  seed?: number
  steps?: number
  size?: string
  elapsedMs?: number
}

export type ImageApiResult =
  | { ok: true; images: Buffer[]; info?: ImageRunInfo }
  | { ok: false; error: string }

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/**
 * The extensions as sd-server's `<sd_cpp_extra_args>` JSON (examples/server/api.md in
 * stable-diffusion.cpp), or undefined when none is given.
 */
function sdCppExtraArgs(req: ImageRequest): Record<string, unknown> | undefined {
  const sample = {
    ...(req.steps !== undefined && { sample_steps: req.steps }),
    ...(req.guidance !== undefined && { guidance: { txt_cfg: req.guidance } }),
  }
  const args = {
    ...(req.seed !== undefined && { seed: req.seed }),
    ...(req.negativePrompt && { negative_prompt: req.negativePrompt }),
    ...(Object.keys(sample).length > 0 && { sample_params: sample }),
  }
  return Object.keys(args).length > 0 ? args : undefined
}

/** The extensions as top-level request fields (the lab spec). */
function extensionFields(req: ImageRequest): Record<string, unknown> {
  return {
    ...(req.seed !== undefined && { seed: req.seed }),
    ...(req.steps !== undefined && { steps: req.steps }),
    ...(req.negativePrompt && { negative_prompt: req.negativePrompt }),
    ...(req.guidance !== undefined && { guidance: req.guidance }),
  }
}

/** The JSON-able request fields shared by generations and edits. */
function requestFields(backend: ImageBackendConfig, req: ImageRequest): Record<string, unknown> {
  const sdArgs = backend.extras === 'sd_cpp' ? sdCppExtraArgs(req) : undefined
  const prompt = sdArgs
    ? `${req.prompt} <sd_cpp_extra_args>${JSON.stringify(sdArgs)}</sd_cpp_extra_args>`
    : req.prompt
  return {
    prompt,
    n: req.n,
    response_format: 'b64_json',
    ...(backend.model && { model: backend.model }),
    ...(req.size && { size: req.size }),
    ...(backend.extras !== 'sd_cpp' && extensionFields(req)),
  }
}

/** Multipart body for /edits: one `image` part, or `image[]` parts when there are several. */
function editsForm(fields: Record<string, unknown>, inputs: string[]): FormData {
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) form.append(key, String(value))
  const field = inputs.length > 1 ? 'image[]' : 'image'
  for (const path of inputs) {
    const type = MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'
    form.append(field, new Blob([readFileSync(path)], { type }), basename(path))
  }
  return form
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function runInfo(raw: unknown): ImageRunInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const o = raw as Record<string, unknown>
  const info: ImageRunInfo = {
    ...(typeof o.model === 'string' && { model: o.model }),
    ...(num(o.seed) !== undefined && { seed: num(o.seed) }),
    ...(num(o.steps) !== undefined && { steps: num(o.steps) }),
    ...(typeof o.size === 'string' && { size: o.size }),
    ...(num(o.elapsed_ms) !== undefined && { elapsedMs: num(o.elapsed_ms) }),
  }
  return Object.keys(info).length > 0 ? info : undefined
}

/** The OpenAI error body's message, or a short slice of whatever the server sent. */
function errorText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; detail?: unknown }
    if (typeof parsed.error === 'string') return parsed.error
    if (typeof parsed.error?.message === 'string') return parsed.error.message
    if (typeof parsed.detail === 'string') return parsed.detail
  } catch {
    // not JSON: fall through to the raw text
  }
  return body.trim().slice(0, 300) || '(empty response body)'
}

/** Decode a 2xx response body into images; a body without any b64_json is an error. */
function parseImages(backend: string, body: string): ImageApiResult {
  let parsed: { data?: unknown; schneewolf?: unknown }
  try {
    parsed = JSON.parse(body)
  } catch {
    return { ok: false, error: `Image backend ${backend} returned a response that is not JSON` }
  }
  const data = Array.isArray(parsed.data) ? (parsed.data as Array<Record<string, unknown>>) : []
  const images = data
    .map((d) => d?.b64_json)
    .filter((b): b is string => typeof b === 'string' && b.length > 0)
    .map((b) => Buffer.from(b.replace(/^data:[^,]*,/, ''), 'base64'))
    .filter((b) => b.byteLength > 0)
  if (images.length === 0) {
    const hasUrl = data.some((d) => typeof d?.url === 'string')
    return {
      ok: false,
      error: `Image backend ${backend} returned no b64_json image${hasUrl ? ' (it sent a url instead; egirl asks for b64_json)' : ''}`,
    }
  }
  const info = runInfo(parsed.schneewolf)
  return { ok: true, images, ...(info && { info }) }
}

async function requestGeminiImages(
  backend: ImageBackendConfig,
  kind: 'generations' | 'edits',
  req: ImageRequest,
  inputs: string[],
  signal?: AbortSignal,
): Promise<ImageApiResult> {
  let inlineInputs: GeminiInlineImage[] = []
  if (kind === 'edits') {
    try {
      inlineInputs = readGeminiInputs(inputs)
    } catch (error) {
      return { ok: false, error: `Could not read the input image(s): ${errorMessage(error)}` }
    }
  }
  const model = backend.model || 'gemini-nano-banana-3'
  const url = `${backend.endpoint}/v1beta/models/${encodeURIComponent(model)}:generateContent`
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(backend.apiKey && { 'x-goog-api-key': backend.apiKey }),
  }
  const controller = new AbortController()
  let timedOut = false
  let firstError: string | undefined
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, backend.timeoutMs)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const startedAt = Date.now()

  const fail = (error: string): { ok: false; error: string } => {
    firstError ??= error
    controller.abort()
    return { ok: false, error }
  }

  const oneCall = async (
    i: number,
  ): Promise<{ ok: true; images: Buffer[]; model?: string } | { ok: false; error: string }> => {
    const seed = req.seed !== undefined ? req.seed + i : undefined
    const body = JSON.stringify(buildGeminiRequest(req, inlineInputs, seed))
    try {
      const res = await fetch(url, {
        // @ts-expect-error Bun extension: its own 300s default would fire before timeout_ms
        timeout: false,
        method: 'POST',
        headers,
        body,
        signal: controller.signal,
      })
      const text = await res.text()
      if (!res.ok) {
        return fail(`Image backend ${backend.name} failed (HTTP ${res.status}): ${errorText(text)}`)
      }
      const parsed = parseGeminiResponse(backend.name, text)
      if (!parsed.ok) return fail(parsed.error)
      return parsed
    } catch (error) {
      if (timedOut) {
        return fail(
          `Image backend ${backend.name} timed out after ${Math.round(backend.timeoutMs / 1000)}s`,
        )
      }
      if (signal?.aborted) {
        return fail('Image request cancelled: the run was stopped')
      }
      if (firstError) return { ok: false, error: firstError }
      return fail(
        `Could not reach image backend ${backend.name} at ${backend.endpoint}: ${errorMessage(error)}`,
      )
    }
  }

  try {
    const results = await Promise.all(Array.from({ length: req.n }, (_, i) => oneCall(i)))
    if (firstError) return { ok: false, error: firstError }
    const failed = results.find((r) => !r.ok)
    if (failed && !failed.ok) return failed
    const images: Buffer[] = []
    let reportedModel: string | undefined
    for (const r of results) {
      if (r.ok) {
        images.push(...r.images)
        if (!reportedModel && r.model) reportedModel = r.model
      }
    }
    const info: ImageRunInfo = {
      model: reportedModel ?? model,
      elapsedMs: Date.now() - startedAt,
      ...(req.seed !== undefined && req.n === 1 && { seed: req.seed }),
    }
    return { ok: true, images, info }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * One generations or edits request. `inputs` are image files for edits; `signal` is the run's,
 * so a cancelled run stops waiting on the server.
 */
export async function requestImages(
  backend: ImageBackendConfig,
  kind: 'generations' | 'edits',
  req: ImageRequest,
  inputs: string[] = [],
  signal?: AbortSignal,
): Promise<ImageApiResult> {
  if (backend.provider === 'gemini') {
    return requestGeminiImages(backend, kind, req, inputs, signal)
  }
  const fields = requestFields(backend, req)
  let body: string | FormData
  try {
    body = kind === 'edits' ? editsForm(fields, inputs) : JSON.stringify(fields)
  } catch (error) {
    return { ok: false, error: `Could not read the input image(s): ${errorMessage(error)}` }
  }
  const url = `${backend.endpoint}/v1/images/${kind}`
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, backend.timeoutMs)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(url, {
      // @ts-expect-error Bun extension: its own 300s default would fire before timeout_ms
      timeout: false,
      method: 'POST',
      headers: {
        ...(kind === 'generations' && { 'content-type': 'application/json' }),
        ...(backend.apiKey && { authorization: `Bearer ${backend.apiKey}` }),
      },
      body,
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) {
      return {
        ok: false,
        error: `Image backend ${backend.name} failed (HTTP ${res.status}): ${errorText(text)}`,
      }
    }
    return parseImages(backend.name, text)
  } catch (error) {
    if (timedOut) {
      return {
        ok: false,
        error: `Image backend ${backend.name} timed out after ${Math.round(backend.timeoutMs / 1000)}s`,
      }
    }
    if (signal?.aborted) return { ok: false, error: 'Image request cancelled: the run was stopped' }
    return {
      ok: false,
      error: `Could not reach image backend ${backend.name} at ${backend.endpoint}: ${errorMessage(error)}`,
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
