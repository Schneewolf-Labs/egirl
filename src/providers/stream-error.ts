import { ContextSizeError } from './types'

/**
 * An error llama-server sends after the stream has started (HTTP 200 already on the wire). Its
 * body is format_error_response's `{ code, message, type }`; context overflows at admission also
 * carry `n_prompt_tokens` / `n_ctx`, but a decode-time overflow (a unified KV shared by several
 * slots running out) is a plain `server_error` with "Context size has been exceeded." and no
 * numbers.
 */
export interface StreamErrorBody {
  code?: number
  message?: string
  type?: string
  n_prompt_tokens?: number
  n_ctx?: number
}

/**
 * The error payload in one SSE line, or undefined when the line is not an error. Current builds
 * send `data: {"error": {...}}`; older ones (examples/server, through early 2025) sent an
 * `error: {...}` field line with the bare body. A string `error` is taken as the message.
 */
export function parseStreamErrorLine(line: string): StreamErrorBody | undefined {
  const trimmed = line.trim()
  if (/^error:/.test(trimmed)) {
    const raw = trimmed.slice('error:'.length).trim()
    const parsed = tryParseJson(raw)
    if (parsed !== undefined && typeof parsed === 'object' && parsed !== null) {
      // Some proxies wrap it the OpenAI way even in the field form.
      const inner = (parsed as { error?: unknown }).error
      return toBody(inner ?? parsed) ?? { message: raw }
    }
    return { message: typeof parsed === 'string' ? parsed : raw }
  }
  if (!trimmed.startsWith('data:')) return undefined
  const parsed = tryParseJson(trimmed.slice('data:'.length).trim())
  if (typeof parsed !== 'object' || parsed === null || !('error' in parsed)) return undefined
  return toBody((parsed as { error: unknown }).error)
}

/**
 * The exception a mid-stream error becomes. A context overflow is a ContextSizeError so the agent
 * loop refits instead of reading the dead stream as an empty reply. The agent loop refits to
 * `contextSize`; a decode-time overflow reports no n_ctx, so the prompt the server counted is
 * used: refitting to it holds back the safety margin and output reserve, then trims to 70% of
 * what is left, which is well under what just overflowed. With no prompt count either, a
 * ContextSizeError would refit to 0 and keep only the last user message, so it stays a plain
 * error carrying the server's text for error-classify to judge.
 */
export function streamErrorToException(body: StreamErrorBody, promptTokens: number): Error {
  const message = body.message ?? JSON.stringify(body)
  if (body.type === 'exceed_context_size_error' && body.n_prompt_tokens && body.n_ctx) {
    return new ContextSizeError(body.n_prompt_tokens, body.n_ctx)
  }
  const m = message.match(/Prompt \((\d+) tokens\) exceeds context size \((\d+) tokens\)/)
  if (m?.[1] && m[2]) return new ContextSizeError(Number(m[1]), Number(m[2]))
  const isOverflow =
    body.type === 'exceed_context_size_error' || /context size has been exceeded/i.test(message)
  if (isOverflow && promptTokens > 0) return new ContextSizeError(promptTokens, promptTokens)
  const code = body.code !== undefined ? `${body.code} - ` : ''
  return new Error(`llama.cpp stream error: ${code}${message}`)
}

function toBody(value: unknown): StreamErrorBody | undefined {
  if (typeof value === 'string') return { message: value }
  if (typeof value !== 'object' || value === null) return undefined
  const v = value as Record<string, unknown>
  return {
    ...(typeof v.code === 'number' && { code: v.code }),
    ...(typeof v.message === 'string' && { message: v.message }),
    ...(typeof v.type === 'string' && { type: v.type }),
    ...(typeof v.n_prompt_tokens === 'number' && { n_prompt_tokens: v.n_prompt_tokens }),
    ...(typeof v.n_ctx === 'number' && { n_ctx: v.n_ctx }),
  }
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}
