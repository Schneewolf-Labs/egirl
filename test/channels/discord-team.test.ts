/**
 * Team rooms on Discord (src/channels/discord-team.ts): several egirl bots in one channel, the
 * human watching. Driven through DiscordChannel's message handler with fake discord.js messages
 * and a fake channel history, plus the pure pieces (hop count, turn input) on their own.
 */
import { describe, expect, test } from 'bun:test'
import type { AgentLoopOptions } from '../../src/agent/types'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import {
  countBotHops,
  HOP_NOTE_PREFIX,
  hasOtherMentionedAgents,
  mentionsUser,
  partitionRoomTimeline,
  type RoomMessage,
  teamTurnInput,
} from '../../src/channels/discord-team'
import { REACT_TOOL_NAME, UNANSWERED_QUESTION_NOTICE } from '../../src/channels/react-reply'
import type { Operator } from '../../src/operator/types'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

const SELF = { id: 'vera', username: 'Vera', displayName: 'Vera' }
const NINA = 'nina'
const PICO = 'pico'
const NAMES: Record<string, string> = { vera: 'Vera', nina: 'Nina', pico: 'Pico', rex: 'Rex' }
const BOTS = new Set(['vera', 'pico', 'rex'])

interface Posted {
  replies: string[]
  sent: string[]
  reactions: string[]
}

interface Room {
  /** The room's messages, oldest first, as the history fetch sees them. */
  log: Array<{ id?: string; authorId: string; content: string }>
  posted: Posted
}

function newRoom(): Room {
  return { log: [], posted: { replies: [], sent: [], reactions: [] } }
}

/** What discord.js parses out of a message's `<@id>` mentions. */
function mentionsOf(content: string): unknown {
  const ids = [...content.matchAll(/<@!?(\w+)>/g)].map((match) => match[1] ?? '')
  const user = (id: string) => ({ id, bot: BOTS.has(id), username: id.toLowerCase() })
  return {
    has: () => false,
    users: new Map(ids.map((id) => [id, user(id)])),
    members: new Map(ids.map((id) => [id, { displayName: NAMES[id] ?? id }])),
  }
}

function historyMessage(authorId: string, content: string, i: number, id?: string): unknown {
  return {
    id: id ?? `m${i + 1}`,
    author: { id: authorId, bot: BOTS.has(authorId), username: NAMES[authorId] ?? authorId },
    member: { displayName: NAMES[authorId] ?? authorId },
    content,
    mentions: mentionsOf(content),
    system: false,
    createdTimestamp: i,
  }
}

/** A message in the room (or a thread under it); it joins the room's log as it is handled. */
function say(
  room: Room,
  authorId: string,
  content: string,
  where: { channelId?: string; parentId?: string } = {},
): unknown {
  const id = `m${room.log.length + 1}`
  room.log.push({ id, authorId, content })
  const channel = {
    id: where.channelId ?? 'room',
    type: where.parentId ? 11 : 0,
    parentId: where.parentId ?? null,
    name: 'swarm-room',
    send: async (payload: unknown) => {
      room.posted.sent.push(
        typeof payload === 'string'
          ? payload
          : String((payload as { content?: string }).content ?? ''),
      )
      return { edit: async () => {}, delete: async () => {} }
    },
    sendTyping: async () => {},
    messages: {
      // Reads the live channel log at fetch time, matching Discord's latest-tail fetch({ limit }).
      fetch: async () =>
        new Map(
          room.log.map((m, i) => [
            m.id ?? `m${i + 1}`,
            historyMessage(m.authorId, m.content, i, m.id),
          ]),
        ),
    },
  }
  return {
    id,
    author: {
      id: authorId,
      bot: BOTS.has(authorId),
      tag: authorId,
      username: NAMES[authorId] ?? authorId,
      displayName: NAMES[authorId] ?? authorId,
    },
    member: { displayName: NAMES[authorId] ?? authorId },
    channel,
    guild: {},
    content,
    createdAt: new Date(),
    mentions: mentionsOf(content),
    attachments: new Map(),
    reactions: { cache: new Map() },
    react: async (emoji: string) => {
      room.posted.reactions.push(emoji)
    },
    reply: async (payload: unknown) => {
      room.posted.replies.push(
        typeof payload === 'string' ? payload : String((payload as { content?: string }).content),
      )
    },
  }
}

