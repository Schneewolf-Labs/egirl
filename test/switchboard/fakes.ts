/**
 * A fake Discord for the switchboard tests: the REST routes it calls, served from memory through
 * an injectable fetch, and a gateway the test drives by hand. Plus a fake agent API that answers
 * POST /chat with SSE frames the test scripts.
 */

import type { FetchFn } from '../../src/switchboard/discord-api'
import type { Gateway, InboundMessage } from '../../src/switchboard/gateway'

export const BOT_TOKEN = 'bot-token-secret'

export interface FakeMessage {
  id: string
  webhookId: string
  content: string
  username?: string
  avatarUrl?: string
  allowedMentions?: unknown
  /** Every content it has had, post first. */
  history: string[]
  isDeleted: boolean
}

export interface FakeDiscord {
  fetch: FetchFn
  channels: Map<string, { id: string; name: string; parentId: string }>
  webhooks: Map<string, { id: string; token: string; channelId: string }>
  messages: FakeMessage[]
  typing: string[]
  calls: Array<{ method: string; path: string }>
}

const API = 'https://discord.com/api/v10'

export function fakeDiscord(): FakeDiscord {
  let nextId = 1000
  const id = () => String(nextId++)
  const d: FakeDiscord = {
    fetch: async () => new Response(),
    channels: new Map(),
    webhooks: new Map(),
    messages: [],
    typing: [],
    calls: [],
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  const notFound = (code: number) => json({ message: 'Unknown', code }, 404)

  d.fetch = async (url, init) => {
    if (!url.startsWith(API)) throw new Error(`unexpected url ${url}`)
    const u = new URL(url)
    const path = u.pathname.slice('/api/v10'.length)
    const method = init.method ?? 'GET'
    d.calls.push({ method, path })
    const headers = (init.headers ?? {}) as Record<string, string>
    const isBot = headers.Authorization === `Bot ${BOT_TOKEN}`
    const body = init.body ? JSON.parse(init.body as string) : undefined
    let m: RegExpMatchArray | null

    m = path.match(/^\/webhooks\/(\d+)\/([^/]+)(?:\/messages\/(\d+))?$/)
    if (m) {
      const hook = d.webhooks.get(m[1] as string)
      if (!hook || hook.token !== m[2]) return notFound(10015)
      if (!m[3] && method === 'POST') {
        const msg: FakeMessage = {
          id: id(),
          webhookId: hook.id,
          content: body.content,
          username: body.username,
          avatarUrl: body.avatar_url,
          allowedMentions: body.allowed_mentions,
          history: [body.content],
          isDeleted: false,
        }
        d.messages.push(msg)
        return json({ id: msg.id, content: msg.content, webhook_id: hook.id })
      }
      const msg = d.messages.find((x) => x.id === m?.[3] && x.webhookId === hook.id)
      if (!msg || msg.isDeleted) return notFound(10008)
      if (method === 'PATCH') {
        msg.content = body.content
        msg.history.push(body.content)
        return json({ id: msg.id, content: msg.content })
      }
      if (method === 'DELETE') {
        msg.isDeleted = true
        return new Response(null, { status: 204 })
      }
    }

    if (!isBot) return json({ message: '401: Unauthorized', code: 0 }, 401)

    m = path.match(/^\/guilds\/(\d+)\/channels$/)
    if (m && method === 'POST') {
      const ch = { id: id(), name: body.name, parentId: body.parent_id }
      d.channels.set(ch.id, ch)
      return json({ id: ch.id, name: ch.name, type: body.type, parent_id: ch.parentId })
    }
    m = path.match(/^\/channels\/(\d+)$/)
    if (m && method === 'GET') {
      const ch = d.channels.get(m[1] as string)
      return ch ? json({ id: ch.id, name: ch.name }) : notFound(10003)
    }
    m = path.match(/^\/channels\/(\d+)\/webhooks$/)
    if (m && method === 'POST') {
      if (!d.channels.has(m[1] as string)) return notFound(10003)
      const hook = { id: id(), token: `hooktoken-${id()}`, channelId: m[1] as string }
      d.webhooks.set(hook.id, hook)
      return json({ id: hook.id, token: hook.token, channel_id: hook.channelId, type: 1 })
    }
    m = path.match(/^\/webhooks\/(\d+)$/)
    if (m && method === 'GET') {
      const hook = d.webhooks.get(m[1] as string)
      return hook ? json({ id: hook.id, channel_id: hook.channelId, type: 1 }) : notFound(10015)
    }
    m = path.match(/^\/channels\/(\d+)\/typing$/)
    if (m && method === 'POST') {
      d.typing.push(m[1] as string)
      return new Response(null, { status: 204 })
    }
    return json({ message: `no fake for ${method} ${path}` }, 405)
  }
  return d
}

export interface FakeGateway extends Gateway {
  emit(message: Partial<InboundMessage> & { channelId: string }): void
  isStarted: boolean
}

export function fakeGateway(): FakeGateway {
  const handlers: Array<(m: InboundMessage) => void> = []
  const g: FakeGateway = {
    isStarted: false,
    onMessage: (h) => {
      handlers.push(h)
    },
    start: async () => {
      g.isStarted = true
    },
    stop: async () => {
      g.isStarted = false
    },
    emit: (partial) => {
      const message: InboundMessage = {
        content: 'hi',
        authorId: 'user-1',
        authorName: 'Nina',
        isBot: false,
        ...partial,
      }
      for (const h of handlers) h(message)
    },
  }
  return g
}

/** One scripted step of a fake /chat stream: a frame, or a pause. */
export type Step = { t: string; v: unknown } | { wait: number }

export interface FakeAgentApi {
  url: string
  requests: Array<{ auth: string | null; body: Record<string, unknown> }>
  script: (body: Record<string, unknown>) => Step[]
  stop(): void
}

export function fakeAgentApi(reply = 'hello from the agent'): FakeAgentApi {
  const api: FakeAgentApi = {
    url: '',
    requests: [],
    script: () => [{ t: 'run_end', v: { content: reply, aborted: false } }],
    stop: () => {},
  }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      const body = (await req.json()) as Record<string, unknown>
      api.requests.push({ auth: req.headers.get('authorization'), body })
      const steps = api.script(body)
      const enc = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(enc.encode(': open\n\n'))
          for (const step of steps) {
            if ('wait' in step) await Bun.sleep(step.wait)
            else controller.enqueue(enc.encode(`data: ${JSON.stringify(step)}\n\n`))
          }
          controller.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  api.url = `http://127.0.0.1:${server.port}`
  api.stop = () => server.stop(true)
  return api
}

export async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting')
    await Bun.sleep(5)
  }
}
