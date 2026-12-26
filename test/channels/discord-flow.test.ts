/**
 * Conversation flow on Discord, driven through DiscordChannel's message handler with fake
 * discord.js messages: a home channel that needs no mention, messages sent mid-turn handed to
 * the running turn, the reply without a tool dump, and the surface note the session is built with.
 */
import { describe, expect, test } from 'bun:test'
import type { AgentEventHandler } from '../../src/agent/events'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import type { Operator, SessionOptions } from '../../src/operator/types'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface FakeAgent {
  agent: Operator
  prompts: string[]
  injected: string[]
  events: () => AgentEventHandler | undefined
  finish: () => void
}

/** Each run waits for finish(); when `instant`, it finishes on its own after one tool call. */
function fakeAgent(instant: boolean, opts?: { injectable?: boolean }): FakeAgent {
  const injectable = opts?.injectable ?? true
  const prompts: string[] = []
  const injected: string[] = []
  let running = false
  let events: AgentEventHandler | undefined
  let resolve: () => void = () => {}
  const agent = {
    run(message: string, options?: { events?: AgentEventHandler }) {
      prompts.push(message)
      running = true
      events = options?.events
      events?.onToolCallStart?.([{ id: '1', name: 'web_search', arguments: { query: 'x' } }])
      return new Promise((r) => {
        resolve = () => {
          running = false
          r({ content: `reply to ${message}`, provider: 'local' })
        }
        if (instant) resolve()
      })
    },
    inject(message: string) {
      if (!injectable || !running) return false
      injected.push(message)
      return true
    },
    isRunning: () => running,
  } as unknown as Operator
  return { agent, prompts, injected, events: () => events, finish: () => resolve() }
}

interface Sent {
  replies: string[]
  reactions: string[]
  repliedTo?: string[]
}

function fakeMessage(
  sent: Sent,
  opts: {
    authorId: string
    content: string
    bot?: boolean
    dm?: boolean
    channelId?: string
    id?: string
  },
): unknown {
  const channel = {
    id: opts.channelId ?? (opts.dm ? 'dm-chan' : 'home'),
    type: opts.dm ? 1 : 0,
    name: 'home',
    send: async () => ({ edit: async () => {}, delete: async () => {} }),
    sendTyping: async () => {},
  }
  return {
    id: opts.id ?? opts.content,
    author: {
      id: opts.authorId,
      bot: opts.bot ?? false,
      tag: opts.authorId,
      username: opts.authorId,
      displayName: opts.authorId === 'u1' ? 'Nick' : opts.authorId,
    },
    channel,
    guild: opts.dm ? null : {},
    content: opts.content,
    createdAt: new Date(),
    mentions: { has: () => false },
    reactions: { cache: new Map() },
    react: async (emoji: string) => {
      sent.reactions.push(emoji)
    },
    reply: async (payload: unknown) => {
      // A reply after a tool-using turn is a payload carrying the Show work button.
      sent.replies.push(
        typeof payload === 'string' ? payload : String((payload as { content?: string }).content),
      )
      sent.repliedTo?.push(opts.id ?? opts.content)
    },
  }
}

function makeChannel(
  config: Partial<DiscordConfig>,
  instant: boolean,
  opts?: { injectable?: boolean },
): {
  channel: { handleMessage(m: unknown): Promise<void> }
  fake: FakeAgent
  created: Array<{ sessionId: string; opts?: SessionOptions }>
} {
  const fake = fakeAgent(instant, opts)
  const created: Array<{ sessionId: string; opts?: SessionOptions }> = []
  const channel = new DiscordChannel(
    (sessionId, sessionOpts) => {
      created.push({ sessionId, opts: sessionOpts })
      return fake.agent
    },
    {
      token: 't',
      allowedChannels: ['dm'],
      allowedUsers: ['u1'],
      ownerUsers: [],
      passiveChannels: [],
      batchWindowMs: 10,
      ...config,
    },
  )
  return {
    channel: channel as unknown as { handleMessage(m: unknown): Promise<void> },
    fake,
    created,
  }
}

const HOME: Partial<DiscordConfig> = { passiveChannels: ['home'], requireWake: false }

describe('home channel (passive + require_wake = false)', () => {
  test('an allowed user is answered without a mention, a burst as one turn', async () => {
    const { channel, fake } = makeChannel(HOME, true)
    const sent: Sent = { replies: [], reactions: [] }
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'hey' }))
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'you there?' }))
    await wait(60)
    expect(fake.prompts).toEqual(['Nick: hey\nNick: you there?'])
    expect(sent.replies).toEqual(['reply to Nick: hey\nNick: you there?'])
  })

  test('still ignores users off the allow-list and bots', async () => {
    const { channel, fake } = makeChannel(HOME, true)
    const sent: Sent = { replies: [], reactions: [] }
    await channel.handleMessage(fakeMessage(sent, { authorId: 'stranger', content: 'hi' }))
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'hi', bot: true }))
    await wait(40)
    expect(fake.prompts).toEqual([])
  })

  test('a guild channel that is not hers still needs a mention', async () => {
    const { channel, fake } = makeChannel({ allowedChannels: ['other'] }, true)
    const sent: Sent = { replies: [], reactions: [] }
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'hi', channelId: 'other' }),
    )
    await wait(20)
    expect(fake.prompts).toEqual([])
  })
})