function makeVera(
  config: Partial<DiscordConfig> = {},
  onRun?: (
    message: string,
    options: AgentLoopOptions,
  ) => Promise<{ content: string; provider: 'local' }>,
): {
  handle: (m: unknown) => Promise<void>
  stop: () => Promise<void>
  prompts: string[]
} {
  const prompts: string[] = []
  const agent = {
    run(message: string, options: AgentLoopOptions = {}) {
      prompts.push(message)
      if (onRun) return onRun(message, options)
      return Promise.resolve({ content: 'ok', provider: 'local' as const })
    },
    inject: () => false,
    isRunning: () => false,
  } as unknown as Operator
  const channel = new DiscordChannel(() => agent, {
    token: 't',
    allowedChannels: ['dm'],
    allowedUsers: [NINA],
    ownerUsers: [],
    passiveChannels: [],
    batchWindowMs: 10,
    teamChannels: ['room'],
    maxBotHops: 3,
    teamBurstSettleMs: 0,
    threads: false,
    ...config,
  })
  // Logged in as Vera, without a gateway.
  ;(channel as unknown as { client: unknown }).client = { user: SELF, destroy: () => {} }
  const handler = channel as unknown as { handleMessage(m: unknown): Promise<void> }
  return {
    handle: (m) => handler.handleMessage(m),
    stop: () => channel.stop(),
    prompts,
  }
}

describe('team rooms: who she answers', () => {
  test('a bot message outside a team channel is ignored, even with a mention', async () => {
    const vera = makeVera({ allowedChannels: ['other'] })
    const room = newRoom()
    await vera.handle(say(room, PICO, '<@vera> hi', { channelId: 'other' }))
    await wait(10)
    expect(vera.prompts).toEqual([])
  })

  test('a bot message without a mention is context only: no turn, but read into the next', async () => {
    const vera = makeVera()
    const room = newRoom()
    await vera.handle(say(room, PICO, 'I think the parser is the problem'))
    await wait(10)
    expect(vera.prompts).toEqual([])
    expect(room.posted.replies).toEqual([])

    await vera.handle(say(room, NINA, '<@vera> what do you think?'))
    await wait(10)
    expect(vera.prompts).toHaveLength(1)
    expect(vera.prompts[0]).toContain('[Pico]: I think the parser is the problem')
    expect(vera.prompts[0]).toContain('[Nina]: what do you think?')
  })

  test('a bot that mentions her gets an answer, with the room in the turn', async () => {
    const vera = makeVera()
    const room = newRoom()
    await vera.handle(say(room, NINA, '<@vera> <@pico> figure out X together'))
    await vera.handle(say(room, PICO, '<@vera> can you take the tests?'))
    await wait(10)
    expect(vera.prompts).toHaveLength(2)
    const turn = vera.prompts[1] ?? ''
    expect(turn).toContain('Pico (<@pico>)')
    expect(turn).toContain('Nina (<@nina>)')
    expect(turn).toContain('@mention them')
    expect(turn.endsWith('[Pico]: can you take the tests?')).toBe(true)
    expect(room.posted.replies).toEqual(['ok', 'ok'])
  })

  test('a fresh room: a human names two bots, and each learns how to reach the other', async () => {
    const vera = makeVera()
    const room = newRoom()
    await vera.handle(say(room, NINA, '<@vera> <@pico> figure out X together'))
    await wait(10)
    expect(vera.prompts).toHaveLength(1)
    const turn = vera.prompts[0] ?? ''
    expect(turn).toContain('Agents here: Pico (<@pico>).')
    expect(turn).toContain('Humans here: Nina (<@nina>).')
    expect(turn).not.toContain('No other agents have spoken')
    // The <@id> left in her line is the one the roster names.
    expect(turn.endsWith('[Nina]: <@pico> figure out X together')).toBe(true)
  })

  test('her own messages are ignored, mention or not', async () => {
    const vera = makeVera()
    const room = newRoom()
    await vera.handle(say(room, 'vera', '<@vera> talking to myself'))
    await wait(10)
    expect(vera.prompts).toEqual([])
  })

  test('a human must mention her too; a reply or a line to the room is not enough', async () => {
    const vera = makeVera()
    const room = newRoom()
    await vera.handle(say(room, NINA, 'morning all'))
    await vera.handle(say(room, 'stranger', '<@vera> hi'))
    await wait(10)
    expect(vera.prompts).toEqual([])
  })

  test('a thread under a team channel is a team room too', async () => {
    const vera = makeVera()
    const room = newRoom()
    const inThread = { channelId: 'thread-1', parentId: 'room' }
    await vera.handle(say(room, PICO, 'just thinking', inThread))
    await wait(10)
    expect(vera.prompts).toEqual([])
    await vera.handle(say(room, PICO, '<@vera> over to you', inThread))
    await wait(10)
    expect(vera.prompts).toHaveLength(1)
    expect(vera.prompts[0]).toContain('[Pico]: just thinking')
  })
})

