/**
 * Taking work to a thread on Discord, through DiscordChannel's message handler with fake
 * discord.js messages: the `thread` tool is offered on guild text channels only, the reply after
 * the call lands in the thread (before it, in the channel), follow-ups in her thread continue the
 * parent channel's session under its engagement rules, a gated ask raised meanwhile is asked and
 * answered in the thread, and a thread that cannot be started leaves the reply in the channel.
 */
import { describe, expect, test } from 'bun:test'
import type { AgentEventHandler } from '../../src/agent/events'
import type { AgentLoopOptions } from '../../src/agent/types'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import { THREAD_NAME_MAX, threadName } from '../../src/channels/discord-threads'
import { PIN_TOOL_NAME } from '../../src/channels/pin-reply'
import { REACT_TOOL_NAME } from '../../src/channels/react-reply'
import { THREAD_TOOL_NAME } from '../../src/channels/thread-reply'
import type { Operator } from '../../src/operator/types'
import { channelApprover } from '../../src/permissions/channel-approver'
import type { PermissionRequest } from '../../src/permissions/supervisor'
import { ReplyBroker } from '../../src/report/broker'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const BOT = 'bot'
const A = 'The first paragraph is long enough to go out on its own as a message.'
const B = 'The second paragraph is also long enough to stand by itself in the chat.'

interface Out {
  /** Everything posted, in order: "<where>:<text>", where is reply, home or the thread id. */
  posts: string[]
  offered: string[][]
  toolOutputs: string[]
  sessions: string[]
  prompts: string[]
}

const textOf = (payload: unknown): string =>
  typeof payload === 'string' ? payload : String((payload as { content?: string }).content ?? '')

interface FakeChannel {
  id: string
  type: number
  name: string
  parentId?: string
  ownerId?: string
  send(payload: unknown): Promise<{ edit: () => Promise<void>; delete: () => Promise<void> }>
  sendTyping(): Promise<void>
  isTextBased(): boolean
}

function fakeChannel(out: Out, id: string, extra: Partial<FakeChannel> = {}): FakeChannel {
  return {
    id,
    type: 0,
    name: id,
    send: async (payload) => {
      const text = textOf(payload)
      // Status lines are cosmetic and timing-dependent; leave them out of the record.
      if (!text.startsWith('working…')) out.posts.push(`${id}:${text}`)
      return { edit: async () => {}, delete: async () => {} }
    },
    sendTyping: async () => {},
    isTextBased: () => true,
    ...extra,
  }
}

interface MessageOpts {
  channel: FakeChannel
  content: string
  guild?: boolean
  mentioned?: boolean
  /** startThread: a thread channel, or an error to reject with; absent = no startThread. */
  startThread?: FakeChannel | Error
  /** A thread already started off this message. */
  thread?: FakeChannel
}

function fakeMessage(out: Out, opts: MessageOpts): unknown {
  const message: Record<string, unknown> = {
    author: { id: 'u1', bot: false, tag: 'u1', username: 'u1', displayName: 'Nick' },
    channel: opts.channel,
    guild: opts.guild === false ? null : {},
    content: opts.content,
    createdAt: new Date(),
    mentions: { has: () => opts.mentioned ?? false },
    reactions: { cache: new Map() },
    react: async () => {},
    reply: async (payload: unknown) => void out.posts.push(`reply:${textOf(payload)}`),
    thread: opts.thread ?? null,
  }
  const start = opts.startThread
  if (start) {
    message.startThread = async (o: { name: string }) => {
      if (start instanceof Error) throw start
      start.name = o.name
      return start
    }
  }
  return message
}

type Script = (options: AgentLoopOptions, out: Out) => Promise<string>

function fakeAgent(out: Out, script: Script): Operator {
  return {
    async run(message: string, options: AgentLoopOptions = {}) {
      out.prompts.push(message)
      out.offered.push([...(options.extraTools?.keys() ?? [])])
      return { content: await script(options, out), provider: 'local' }
    },
    inject: () => false,
    isRunning: () => false,
    interrupt: () => false,
  } as unknown as Operator
}

