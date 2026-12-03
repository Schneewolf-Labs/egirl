/**
 * The `pin` tool on Discord, through DiscordChannel's message handler with fake discord.js
 * messages: "message" pins the trigger at once, "reply" pins the first message of her reply once
 * it is delivered (chunked or streamed), a reaction-only turn pins nothing, a refused pin never
 * fails the turn, and `pins = false` takes the tool away.
 */
import { describe, expect, test } from 'bun:test'
import type { AgentLoopOptions } from '../../src/agent/types'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import { PIN_TOOL_NAME } from '../../src/channels/pin-reply'
import { REACT_TOOL_NAME } from '../../src/channels/react-reply'
import type { Operator } from '../../src/operator/types'
import type { ToolResult } from '../../src/tools/types'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const A = 'The first paragraph is long enough to go out on its own as a message.'
const B = 'The second paragraph is also long enough to stand by itself in the chat.'
const REPLY = `${A}\n\n${B}`

interface Out {
  /** Everything posted, in order: "reply:" or "send:" plus the text (status lines left out). */
  posts: string[]
  /** What was pinned: "trigger" or the posted text. */
  pinned: string[]
  /** Every pin Discord was asked for, refused or not: "trigger" or the posted text. */
  attempted: string[]
  /** Emoji put on the triggering message (acknowledgements and the react tool). */
  reacted: string[]
  offered: string[][]
  results: ToolResult[]
}

interface Script {
  /** pin() arguments, in order; undefined skips the tool. */
  pins?: Array<Record<string, unknown>>
  /** React 😂 before writing. */
  react?: boolean
  /** Written before the tool calls, as a streamed step ("checking…"). */
  before?: string
  reply: string
}

/** Optionally writes `before`, calls react/pin as tools, then writes `reply`, streamed as tokens. */
function fakeAgent(out: Out, script: Script): Operator {
  return {
    async run(_message: string, options: AgentLoopOptions = {}) {
      const events = options.events ?? {}
      const emit = (text: string) => {
        for (let i = 0; i < text.length; i += 7) events.onToken?.(text.slice(i, i + 7))
      }
      out.offered.push([...(options.extraTools?.keys() ?? [])].sort())
      if (script.before) emit(script.before)
      events.onToolCallStart?.([{ id: '1', name: PIN_TOOL_NAME, arguments: {} }])
      if (script.react)
        await options.extraTools?.get(REACT_TOOL_NAME)?.execute({ emoji: '😂' }, '/')
      for (const args of script.pins ?? []) {
        const result = await options.extraTools?.get(PIN_TOOL_NAME)?.execute(args, '/')
        if (result) out.results.push(result)
      }
      await wait(5)
      emit(script.reply)
      return { content: script.reply, provider: 'local' }
    },
    inject: () => false,
    isRunning: () => false,
    interrupt: () => false,
  } as unknown as Operator
}

/** A pin that fails with a Discord API error code, as discord.js rejects. */
const refusing = (code: number) => async () => {
  throw Object.assign(new Error('DiscordAPIError'), { code })
}

/** Message#pin: records the attempt, then fails with `code` or records the pin. */
const pinOf = (out: Out, what: string, code: number | undefined) => async () => {
  out.attempted.push(what)
  if (code) await refusing(code)()
  out.pinned.push(what)
}

interface Fails {
  trigger?: number
  posted?: number
}

function fakeMessage(out: Out, said: string, isDM: boolean, fails: Fails): unknown {
  const sent = (kind: string, payload: unknown) => {
    const p = typeof payload === 'string' ? { content: payload } : (payload as { content?: string })
    const content = String(p.content ?? '')
    if (!content.startsWith('working…')) out.posts.push(`${kind}:${content}`)
    return {
      edit: async () => {},
      delete: async () => {},
      pin: pinOf(out, content, fails.posted),
    }
  }
  const channel = {
    id: isDM ? 'dm-chan' : 'home',
    type: isDM ? 1 : 0,
    name: 'home',
    send: async (payload: unknown) => sent('send', payload),
    sendTyping: async () => {},
  }
  return {
    author: { id: 'u1', bot: false, tag: 'u1', username: 'u1', displayName: 'Nina' },
    channel,
    guild: isDM ? null : {},
    content: said,
    createdAt: new Date(),
    mentions: { has: () => false },
    reactions: { cache: new Map() },
    react: async (emoji: string) => void out.reacted.push(emoji),
    pin: pinOf(out, 'trigger', fails.trigger),
    reply: async (payload: unknown) => sent('reply', payload),
  }
}

interface Turn {
  config?: Partial<DiscordConfig>
  said?: string
  isDM?: boolean
  fails?: Fails
  /** Sent first in the same conversation (a command such as "/tools on"); its posts are dropped. */
  setup?: string
}

async function turn(script: Script, opts: Turn = {}): Promise<Out> {
  const out: Out = { posts: [], pinned: [], attempted: [], reacted: [], offered: [], results: [] }
  const channel = new DiscordChannel(() => fakeAgent(out, script), {
    token: 't',
    allowedChannels: ['dm'],
    allowedUsers: ['u1'],
    ownerUsers: [],
    passiveChannels: ['home'],
    requireWake: false,
    batchWindowMs: 5,
    ...opts.config,
  }) as unknown as { handleMessage(m: unknown): Promise<void> }
  if (opts.setup) {
    await channel.handleMessage(fakeMessage(out, opts.setup, opts.isDM ?? false, {}))
    await wait(80)
    out.posts.length = 0
  }
  await channel.handleMessage(
    fakeMessage(out, opts.said ?? 'we go with plan B', opts.isDM ?? false, opts.fails ?? {}),
  )
  await wait(80)
  return out
}