describe('team rooms: the hop limit', () => {
  test('stops answering bots at max_bot_hops, notes it once, and a human resets it', async () => {
    const vera = makeVera({ maxBotHops: 3 })
    const room = newRoom()
    await vera.handle(say(room, NINA, '<@pico> start'))
    room.log.push({ authorId: PICO, content: 'part one' })
    room.log.push({ authorId: PICO, content: 'part two of the same turn' })
    room.log.push({ authorId: 'vera', content: '<@pico> reply' })
    // Pico's third turn since Nina: the limit.
    await vera.handle(say(room, PICO, '<@vera> and again'))
    await wait(10)
    expect(vera.prompts).toEqual([])
    expect(room.posted.sent).toEqual([expect.stringContaining(HOP_NOTE_PREFIX)])

    // The note goes up once, however many more mentions come.
    room.log.push({ authorId: 'vera', content: room.posted.sent[0] ?? '' })
    await vera.handle(say(room, PICO, '<@vera> still there?'))
    await wait(10)
    expect(vera.prompts).toEqual([])
    expect(room.posted.sent).toHaveLength(1)

    // Nina speaks: the count starts over, and Pico is answered again.
    await vera.handle(say(room, NINA, 'keep going'))
    await vera.handle(say(room, PICO, '<@vera> next step?'))
    await wait(10)
    expect(vera.prompts).toHaveLength(1)
  })

  test('a human mention is answered whatever the count', async () => {
    const vera = makeVera({ maxBotHops: 1 })
    const room = newRoom()
    room.log.push({ authorId: PICO, content: 'a' })
    room.log.push({ authorId: 'rex', content: 'b' })
    await vera.handle(say(room, NINA, '<@vera> go'))
    await wait(10)
    expect(vera.prompts).toHaveLength(1)
  })
})

