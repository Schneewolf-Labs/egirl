import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiscordRestOutbound, type FetchFn } from '../../src/channels/discord-rest'
import type { RuntimeConfig } from '../../src/config'
import type { Room } from '../../src/config/schema'
import { registerRoomsTool } from '../../src/rooms/register'
import { createRoomsTool } from '../../src/rooms/tool'
import { createToolExecutor } from '../../src/tools/executor'
import { HourlyLimit } from '../../src/util/hourly-limit'

/**
 * post_to_room: a configured room or a thread under it, mentions only of named team members,
 * a per-room limit shared across processes, and nothing at all while halted or draining.
 */

const GUILD = '900000000000000000'
const REVIEWS = '111111111111111111'
const STANDUP = '222222222222222222'
const ELSEWHERE = '333333333333333333'
const THREAD = '444444444444444444'
const STRAY_THREAD = '555555555555555555'
const NEW_THREAD = '666666666666666666'
const EMMA = '700000000000000001'
const NINA = '700000000000000002'

const ROOMS: Room[] = [
  { name: 'reviews', channelId: REVIEWS, maxPerHour: 6 },
  { name: 'standup', channelId: STANDUP, maxPerHour: 6 },
]

let dir: string
// Every SQLite handle a test opens in dir: Windows refuses to delete an open file (EBUSY).
let open: Array<{ close(): void }>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'egirl-rooms-'))
  open = []
})
afterEach(() => {
  for (const handle of open) handle.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function tracked<T extends { close(): void }>(handle: T): T {
  open.push(handle)
  return handle
}

interface Call {
  method: string
  path: string
  body?: Record<string, unknown>
}

/** A Discord that knows a few channels and threads and hands out message ids in order. */
function fakeDiscord() {
  const calls: Call[] = []
  const channels: Record<string, Record<string, unknown>> = {
    [REVIEWS]: { id: REVIEWS, type: 0, guild_id: GUILD },
    [STANDUP]: { id: STANDUP, type: 0, guild_id: GUILD },
    [THREAD]: { id: THREAD, type: 11, parent_id: REVIEWS, guild_id: GUILD },
    [STRAY_THREAD]: { id: STRAY_THREAD, type: 11, parent_id: ELSEWHERE, guild_id: GUILD },
  }
  let nextMessage = 1000
  const fetchFn: FetchFn = async (url, init) => {
    const path = url.replace('https://discord.com/api/v10', '')
    const method = init.method ?? 'GET'
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    calls.push({ method, path, ...(body && { body }) })
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })
    if (method === 'GET') {
      const id = /^\/channels\/(\d+)$/.exec(path)?.[1] ?? ''
      const channel = channels[id]
      return channel ? json(channel) : json({ message: 'Unknown Channel' }, 404)
    }
    if (/\/messages\/\d+\/threads$/.test(path)) return json({ id: NEW_THREAD, type: 11 })
    const channelId = /^\/channels\/(\d+)\/messages$/.exec(path)?.[1]
    return json({ id: String(nextMessage++), channel_id: channelId })
  }
  const posts = () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/messages'))
  return { calls, posts, fetchFn }
}

function makeTool(opts: {
  discord?: ReturnType<typeof fakeDiscord>
  rooms?: Room[]
  halted?: boolean
  draining?: boolean
  dbFile?: string
}) {
  const discord = opts.discord ?? fakeDiscord()
  return createRoomsTool({
    rooms: opts.rooms ?? ROOMS,
    members: { emma: EMMA, nina: NINA },
    discord: createDiscordRestOutbound('bot-token', discord.fetchFn),
    limit: tracked(
      new HourlyLimit(
        join(dir, opts.dbFile ?? 'rooms.db'),
        { name: 'room posts', version: 1 },
        'room_posts',
      ),
    ),
    halt: {
      isHalted: () => opts.halted === true,
      drain: { isDraining: () => opts.draining === true },
    },
  })
}