describe('messages sent mid-turn', () => {
  test('are injected into the running turn with 👂, and queued once it is over', async () => {
    const { channel, fake } = makeChannel({}, false)
    const sent: Sent = { replies: [], reactions: [] }
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'start', dm: true }))
    await wait(5)
    expect(fake.prompts).toEqual(['start'])

    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'actually, the other one', dm: true }),
    )
    expect(fake.injected).toEqual(['actually, the other one'])
    expect(sent.reactions).toContain('👂')

    // The reply is written: a message now is a turn of its own.
    fake.events()?.onResponseComplete?.()
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'thanks', dm: true }))
    expect(fake.injected).toEqual(['actually, the other one'])
    fake.finish()
    await wait(5)
    expect(fake.prompts).toEqual(['start', 'thanks'])
    fake.finish()
    await wait(5)
    expect(sent.replies).toEqual(['reply to start', 'reply to thanks'])
  })

  test('in a home channel too, without waiting for the batch window', async () => {
    const { channel, fake } = makeChannel(HOME, false)
    const sent: Sent = { replies: [], reactions: [] }
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'start' }))
    await wait(40)
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'also this' }))
    expect(fake.injected).toEqual(['also this'])
    fake.finish()
    await wait(40)
    expect(fake.prompts).toEqual(['start'])
  })

  test('queued messages on a non-injectable operator coalesce into one turn on drain', async () => {
    const { channel, fake } = makeChannel({}, false, { injectable: false })
    const sent: Sent = { replies: [], reactions: [], repliedTo: [] }
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'start', dm: true, id: 'm0' }),
    )
    await wait(5)
    expect(fake.prompts).toEqual(['start'])

    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'one', dm: true, id: 'm1' }),
    )
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'two', dm: true, id: 'm2' }),
    )
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'three', dm: true, id: 'm3' }),
    )
    expect(fake.injected).toEqual([])

    fake.finish()
    await wait(10)
    expect(fake.prompts).toEqual(['start', 'Nick: one\nNick: two\nNick: three'])

    fake.finish()
    await wait(10)
    expect(sent.replies).toEqual(['reply to start', 'reply to Nick: one\nNick: two\nNick: three'])
    expect(sent.repliedTo).toEqual(['m0', 'm3'])
  })

  test('home channel backlog across batch windows and pending buffer coalesces into one turn', async () => {
    const { channel, fake } = makeChannel({ ...HOME, batchWindowMs: 25 }, false, {
      injectable: false,
    })
    const sent: Sent = { replies: [], reactions: [], repliedTo: [] }
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'start', id: 'm0' }))
    await wait(45)
    expect(fake.prompts).toEqual(['start'])

    // First flushed batch while turn 0 is running.
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'batch1-a', id: 'm1' }),
    )
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'batch1-b', id: 'm2' }),
    )
    await wait(45)

    // Second flushed batch while turn 0 is still running.
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'batch2', id: 'm3' }))
    await wait(45)

    // Still sitting inside the debounce timer when turn 0 finishes.
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'still-buffered', id: 'm4' }),
    )

    fake.finish()
    await wait(10)
    expect(fake.prompts).toEqual([
      'start',
      'Nick: batch1-a\nNick: batch1-b\nNick: batch2\nNick: still-buffered',
    ])

    fake.finish()
    // Waiting past another debounce window must not fire a duplicate turn for m4.
    await wait(50)
    expect(fake.prompts).toHaveLength(2)
    expect(sent.repliedTo).toEqual(['m0', 'm4'])
  })

  test('coalescing stays scoped per channel without mixing conversations', async () => {
    const { channel, fake } = makeChannel({}, false, { injectable: false })
    const sent: Sent = { replies: [], reactions: [], repliedTo: [] }

    // Turn 0 starts in dm-a.
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'a0', dm: true, channelId: 'dm-a', id: 'a0' }),
    )
    await wait(5)

    // Interleaved backlog across dm-a and dm-b while turn 0 is running.
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'a1', dm: true, channelId: 'dm-a', id: 'a1' }),
    )
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'b1', dm: true, channelId: 'dm-b', id: 'b1' }),
    )
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'a2', dm: true, channelId: 'dm-a', id: 'a2' }),
    )
    await channel.handleMessage(
      fakeMessage(sent, { authorId: 'u1', content: 'b2', dm: true, channelId: 'dm-b', id: 'b2' }),
    )

    fake.finish()
    await wait(10)
    expect(fake.prompts).toEqual(['a0', 'Nick: a1\nNick: a2'])

    fake.finish()
    await wait(10)
    expect(fake.prompts).toEqual(['a0', 'Nick: a1\nNick: a2', 'Nick: b1\nNick: b2'])

    fake.finish()
    await wait(10)
    expect(sent.repliedTo).toEqual(['a0', 'a2', 'b2'])
  })
})

describe('the Discord surface', () => {
  test('the reply carries no tool dump by default', async () => {
    const { channel } = makeChannel({}, true)
    const sent: Sent = { replies: [], reactions: [] }
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'search', dm: true }))
    await wait(5)
    expect(sent.replies).toEqual(['reply to search'])
  })

  test('the session is built with a note saying it is a Discord chat', async () => {
    const { channel, created } = makeChannel({}, true)
    const sent: Sent = { replies: [], reactions: [] }
    await channel.handleMessage(fakeMessage(sent, { authorId: 'u1', content: 'hi', dm: true }))
    await wait(5)
    expect(created).toHaveLength(1)
    const note = created[0]?.opts?.surfaceNote ?? ''
    expect(note).toContain("You're chatting with Nick in a Discord DM.")
    expect(note).toContain('short and conversational')
  })
})