describe('team room pieces', () => {
  const m = (authorId: string, content = 'x'): RoomMessage => ({
    authorId,
    authorName: NAMES[authorId] ?? authorId,
    isBot: BOTS.has(authorId),
    content,
  })
  const isHuman = (id: string) => id === NINA

  test('hops count bot turns, not messages, back to the last allowed human', () => {
    // Newest first.
    expect(countBotHops([m(PICO), m(PICO), m('vera'), m(PICO), m(NINA), m('rex')], isHuman)).toBe(3)
    expect(countBotHops([m(NINA), m(PICO)], isHuman)).toBe(0)
    // A stranger does not reset it.
    expect(countBotHops([m(PICO), m('stranger'), m('vera')], isHuman)).toBe(2)
  })

  test('only an explicit <@id> counts as a mention', () => {
    expect(mentionsUser('hey <@vera>', 'vera')).toBe(true)
    expect(mentionsUser('hey <@!vera>', 'vera')).toBe(true)
    expect(mentionsUser('hey Vera', 'vera')).toBe(false)
    expect(mentionsUser('@everyone', 'vera')).toBe(false)
  })

  test('the transcript stops at her own last message and leaves meta lines out', () => {
    const input = teamTurnInput(
      m(PICO, 'your turn'),
      [m(PICO, '-# hop limit reached'), m(NINA, 'new'), m('vera', 'mine'), m(PICO, 'old')],
      { id: 'vera', name: 'Vera' },
    )
    expect(input).toContain('[Nina]: new')
    expect(input).not.toContain('[Pico]: old')
    expect(input).not.toContain('[Vera]: mine')
    expect(input).not.toContain('hop limit')
    expect(input).toContain('you are Vera (<@vera>)')
  })

  test('the roster takes in users mentioned in the history, bots and humans apart, never her', () => {
    const input = teamTurnInput(
      { ...m(NINA, '<@vera> ask Rex'), mentions: [{ id: 'vera', name: 'Vera', isBot: true }] },
      [
        {
          ...m(PICO, 'cc <@rex> and <@sam>'),
          mentions: [
            { id: 'rex', name: 'Rex', isBot: true },
            { id: 'sam', name: 'Sam', isBot: false },
          ],
        },
      ],
      { id: 'vera', name: 'Vera' },
    )
    expect(input).toContain('Agents here: Pico (<@pico>), Rex (<@rex>).')
    expect(input).toContain('Humans here: Nina (<@nina>), Sam (<@sam>).')
  })

  test('hops skip meta lines so status or hop notes neither add hops nor split a bot run', () => {
    expect(
      countBotHops(
        [
          m(PICO, 'chunk 2'),
          m(PICO, 'working… reading a file · 1 step · 0:04'),
          m(PICO, '-# worked 0:04 · 1 step'),
          m(PICO, 'chunk 1'),
          m('vera', '-# hop limit reached'),
          m('vera', 'reply'),
          m(NINA, 'go'),
        ],
        isHuman,
      ),
    ).toBe(2)
  })

  test('partitionRoomTimeline stitches contiguous chunks, skips meta, and keeps later messages', () => {
    const msg = (
      id: string,
      authorId: string,
      content: string,
      mentions?: RoomMessage['mentions'],
    ): RoomMessage => ({
      id,
      ...m(authorId, content),
      ...(mentions && { mentions }),
    })
    const m1 = msg('m1', NINA, 'start')
    const m2 = msg('m2', PICO, 'intro', [{ id: 'vera', name: 'Vera', isBot: true }])
    const m3 = msg('m3', PICO, '-# working…')
    const m4 = msg('m4', PICO, 'body part 1', [{ id: 'rex', name: 'Rex', isBot: true }])
    const m5 = msg('m5', PICO, 'body part 2')
    const m6 = msg('m6', 'rex', 'already on it')
    // Newest first, like roomHistory.
    const recent = [m6, m5, m4, m3, m2, m1]
    const part = partitionRoomTimeline(m2, recent)

    expect(part.before.map((x) => x.id)).toEqual(['m1'])
    expect(part.trigger.content).toBe('intro\n\nbody part 1\n\nbody part 2')
    expect(part.trigger.mentions?.map((x) => x.id)).toEqual(['vera', 'rex'])
    expect(part.burstIds).toEqual(['m2', 'm4', 'm5'])
    expect(part.after.map((x) => x.id)).toEqual(['m6'])
    expect(part.timeline).toBe(recent)
  })

  test('partitionRoomTimeline falls back cleanly when trigger id is absent from recent', () => {
    const older = { id: 'm1', ...m(NINA, 'earlier') }
    const trigger = { id: 'm99', ...m(PICO, 'hello') }
    const part = partitionRoomTimeline(trigger, [older])
    expect(part.before).toEqual([older])
    expect(part.trigger).toBe(trigger)
    expect(part.burstIds).toEqual(['m99'])
    expect(part.after).toEqual([])
    expect(part.timeline).toEqual([trigger, older])
  })

  test('teamTurnInput includes messages posted after the burst and keeps long bursts intact', () => {
    const longBurst = 'a'.repeat(3_500)
    const input = teamTurnInput(m(PICO, longBurst), [], { id: 'vera', name: 'Vera' }, [
      m('rex', 'I already opened a PR for this'),
    ])
    expect(input).toContain(longBurst)
    expect(input).toContain('Agents here: Rex (<@rex>), Pico (<@pico>).')
    expect(input).toContain('[Said after that before your turn started:]')
    expect(input).toContain('[Rex]: I already opened a PR for this')
    expect(input).toContain('another agent has the floor')
  })

  test('hasOtherMentionedAgents ignores self and humans, catches other bots', () => {
    expect(
      hasOtherMentionedAgents(
        {
          ...m(NINA, '<@vera> check'),
          mentions: [
            { id: 'vera', name: 'Vera', isBot: true },
            { id: 'nina', name: 'Nina', isBot: false },
          ],
        },
        'vera',
      ),
    ).toBe(false)
    expect(
      hasOtherMentionedAgents(
        {
          ...m(NINA, '<@vera> <@pico> check'),
          mentions: [
            { id: 'vera', name: 'Vera', isBot: true },
            { id: 'pico', name: 'Pico', isBot: true },
          ],
        },
        'vera',
      ),
    ).toBe(true)
  })
})