describe('the pin tool on Discord', () => {
  test('offered in a channel and in a DM, beside react', async () => {
    const inChannel = await turn({ reply: 'ok' })
    const inDM = await turn({ reply: 'ok' }, { isDM: true })
    expect(inChannel.offered).toEqual([[PIN_TOOL_NAME, REACT_TOOL_NAME]])
    expect(inDM.offered).toEqual([[PIN_TOOL_NAME, REACT_TOOL_NAME]])
  })

  test('pins = false: no tool', async () => {
    const out = await turn({ reply: 'ok' }, { config: { pins: false } })
    expect(out.offered).toEqual([[REACT_TOOL_NAME]])
    expect(out.pinned).toEqual([])
  })

  test('"message" pins the message being answered at once', async () => {
    const out = await turn(
      { pins: [{ target: 'message' }], reply: 'noted' },
      { config: { ownerUsers: ['u1'] } },
    )
    expect(out.pinned).toEqual(['trigger'])
    expect(out.results[0]?.success).toBe(true)
    expect(out.posts).toEqual(['reply:noted'])
  })

  test('"message" in a server channel from someone not an owner: refused, Discord never asked', async () => {
    const out = await turn({ pins: [{ target: 'message' }], reply: 'noted' })
    expect(out.results[0]?.success).toBe(false)
    expect(out.results[0]?.output).toContain('only my owner')
    expect(out.attempted).toEqual([])
    expect(out.posts).toEqual(['reply:noted'])
  })

  test('"message" in a DM from someone not an owner: pinned as before', async () => {
    const out = await turn({ pins: [{ target: 'message' }], reply: 'noted' }, { isDM: true })
    expect(out.results[0]?.success).toBe(true)
    expect(out.pinned).toEqual(['trigger'])
  })

  test('"reply" with tool lines shown: the reply is pinned, not the tool block ahead of it', async () => {
    const out = await turn(
      { pins: [{}], reply: 'Decision: plan B.' },
      { setup: '/tools on', config: { ownerUsers: ['u1'] } },
    )
    expect(out.posts).toHaveLength(2)
    expect(out.posts[0]).toStartWith('reply:```')
    expect(out.posts[0]).toContain('🛠️ Pin')
    expect(out.posts[1]).toBe('send:Decision: plan B.')
    expect(out.pinned).toEqual(['Decision: plan B.'])
  })

  test('tool lines shown, no pin("reply"): block and reply stay one message', async () => {
    const out = await turn(
      { reply: 'Decision: plan B.' },
      { setup: '/tools on', config: { ownerUsers: ['u1'] } },
    )
    expect(out.posts).toHaveLength(1)
    expect(out.posts[0]).toStartWith('reply:```')
    expect(out.posts[0]).toEndWith('Decision: plan B.')
  })

  test('"reply", not streamed: a chunked reply is pinned by its first message, after delivery', async () => {
    const long = `${'Decision: plan B. '.repeat(150)}\n\n${'Rationale follows. '.repeat(30)}`
    const out = await turn({ pins: [{}], reply: long }, { config: { streamReplies: false } })
    expect(out.results[0]?.output).toContain('once it is sent')
    expect(out.posts.length).toBeGreaterThan(1)
    expect(out.pinned).toEqual([out.posts[0]?.replace(/^reply:/, '') ?? ''])
  })

  test('"reply", streamed: the reply\'s first paragraph is pinned, not the earlier "checking…"', async () => {
    const out = await turn({ before: 'checking…', pins: [{ target: 'reply' }], reply: REPLY })
    expect(out.posts).toEqual(['reply:checking…', `send:${A}`, `send:${B}`])
    expect(out.pinned).toEqual([A])
  })

  test('a reaction-only turn with pin("reply") pins nothing', async () => {
    const out = await turn(
      { before: 'checking…', react: true, pins: [{}], reply: '' },
      { said: 'haha' },
    )
    // The turn ran: both tools were offered and called, the reaction landed, "checking…" streamed.
    expect(out.offered).toEqual([[PIN_TOOL_NAME, REACT_TOOL_NAME]])
    expect(out.results[0]?.output).toContain('once it is sent')
    expect(out.reacted).toContain('😂')
    expect(out.posts).toEqual(['reply:checking…'])
    // ...and no pin was even attempted, the earlier "checking…" included.
    expect(out.attempted).toEqual([])
    expect(out.pinned).toEqual([])
  })

  test('a question answered by a reaction alone: the notice sent in its place is not pinned', async () => {
    const out = await turn({ react: true, pins: [{}], reply: '' }, { said: 'plan B?' })
    expect(out.reacted).toContain('😂')
    expect(out.posts).toHaveLength(1)
    expect(out.attempted).toEqual([])
  })

  test('no permission to pin the message: a clear result, and the turn still replies', async () => {
    const out = await turn(
      { pins: [{ target: 'message' }], reply: 'noted' },
      { fails: { trigger: 50013 }, config: { ownerUsers: ['u1'] } },
    )
    expect(out.results[0]?.success).toBe(false)
    expect(out.results[0]?.output).toContain('Pin Messages permission')
    expect(out.pinned).toEqual([])
    expect(out.posts).toEqual(['reply:noted'])
  })

  test("the channel's pin limit on the reply: the turn ends normally, nothing unpinned", async () => {
    const out = await turn({ pins: [{}], reply: 'noted' }, { fails: { posted: 30003 } })
    expect(out.posts).toEqual(['reply:noted'])
    // The reply's pin was attempted, and refused by Discord.
    expect(out.attempted).toEqual(['noted'])
    expect(out.pinned).toEqual([])
  })
})
