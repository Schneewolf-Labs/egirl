/**
 * Streamed replies on Discord: the answer goes out a paragraph at a time as it is written, the
 * status message steps aside for it, and `stream_replies = false` keeps the single reply.
 */
import { describe, expect, test } from 'bun:test'
import type { AgentEventHandler } from '../../src/agent/events'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import type { Operator } from '../../src/operator/types'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const A = 'The first paragraph is long enough to go out on its own as a message.'
const B = 'The second paragraph is also long enough to stand by itself in the chat.'
const REPLY = `${A}\n\n${B}`

/** Says "checking…", searches, then writes REPLY, tokens a few characters at a time. */
function streamingAgent(): Operator {
  return {
    async run(_message: string, options?: { events?: AgentEventHandler }) {
      const events = options?.events ?? {}
      const emit = (text: string) => {
        for (let i = 0; i < text.length; i += 5) events.onToken?.(text.slice(i, i + 5))
      }
      events.onThinkingToken?.('private reasoning\n\n')
      emit('checking…')
      events.onToolCallStart?.([{ id: '1', name: 'web_search', arguments: { query: 'x' } }])
      await wait(5)
      events.onToolCallComplete?.('1', 'web_search', { success: true, output: '' })
      emit(REPLY)
      return { content: REPLY, provider: 'local' }
    },
    inject: () => false,
    isRunning: () => false,
    interrupt: () => false,
  } as unknown as Operator
}

interface Out {
  /** Everything posted, in order: "reply:", "send:" or "status:" plus the text. */
  posts: string[]
  deleted: number
  /** Whether the last reply message carries the Show work button. */
  lastHasButton: boolean
}

function fakeMessage(out: Out): unknown {
  const record = (kind: string, payload: unknown) => {
    const p =
      typeof payload === 'string' ? { content: payload } : (payload as Record<string, unknown>)
    const content = String(p.content ?? '')
    const components = (p.components as Array<{ components: Array<{ customId?: string }> }>) ?? []
    const isStatus = content.startsWith('working…')
    out.posts.push(`${isStatus ? 'status' : kind}:${content}`)
    if (!isStatus) out.lastHasButton = components.length > 0
  }
  const channel = {
    id: 'dm-chan',
    type: 1,
    send: async (payload: unknown) => {
      record('send', payload)
      return { edit: async () => {}, delete: async () => void out.deleted++ }
    },
    sendTyping: async () => {},
  }
  return {
    author: { id: 'u1', bot: false, tag: 'u1', username: 'u1', displayName: 'Nick' },
    channel,
    guild: null,
    content: 'look it up',
    createdAt: new Date(),
    mentions: { has: () => false },
    reactions: { cache: new Map() },
    react: async () => {},
    reply: async (payload: unknown) => record('reply', payload),
  }
}

async function runOne(config: Partial<DiscordConfig>): Promise<Out> {
  const channel = new DiscordChannel(() => streamingAgent(), {
    token: 't',
    allowedChannels: ['dm'],
    allowedUsers: ['u1'],
    ownerUsers: [],
    passiveChannels: [],
    batchWindowMs: 10,
    ...config,
  }) as unknown as { handleMessage(m: unknown): Promise<void> }
  const out: Out = { posts: [], deleted: 0, lastHasButton: false }
  await channel.handleMessage(fakeMessage(out))
  await wait(60)
  return out
}

describe('streamed replies on Discord', () => {
  test('on by default: paragraphs as they are written, Show work on the last', async () => {
    const out = await runOne({})
    expect(out.posts).toEqual([
      'status:working… searching the web · 1 step · 0:00',
      'reply:checking…',
      `send:${A}`,
      `send:${B}`,
    ])
    expect(out.deleted).toBe(1) // the status message made way for the first paragraph
    expect(out.lastHasButton).toBe(true)
    expect(out.posts.join('\n')).not.toContain('private reasoning')
  })

  test('stream_replies = false: one reply once the run ends', async () => {
    const out = await runOne({ streamReplies: false })
    expect(out.posts).toEqual([
      'status:working… searching the web · 1 step · 0:00',
      `reply:${REPLY}`,
    ])
    expect(out.deleted).toBe(1)
    expect(out.lastHasButton).toBe(true)
  })
})
