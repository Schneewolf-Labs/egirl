/**
 * Team rooms on Discord (src/channels/discord-team.ts): several egirl bots in one channel, the
 * human watching. Driven through DiscordChannel's message handler with fake discord.js messages
 * and a fake channel history, plus the pure pieces (hop count, turn input) on their own.
 */
import { describe, expect, test } from 'bun:test'
import { DiscordChannel, type DiscordConfig } from '../../src/channels/discord'
import {
  countBotHops,
  HOP_NOTE_PREFIX,
  mentionsUser,
  type RoomMessage,
  teamTurnInput,
} from '../../src/channels/discord-team'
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
}

interface Room {
  /** The room's messages, oldest first, as the history fetch sees them. */
  log: Array<{ authorId: string; content: string }>
  posted: Posted
}

function newRoom(): Room {
  return { log: [], posted: { replies: [], sent: [] } }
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

function historyMessage(authorId: string, content: string, i: number): unknown {
  return {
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
  const before = [...room.log]
  room.log.push({ authorId, content })
  const channel = {
    id: where.channelId ?? 'room',
    type: where.parentId ? 11 : 0,
    parentId: where.parentId ?? null,
    name: 'swarm-room',
    send: async (payload: unknown) => {
      room.posted.sent.push(String(typeof payload === 'string' ? payload : ''))
      return { edit: async () => {}, delete: async () => {} }
    },
    sendTyping: async () => {},
    messages: {
      fetch: async () =>
        new Map(before.map((m, i) => [String(i), historyMessage(m.authorId, m.content, i)])),
    },
  }
  return {
    id: `m${room.log.length}`,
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
    react: async () => {},
    reply: async (payload: unknown) => {
      room.posted.replies.push(
        typeof payload === 'string' ? payload : String((payload as { content?: string }).content),
      )
    },
  }
}

function makeVera(config: Partial<DiscordConfig> = {}): {
  handle: (m: unknown) => Promise<void>
  prompts: string[]
} {
  const prompts: string[] = []
  const agent = {
    run(message: string) {
      prompts.push(message)
      return Promise.resolve({ content: 'ok', provider: 'local' })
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
    threads: false,
    ...config,
  })
  // Logged in as Vera, without a gateway.
  ;(channel as unknown as { client: unknown }).client = { user: SELF }
  const handler = channel as unknown as { handleMessage(m: unknown): Promise<void> }
  return { handle: (m) => handler.handleMessage(m), prompts }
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
})