describe('team rooms: bot bursts and streaming', () => {
  test('a multi-chunk bot burst settles into one turn with all chunks stitched', async () => {
    const vera = makeVera({ teamBurstSettleMs: 35, teamBurstMaxWaitMs: 200 })
    const room = newRoom()

    await vera.handle(say(room, PICO, '<@vera> here is where the repo stands.'))
    await wait(15)
    // Still settling: no turn yet.
    expect(vera.prompts).toHaveLength(0)

    await vera.handle(say(room, PICO, '-# working…'))
    await vera.handle(say(room, PICO, 'First: the parser fix landed.'))
    await wait(15)
    expect(vera.prompts).toHaveLength(0)

    await vera.handle(say(room, PICO, 'Second: tests need a rerun.'))
    await wait(60)

    expect(vera.prompts).toHaveLength(1)
    const turn = vera.prompts[0] ?? ''
    expect(turn).toContain('here is where the repo stands.')
    expect(turn).toContain('First: the parser fix landed.')
    expect(turn).toContain('Second: tests need a rerun.')
    expect(turn).not.toContain('working…')
  })

  test('a repeated mention inside a settling bot burst does not start a second turn', async () => {
    const vera = makeVera({ teamBurstSettleMs: 35, teamBurstMaxWaitMs: 200 })
    const room = newRoom()

    await vera.handle(say(room, PICO, '<@vera> part one'))
    await wait(15)
    await vera.handle(say(room, PICO, '<@vera> part two'))
    await wait(60)

    expect(vera.prompts).toHaveLength(1)
    expect(vera.prompts[0]).toContain('part one')
    expect(vera.prompts[0]).toContain('part two')
  })

  test('teamBurstMaxWaitMs caps settling so a steady stream still flushes', async () => {
    const vera = makeVera({ teamBurstSettleMs: 50, teamBurstMaxWaitMs: 80 })
    const room = newRoom()

    await vera.handle(say(room, PICO, '<@vera> chunk 1'))
    await wait(30)
    await vera.handle(say(room, PICO, 'chunk 2'))
    await wait(30)
    await vera.handle(say(room, PICO, 'chunk 3'))
    await wait(45)

    expect(vera.prompts).toHaveLength(1)
    expect(vera.prompts[0]).toContain('chunk 1')
    expect(vera.prompts[0]).toContain('chunk 2')
    expect(vera.prompts[0]).toContain('chunk 3')
  })

  test('a queued duplicate mention already absorbed into an earlier burst is skipped', async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })
    let call = 0
    const vera = makeVera({ teamBurstSettleMs: 0 }, async () => {
      call++
      if (call === 1) await firstGate
      return { content: 'ok', provider: 'local' }
    })
    const room = newRoom()

    // Turn 1 occupies the queue.
    await vera.handle(say(room, NINA, '<@vera> hold on'))
    await wait(5)
    // While Turn 1 is running, Pico posts chunk 1 and chunk 2 (both mentioning Vera), so both enqueue.
    await vera.handle(say(room, PICO, '<@vera> burst part 1'))
    await vera.handle(say(room, PICO, '<@vera> burst part 2'))

    releaseFirst()
    await wait(30)

    // Turn 1 (Nina) + ONE combined turn for Pico's burst (chunk 2 skipped via handledTeamIds).
    expect(vera.prompts).toHaveLength(2)
    expect(vera.prompts[1]).toContain('burst part 1')
    expect(vera.prompts[1]).toContain('burst part 2')
  })

  test('another bot replying during settle appears under "Said after that"', async () => {
    const vera = makeVera({ teamBurstSettleMs: 35, teamBurstMaxWaitMs: 200 })
    const room = newRoom()

    await vera.handle(say(room, PICO, '<@vera> <@rex> who wants this?'))
    await wait(10)
    await vera.handle(say(room, 'rex', 'I got it!'))
    await wait(50)

    expect(vera.prompts).toHaveLength(1)
    expect(vera.prompts[0]).toContain('[Said after that before your turn started:]')
    expect(vera.prompts[0]).toContain('[Rex]: I got it!')
  })

  test('team rooms do not stream paragraphs mid-turn; the finished reply goes out once', async () => {
    let repliesDuringRun = -1
    let sentDuringRun: string[] = []
    const room = newRoom()
    const vera = makeVera({ streamReplies: true }, async (_msg, options) => {
      // Simulate two paragraphs followed by a tool call, which would flush paragraph 1 if streaming.
      options.events?.onToken?.(
        'First paragraph with enough characters to clear the short-paragraph streaming threshold.\n\nSecond paragraph.',
      )
      options.events?.onToolCallStart?.([{ id: '1', name: 'read_file', arguments: {} }])
      await wait(10)
      repliesDuringRun = room.posted.replies.length
      sentDuringRun = [...room.posted.sent]
      return {
        content:
          'First paragraph with enough characters to clear the short-paragraph streaming threshold.\n\nSecond paragraph.',
        provider: 'local',
      }
    })

    await vera.handle(say(room, NINA, '<@vera> status?'))
    await wait(30)

    expect(repliesDuringRun).toBe(0)
    expect(sentDuringRun.some((s) => s.includes('First paragraph'))).toBe(false)
    expect(room.posted.replies).toHaveLength(1)
    expect(room.posted.replies[0]).toContain('First paragraph')
    expect(room.posted.replies[0]).toContain('Second paragraph.')
  })

  test('stop() clears pending burst timers so no turn fires afterwards', async () => {
    const vera = makeVera({ teamBurstSettleMs: 40, teamBurstMaxWaitMs: 200 })
    const room = newRoom()

    await vera.handle(say(room, PICO, '<@vera> hello'))
    await vera.stop()
    await wait(60)

    expect(vera.prompts).toEqual([])
  })
})

