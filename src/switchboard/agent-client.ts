/**
 * One turn on an agent's egirl API: POST /chat with `stream: true` (docs/api.md#post-chat),
 * presenting the relay token and naming the Discord user in `relay_caller`.
 *
 * The reply text is followed as it streams: `token` frames are appended, and a `tool` frame
 * starts over, because text before a tool call is not necessarily the answer. `run_end.content`
 * is the authoritative reply; an `error` frame or a non-2xx answer throws.
 */

import type { FetchFn } from './discord-api'

export interface RelayIdentity {
  /** Discord user id. */
  userId: string
  name: string
  allowed: boolean
  owner: boolean
}

export interface TurnRequest {
  apiUrl: string
  token: string
  sessionId: string
  message: string
  caller: RelayIdentity
  /** The reply as written so far, each time it grows or starts over. */
  onText?: (text: string) => void
}

export interface TurnResult {
  content: string
  aborted: boolean
}

export async function runAgentTurn(
  req: TurnRequest,
  fetchFn: FetchFn = (url, init) => fetch(url, init),
): Promise<TurnResult> {
  const res = await fetchFn(`${req.apiUrl}/chat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${req.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      message: req.message,
      session_id: req.sessionId,
      stream: true,
      relay_caller: {
        surface: 'discord',
        user_id: req.caller.userId,
        name: req.caller.name,
        allowed: req.caller.allowed,
        owner: req.caller.owner,
      },
    }),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`agent API ${res.status}: ${detail.slice(0, 200)}`)
  }
  if (!res.body) throw new Error('agent API sent no body')

  let text = ''
  for await (const frame of sseFrames(res.body)) {
    const { t, v } = frame as { t?: string; v?: unknown }
    if (t === 'token' && typeof v === 'string') {
      text += v
      req.onText?.(text)
    } else if (t === 'tool') {
      if (text) req.onText?.('')
      text = ''
    } else if (t === 'run_end') {
      const end = (v ?? {}) as { content?: unknown; aborted?: unknown }
      return {
        content: typeof end.content === 'string' ? end.content : text,
        aborted: end.aborted === true,
      }
    } else if (t === 'error') {
      throw new Error(typeof v === 'string' ? v : 'the agent reported an error')
    }
  }
  throw new Error('agent API stream ended without run_end')
}

/** `data:` frames of an SSE body, parsed as JSON. Comments and unparseable frames are skipped. */
export async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true })
    let end = buffer.indexOf('\n\n')
    while (end !== -1) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
      if (data) {
        try {
          yield JSON.parse(data)
        } catch {}
      }
      end = buffer.indexOf('\n\n')
    }
  }
}