/** Writes `before`, calls the thread tool, then writes `after`, streaming tokens as it goes. */
function movingScript(before: string, after: string): Script {
  return async (options, out) => {
    const events: AgentEventHandler = options.events ?? {}
    const emit = (text: string) => {
      for (let i = 0; i < text.length; i += 7) events.onToken?.(text.slice(i, i + 7))
    }
    emit(before)
    const tool = options.extraTools?.get(THREAD_TOOL_NAME)
    if (tool) {
      events.onToolCallStart?.([{ id: '1', name: THREAD_TOOL_NAME, arguments: { name: 'x' } }])
      const result = await tool.execute({ name: 'flaky test hunt' }, '/tmp')
      out.toolOutputs.push(result.output)
    }
    emit(after)
    return after
  }
}

interface Harness {
  out: Out
  channel: DiscordChannel
  handle(message: unknown): Promise<void>
}

function harness(
  config: Partial<DiscordConfig>,
  script: Script,
  opts: {
    broker?: ReplyBroker
    channels?: Record<string, FakeChannel>
    /** Set discord.js's ChannelType, as start() does, so thread session keys resolve. */
    channelTypes?: boolean
  } = {},
): Harness {
  const out: Out = { posts: [], offered: [], toolOutputs: [], sessions: [], prompts: [] }
  const channel = new DiscordChannel(
    (sessionKey) => {
      out.sessions.push(sessionKey)
      return fakeAgent(out, script)
    },
    {
      token: 't',
      allowedChannels: ['dm', 'work'],
      allowedUsers: ['u1'],
      ownerUsers: [],
      passiveChannels: ['home'],
      requireWake: false,
      batchWindowMs: 5,
      ...config,
    },
    undefined,
    opts.broker,
  )
  const inner = channel as unknown as {
    client: unknown
    discord: unknown
    ready: boolean
    handleMessage(m: unknown): Promise<void>
  }
  if (opts.channelTypes) {
    inner.discord = {
      ChannelType: { DM: 1, AnnouncementThread: 10, PublicThread: 11, PrivateThread: 12 },
    }
  }
  inner.client = {
    user: { id: BOT },
    channels: { fetch: async (id: string) => opts.channels?.[id] },
  }
  inner.ready = true
  return {
    out,
    channel,
    handle: async (message) => {
      await inner.handleMessage(message)
      await wait(60)
    },
  }
}