describe('team rooms: reaction-only answers', () => {
  const reactOnly = (emoji: string) => async (_msg: string, options: AgentLoopOptions) => {
    await options.extraTools?.get(REACT_TOOL_NAME)?.execute({ emoji }, '/tmp')
    return { content: '', provider: 'local' as const }
  }

  test('an older question in room history does not block a react-only answer to a statement', async () => {
    const vera = makeVera({}, reactOnly('👀'))
    const room = newRoom()
    room.log.push({ id: 'm1', authorId: PICO, content: 'did anyone see the build error?' })

    await vera.handle(say(room, NINA, '<@vera> fyi the build is green now'))
    await wait(20)

    expect(room.posted.reactions).toContain('👀')
    expect(room.posted.replies).toEqual([])
  })

  test('a multi-agent mention with a question allows a silent reaction instead of piling on', async () => {
    const vera = makeVera({}, reactOnly('👀'))
    const room = newRoom()

    await vera.handle(say(room, NINA, '<@pico> can you catch <@vera> up on the repo?'))
    await wait(20)

    expect(room.posted.reactions).toContain('👀')
    expect(room.posted.replies).toEqual([])
  })

  test('a question already answered by another agent before her turn allows a silent reaction', async () => {
    const vera = makeVera({ teamBurstSettleMs: 30 }, reactOnly('👀'))
    const room = newRoom()

    await vera.handle(say(room, PICO, '<@vera> did anyone check the logs?'))
    await wait(10)
    await vera.handle(say(room, 'rex', 'Yep, logs are clean.'))
    await wait(50)

    expect(room.posted.reactions).toContain('👀')
    expect(room.posted.replies).toEqual([])
  })

  test('a direct single-agent question still refuses a reaction-only answer', async () => {
    const vera = makeVera({}, reactOnly('👀'))
    const room = newRoom()

    await vera.handle(say(room, NINA, '<@vera> did you check the logs?'))
    await wait(20)

    expect(room.posted.reactions).toContain('👀')
    expect(room.posted.replies).toEqual([UNANSWERED_QUESTION_NOTICE])
  })
})