describe('post_to_room', () => {
  test('posts in the room and returns the message id and a jump URL', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    const result = await tool.execute({ room: 'reviews', message: 'PR #360 is up' }, dir)
    expect(result.success).toBe(true)
    expect(discord.posts()).toEqual([
      {
        method: 'POST',
        path: `/channels/${REVIEWS}/messages`,
        body: { content: 'PR #360 is up', allowed_mentions: { parse: [] } },
      },
    ])
    expect(result.output).toContain('message_id: 1000')
    expect(result.output).toContain(`url: https://discord.com/channels/${GUILD}/${REVIEWS}/1000`)
  })

  test('the room is an enum in the schema, and the mention names are too', () => {
    const props = (
      makeTool({}).definition.parameters as {
        properties: Record<string, { enum?: string[]; items?: { enum?: string[] } }>
      }
    ).properties
    expect(props.room?.enum).toEqual(['reviews', 'standup'])
    expect(props.mention?.items?.enum).toEqual(['emma', 'nina'])
  })

  test('an unknown room is refused and nothing is sent', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    const result = await tool.execute({ room: 'general', message: 'hi' }, dir)
    expect(result.success).toBe(false)
    expect(result.output).toContain('Unknown room')
    expect(result.output).toContain('reviews, standup')
    expect(discord.calls).toHaveLength(0)
  })

  test('mentions lead the message as <@id>, and only those users may be pinged', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    const result = await tool.execute(
      { room: 'reviews', message: 'can you review?', mention: ['emma', 'nina', 'emma'] },
      dir,
    )
    expect(result.success).toBe(true)
    expect(discord.posts()[0]?.body).toEqual({
      content: `<@${EMMA}> <@${NINA}> can you review?`,
      allowed_mentions: { parse: [], users: [EMMA, NINA] },
    })
  })

  test('an unknown mention name is refused and nothing is sent', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    const result = await tool.execute(
      { room: 'reviews', message: 'hi', mention: ['emma', 'oxana'] },
      dir,
    )
    expect(result.success).toBe(false)
    expect(result.output).toContain('"oxana"')
    expect(result.output).toContain('emma, nina')
    expect(discord.calls).toHaveLength(0)
  })

  test('@everyone, @here, roles and other users in the text are inert', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    const text = '@everyone @here <@&123456789012345678> <@999999999999999999> look'
    await tool.execute({ room: 'reviews', message: text, mention: ['emma'] }, dir)
    expect(discord.posts()[0]?.body).toEqual({
      content: `<@${EMMA}> ${text}`,
      allowed_mentions: { parse: [], users: [EMMA] },
    })
  })

  test('new_thread_title posts, opens a thread from the post, and returns its id', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    const result = await tool.execute(
      { room: 'reviews', message: 'handoff: the parser', new_thread_title: 'Parser handoff' },
      dir,
    )
    expect(result.success).toBe(true)
    expect(discord.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST /channels/${REVIEWS}/messages`,
      `GET /channels/${REVIEWS}`,
      `POST /channels/${REVIEWS}/messages/1000/threads`,
    ])
    expect(discord.calls[2]?.body).toEqual({ name: 'Parser handoff' })
    expect(result.output).toContain(`thread_id: ${NEW_THREAD}`)
    expect(result.output).toContain(
      `thread_url: https://discord.com/channels/${GUILD}/${NEW_THREAD}`,
    )
  })

  test('posts into a thread whose parent is the room', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    const result = await tool.execute({ room: 'reviews', message: 'done', thread: THREAD }, dir)
    expect(result.success).toBe(true)
    expect(discord.posts().map((c) => c.path)).toEqual([`/channels/${THREAD}/messages`])
    expect(result.output).toContain(`url: https://discord.com/channels/${GUILD}/${THREAD}/1000`)
  })

  test('a thread whose parent is not the room is refused and nothing is posted', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    for (const thread of [STRAY_THREAD, STANDUP, '888888888888888888']) {
      const result = await tool.execute({ room: 'reviews', message: 'x', thread }, dir)
      expect(result.success).toBe(false)
      expect(result.output).toContain('Nothing was posted')
    }
    // A thread of another room is refused even though that room is configured.
    expect(discord.posts()).toHaveLength(0)
    expect(
      (await tool.execute({ room: 'standup', message: 'x', thread: THREAD }, dir)).success,
    ).toBe(false)
    expect(discord.posts()).toHaveLength(0)
  })

  test('thread and new_thread_title together are refused', async () => {
    const discord = fakeDiscord()
    const result = await makeTool({ discord }).execute(
      { room: 'reviews', message: 'x', thread: THREAD, new_thread_title: 't' },
      dir,
    )
    expect(result.success).toBe(false)
    expect(discord.calls).toHaveLength(0)
  })

  test('a long message is chunked, with the mentions only on the first chunk', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    const message = Array.from({ length: 60 }, (_, i) => `line ${i} ${'x'.repeat(80)}`).join('\n')
    const result = await tool.execute({ room: 'reviews', message, mention: ['nina'] }, dir)
    expect(result.success).toBe(true)
    const bodies = discord
      .posts()
      .map((c) => c.body as { content: string; allowed_mentions: unknown })
    expect(bodies.length).toBeGreaterThanOrEqual(3)
    for (const b of bodies) expect(b.content.length).toBeLessThanOrEqual(2000)
    expect(bodies[0]?.content.startsWith(`<@${NINA}> line 0`)).toBe(true)
    expect(bodies[0]?.allowed_mentions).toEqual({ parse: [], users: [NINA] })
    for (const b of bodies.slice(1)) {
      expect(b.content).not.toContain(`<@${NINA}>`)
      expect(b.allowed_mentions).toEqual({ parse: [] })
    }
    expect(result.output).toContain('message_id: 1000')
  })

  test('formats Discord markup and preserves code fences across room posts', async () => {
    const discord = fakeDiscord()
    const tool = makeTool({ discord })
    const result = await tool.execute(
      {
        room: 'reviews',
        mention: ['nina'],
        message:
          '#### PR Review\n\n---\n\nSee [`tool.ts`](file:///repo/tool.ts) for $O(n^2)$ bounds.',
      },
      dir,
    )
    expect(result.success).toBe(true)
    const content = (discord.posts()[0]?.body as { content: string }).content
    expect(content).toBe(`<@${NINA}> **PR Review**\n\nSee \`tool.ts\` for O(n²) bounds.`)
  })

  test('the limit is per room and shared by two tool instances on one db', async () => {
    const rooms: Room[] = [
      { name: 'reviews', channelId: REVIEWS, maxPerHour: 2 },
      { name: 'standup', channelId: STANDUP, maxPerHour: 2 },
    ]
    const a = fakeDiscord()
    const b = fakeDiscord()
    const serve = makeTool({ discord: a, rooms })
    const api = makeTool({ discord: b, rooms })
    expect((await serve.execute({ room: 'reviews', message: '1' }, dir)).success).toBe(true)
    expect((await api.execute({ room: 'reviews', message: '2' }, dir)).success).toBe(true)
    const refused = await serve.execute({ room: 'reviews', message: '3' }, dir)
    expect(refused.success).toBe(false)
    expect(refused.output).toContain('limit for room "reviews"')
    expect(a.posts().length + b.posts().length).toBe(2)
    // Another room has its own count.
    expect((await api.execute({ room: 'standup', message: '4' }, dir)).success).toBe(true)
    expect((await serve.execute({ room: 'standup', message: '5' }, dir)).success).toBe(true)
    expect((await api.execute({ room: 'standup', message: '6' }, dir)).success).toBe(false)
  })

  test('halted refuses and sends nothing', async () => {
    const discord = fakeDiscord()
    const result = await makeTool({ discord, halted: true }).execute(
      { room: 'reviews', message: 'x', thread: THREAD },
      dir,
    )
    expect(result.success).toBe(false)
    expect(result.output).toContain('halted')
    expect(discord.calls).toHaveLength(0)
  })

  test('draining refuses and sends nothing', async () => {
    const discord = fakeDiscord()
    const result = await makeTool({ discord, draining: true }).execute(
      { room: 'reviews', message: 'x' },
      dir,
    )
    expect(result.success).toBe(false)
    expect(result.output).toContain('restarting')
    expect(discord.calls).toHaveLength(0)
  })

  test('a Discord refusal is a failure', async () => {
    const fetchFn: FetchFn = async () =>
      new Response('{"message":"Missing Access"}', { status: 403 })
    const tool = createRoomsTool({
      rooms: ROOMS,
      members: {},
      discord: createDiscordRestOutbound('t', fetchFn),
      limit: tracked(
        new HourlyLimit(join(dir, 'r.db'), { name: 'room posts', version: 1 }, 'room_posts'),
      ),
    })
    const result = await tool.execute({ room: 'reviews', message: 'x' }, dir)
    expect(result.success).toBe(false)
    expect(result.output).toContain('Missing Access')
  })
})

describe('registerRoomsTool', () => {
  function config(rooms?: Room[]): RuntimeConfig {
    return {
      workspace: { path: dir },
      ...(rooms && { rooms }),
      team: { members: { emma: EMMA } },
    } as unknown as RuntimeConfig
  }

  test('not registered without rooms, or without a Discord token', () => {
    const executor = createToolExecutor()
    const discord = createDiscordRestOutbound('t', fakeDiscord().fetchFn)
    expect(registerRoomsTool(config(), executor, discord)).toBeUndefined()
    expect(registerRoomsTool(config(ROOMS), executor, undefined)).toBeUndefined()
    expect(executor.get('post_to_room')).toBeUndefined()
  })

  test('registered with rooms and a token', () => {
    const executor = createToolExecutor()
    const discord = createDiscordRestOutbound('t', fakeDiscord().fetchFn)
    const limit = registerRoomsTool(config(ROOMS), executor, discord)
    if (limit) tracked(limit)
    expect(limit).toBeDefined()
    expect(executor.get('post_to_room')).toBeDefined()
  })
})