describe('the thread tool on Discord', () => {
  test('offered on a guild text channel; the reply after the call lands in the thread', async () => {
    const h = harness({}, movingScript(`${A}\n\n`, B))
    const thread = fakeChannel(h.out, 't1', { type: 11 })
    const home = fakeChannel(h.out, 'home')
    await h.handle(fakeMessage(h.out, { channel: home, content: 'go', startThread: thread }))
    expect(h.out.offered).toEqual([[REACT_TOOL_NAME, PIN_TOOL_NAME, THREAD_TOOL_NAME]])
    // Streamed before the call: the channel, as a reply. After it: the thread.
    expect(h.out.posts).toEqual([`reply:${A}`, `t1:${B}`])
    expect(thread.name).toBe('flaky test hunt')
    expect(h.out.toolOutputs[0]).toContain('Started the thread "flaky test hunt"')
  })

  test('pin("reply") after the move pins her reply in the thread', async () => {
    const moving = movingScript(`${A}\n\n`, B)
    const h = harness({}, async (options, out) => {
      const reply = await moving(options, out)
      await options.extraTools?.get(PIN_TOOL_NAME)?.execute({ target: 'reply' }, '/tmp')
      return reply
    })
    const pinned: string[] = []
    const thread = fakeChannel(h.out, 't1', {
      type: 11,
      send: async (payload) => {
        h.out.posts.push(`t1:${textOf(payload)}`)
        return {
          edit: async () => {},
          delete: async () => {},
          pin: async () => void pinned.push(`t1:${textOf(payload)}`),
        }
      },
    })
    const home = fakeChannel(h.out, 'home')
    await h.handle(fakeMessage(h.out, { channel: home, content: 'go', startThread: thread }))
    expect(h.out.posts).toEqual([`reply:${A}`, `t1:${B}`])
    expect(pinned).toEqual([`t1:${B}`])
  })

  test('without streaming, the whole reply goes to the thread', async () => {
    const h = harness({ streamReplies: false }, movingScript(`${A}\n\n`, B))
    const thread = fakeChannel(h.out, 't1', { type: 11 })
    const home = fakeChannel(h.out, 'home')
    await h.handle(fakeMessage(h.out, { channel: home, content: 'go', startThread: thread }))
    expect(h.out.posts).toEqual([`t1:${B}`])
  })

  test('a turn that never calls it replies in the channel as before', async () => {
    const h = harness({}, async () => A)
    const home = fakeChannel(h.out, 'home')
    const thread = fakeChannel(h.out, 't1', { type: 11 })
    await h.handle(fakeMessage(h.out, { channel: home, content: 'go', startThread: thread }))
    expect(h.out.posts).toEqual([`reply:${A}`])
  })

  test('a thread that cannot be started leaves the reply in the channel', async () => {
    const denied = Object.assign(new Error('Missing Permissions'), { code: 50013 })
    const h = harness({}, movingScript('', B))
    const home = fakeChannel(h.out, 'home')
    await h.handle(fakeMessage(h.out, { channel: home, content: 'go', startThread: denied }))
    expect(h.out.posts).toEqual([`reply:${B}`])
    expect(h.out.toolOutputs[0]).toContain('50013 Missing Permissions')
    expect(h.out.toolOutputs[0]).toContain('Create Public Threads')
    expect(h.out.toolOutputs[0]).toContain('stays in the channel')
  })

  test('no access (50001) is reported as Missing Access, not a missing permission', async () => {
    const hidden = Object.assign(new Error('Missing Access'), { code: 50001 })
    const h = harness({}, movingScript('', B))
    const home = fakeChannel(h.out, 'home')
    await h.handle(fakeMessage(h.out, { channel: home, content: 'go', startThread: hidden }))
    expect(h.out.posts).toEqual([`reply:${B}`])
    expect(h.out.toolOutputs[0]).toContain('no access to this channel or message')
    expect(h.out.toolOutputs[0]).toContain('50001 Missing Access')
    expect(h.out.toolOutputs[0]).not.toContain('Create Public Threads')
  })

  test('refused when the message already has a thread someone else started', async () => {
    const h = harness({}, movingScript('', B))
    const home = fakeChannel(h.out, 'home')
    const theirs = fakeChannel(h.out, 't7', { type: 11, parentId: 'home', ownerId: 'u1' })
    const fresh = fakeChannel(h.out, 't1', { type: 11 })
    await h.handle(
      fakeMessage(h.out, { channel: home, content: 'go', thread: theirs, startThread: fresh }),
    )
    expect(h.out.posts).toEqual([`reply:${B}`])
    expect(h.out.toolOutputs[0]).toContain('No thread: this message already has a thread')
    expect(h.out.toolOutputs[0]).toContain('would not continue this conversation')
  })

  test('reuses a thread she already started off the message', async () => {
    const h = harness({}, movingScript('', B))
    const home = fakeChannel(h.out, 'home')
    const hers = fakeChannel(h.out, 't7', { type: 11, parentId: 'home', ownerId: BOT })
    const fresh = fakeChannel(h.out, 't1', { type: 11 })
    await h.handle(
      fakeMessage(h.out, { channel: home, content: 'go', thread: hers, startThread: fresh }),
    )
    expect(h.out.posts).toEqual([`t7:${B}`])
  })

  test('a moved turn that only reacted leaves a note, not an empty thread', async () => {
    const script: Script = async (options, out) => {
      await movingScript('', '')(options, out)
      await options.extraTools?.get(REACT_TOOL_NAME)?.execute({ emoji: '👍' }, '/tmp')
      return ''
    }
    const h = harness({}, script)
    const home = fakeChannel(h.out, 'home')
    const thread = fakeChannel(h.out, 't1', { type: 11 })
    await h.handle(fakeMessage(h.out, { channel: home, content: 'thanks', startThread: thread }))
    expect(h.out.posts).toEqual([
      't1:-# Nothing more here: I answered with a reaction on the message.',
    ])
  })

  test('not offered in a DM, inside a thread, or with threads = false', async () => {
    const dm = harness({}, async () => 'hi')
    await dm.handle(
      fakeMessage(dm.out, {
        channel: fakeChannel(dm.out, 'dm-chan', { type: 1 }),
        content: 'go',
        guild: false,
        startThread: fakeChannel(dm.out, 't1'),
      }),
    )
    expect(dm.out.offered).toEqual([[REACT_TOOL_NAME, PIN_TOOL_NAME]])

    const inThread = harness({}, async () => 'hi')
    await inThread.handle(
      fakeMessage(inThread.out, {
        channel: fakeChannel(inThread.out, 't9', { type: 11, parentId: 'home', ownerId: 'u1' }),
        content: 'go',
        startThread: fakeChannel(inThread.out, 't1'),
      }),
    )
    expect(inThread.out.offered).toEqual([[REACT_TOOL_NAME, PIN_TOOL_NAME]])

    const off = harness({ threads: false }, async () => 'hi')
    await off.handle(
      fakeMessage(off.out, {
        channel: fakeChannel(off.out, 'home'),
        content: 'go',
        startThread: fakeChannel(off.out, 't1'),
      }),
    )
    expect(off.out.offered).toEqual([[REACT_TOOL_NAME, PIN_TOOL_NAME]])
  })

  test('a long name is clipped to the Discord limit', () => {
    const name = threadName(`  ${'word '.repeat(40)}\n`)
    expect(name.length).toBe(THREAD_NAME_MAX)
    expect(name.endsWith('…')).toBe(true)
    expect(threadName(' fix\n the  test ')).toBe('fix the test')
  })
})

describe('follow-ups in her thread', () => {
  test('continue the parent channel session, passive like the parent', async () => {
    const h = harness({}, async () => 'ok')
    const home = fakeChannel(h.out, 'home')
    const thread = fakeChannel(h.out, 't1', { type: 11, parentId: 'home', ownerId: BOT })
    await h.handle(fakeMessage(h.out, { channel: home, content: 'first' }))
    // No mention: the parent is her passive home channel, so the thread is too.
    await h.handle(fakeMessage(h.out, { channel: thread, content: 'and then?' }))
    expect(h.out.prompts).toEqual(['first', 'and then?'])
    expect(h.out.sessions).toEqual(['discord:channel:home'])
    expect(h.out.posts).toEqual(['reply:ok', 'reply:ok'])
  })

  test('under an allowed (not passive) parent, a mention is needed as in the parent', async () => {
    const h = harness({}, async () => 'ok')
    const thread = fakeChannel(h.out, 't1', { type: 11, parentId: 'work', ownerId: BOT })
    await h.handle(fakeMessage(h.out, { channel: thread, content: 'unaddressed' }))
    expect(h.out.prompts).toEqual([])
    await h.handle(fakeMessage(h.out, { channel: thread, content: 'hey', mentioned: true }))
    expect(h.out.prompts).toEqual(['hey'])
    expect(h.out.sessions).toEqual(['discord:channel:work'])
  })

  test('a thread someone else started keeps a session of its own', async () => {
    const h = harness({}, async () => 'ok', { channelTypes: true })
    const thread = fakeChannel(h.out, 't1', { type: 11, parentId: 'home', ownerId: 'u1' })
    await h.handle(fakeMessage(h.out, { channel: thread, content: 'hi' }))
    expect(h.out.prompts).toEqual(['hi'])
    expect(h.out.sessions).toEqual(['discord:thread:t1'])
  })
})

describe('gated asks during a moved turn', () => {
  const request: PermissionRequest = {
    backend: 'claude',
    kind: 'permission',
    originalTask: 'ship it',
    workingDir: '/repo',
    promptText: 'Bash',
    toolName: 'Bash',
    toolInput: { command: 'git push --force' },
    sessionId: 'discord:channel:home',
  }

  test('are asked in the thread and answered there', async () => {
    const broker = new ReplyBroker()
    const out: Out = { posts: [], offered: [], toolOutputs: [], sessions: [], prompts: [] }
    const home = fakeChannel(out, 'home')
    const thread = fakeChannel(out, 't1', { type: 11, parentId: 'home', ownerId: BOT })
    const channels = { home, t1: thread }
    let decision: string | undefined
    let h: Harness | undefined
    const script: Script = async (options, o) => {
      await movingScript('', '')(options, o)
      // The escalation target is the parent channel; the work is in the thread now.
      const approver = channelApprover({
        selfName: 'kira',
        channelName: 'discord',
        target: 'home',
        channel: h?.channel as DiscordChannel,
        broker,
        timeoutMs: 5000,
      })
      const pending = approver(request, 'force push')
      await wait(10)
      // Nick types his answer in the thread; it is not a new turn.
      await h?.handle(fakeMessage(o, { channel: thread, content: 'yes' }))
      decision = await pending
      return 'pushed'
    }
    h = harness({}, script, { broker, channels })
    h.out.posts = out.posts
    await h.handle(fakeMessage(out, { channel: home, content: 'push it', startThread: thread }))
    await wait(100) // the answer's own handling ran inside the turn
    expect(decision).toBe('allow')
    expect(out.posts[0]).toStartWith('t1:Can I run `git push --force`')
    expect(out.posts).toContain('t1:pushed')
    expect(h.out.prompts).toEqual(['push it'])
  })

  test('raised by another session while a turn works in a thread stay on the channel', async () => {
    const out: Out = { posts: [], offered: [], toolOutputs: [], sessions: [], prompts: [] }
    const home = fakeChannel(out, 'home')
    const thread = fakeChannel(out, 't1', { type: 11, parentId: 'home', ownerId: BOT })
    let h: Harness | undefined
    const script: Script = async (options, o) => {
      await movingScript('', '')(options, o)
      // A cron task's ask aimed at the same channel, raised while this turn is in the thread.
      await h?.channel.askChoice('home', {
        askId: 'cron',
        text: 'Task asks',
        choices: [],
        sessionId: 'task:nightly',
      })
      // And one with no session at all.
      await h?.channel.askChoice('home', { askId: 'anon', text: 'Someone asks', choices: [] })
      // Only this turn's own ask follows it into the thread.
      await h?.channel.askChoice('home', {
        askId: 'mine',
        text: 'Turn asks',
        choices: [],
        sessionId: 'discord:channel:home',
      })
      return 'done'
    }
    h = harness({}, script, { channels: { home, t1: thread } })
    h.out.posts = out.posts
    await h.handle(fakeMessage(out, { channel: home, content: 'go', startThread: thread }))
    expect(out.posts).toEqual(['home:Task asks', 'home:Someone asks', 't1:Turn asks', 't1:done'])
  })

  test('raised outside a moved turn stay on the configured channel', async () => {
    const out: Out = { posts: [], offered: [], toolOutputs: [], sessions: [], prompts: [] }
    const home = fakeChannel(out, 'home')
    const h = harness({}, async () => 'ok', { channels: { home } })
    await h.channel.askChoice('home', { askId: 'a1', text: 'May I?', choices: [] })
    expect(out.posts).toEqual(['home:May I?'])
  })
})
