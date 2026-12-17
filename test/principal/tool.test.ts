import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiscordRestOutbound, type FetchFn } from '../../src/channels/discord-rest'
import { MAIL_CHANNEL } from '../../src/peers/mailbox-poll'
import { PrincipalRateLimit } from '../../src/principal/rate-limit'
import { describeSource } from '../../src/principal/register'
import { createPrincipalTool, type PrincipalAddress } from '../../src/principal/tool'
import { ReplyBroker } from '../../src/report/broker'
import { parseReportTarget, type ReportChannel } from '../../src/report/tool'
import type { Task } from '../../src/tasks/types'

/**
 * message_principal: a fixed human address, a labeled card, a fallback, a rate limit shared
 * across processes, ask through the broker, and nothing at all while halted.
 */

let dir: string
// Every SQLite handle a test opens in dir: Windows refuses to delete an open file (EBUSY).
let open: Array<{ close(): void }>
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'egirl-principal-'))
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

function addr(raw: string): PrincipalAddress {
  const target = parseReportTarget(raw)
  if (target?.kind !== 'channel') throw new Error(`not a channel target: ${raw}`)
  return { target, raw }
}

function recorder(fail = false): ReportChannel & { sent: Array<{ to: string; text: string }> } {
  const sent: Array<{ to: string; text: string }> = []
  return {
    sent,
    send: async (to, text) => {
      if (fail) throw new Error('Discord 403: Missing Access')
      sent.push({ to, text })
    },
  }
}

function makeTool(opts: {
  outbound: Map<string, ReportChannel>
  to?: string
  fallback?: string
  broker?: ReplyBroker
  maxPerHour?: number
  halted?: boolean
  dbFile?: string
  askTimeoutMs?: number
}) {
  return createPrincipalTool({
    to: addr(opts.to ?? 'discord:dm:42'),
    ...(opts.fallback && { fallback: addr(opts.fallback) }),
    selfName: 'juno',
    outbound: opts.outbound,
    ...(opts.broker && { broker: opts.broker }),
    askTimeoutMs: opts.askTimeoutMs ?? 5000,
    rateLimit: tracked(
      new PrincipalRateLimit(join(dir, opts.dbFile ?? 'principal.db'), opts.maxPerHour ?? 6),
    ),
    halt: { isHalted: () => opts.halted === true },
    describeSource: (sessionId) => `session ${sessionId}`,
  })
}

describe('message_principal', () => {
  test('notify sends to the configured target, labeled with the agent and the source', async () => {
    const discord = recorder()
    const tool = makeTool({ outbound: new Map([['discord', discord]]) })
    const result = await tool.execute({ message: 'The deploy is down.' }, dir, {
      sessionId: 'discord:dm:42',
    })
    expect(result.success).toBe(true)
    expect(discord.sent).toHaveLength(1)
    expect(discord.sent[0]?.to).toBe('dm:42')
    expect(discord.sent[0]?.text).toContain('Message from juno')
    expect(discord.sent[0]?.text).toContain('The deploy is down.')
    expect(discord.sent[0]?.text).toContain('from session discord:dm:42')
  })

  test('has no target parameter: the destination is config', () => {
    const tool = makeTool({ outbound: new Map() })
    const props = (tool.definition.parameters as { properties: Record<string, unknown> }).properties
    expect(Object.keys(props).sort()).toEqual(['message', 'mode'])
  })

  test('the fallback is used when the primary send throws', async () => {
    const discord = recorder(true)
    const xmpp = recorder()
    const tool = makeTool({
      outbound: new Map<string, ReportChannel>([
        ['discord', discord],
        ['xmpp', xmpp],
      ]),
      fallback: 'xmpp:nick@example.com',
    })
    const result = await tool.execute({ message: 'hello' }, dir)
    expect(result.success).toBe(true)
    expect(result.output).toContain('xmpp:nick@example.com')
    expect(xmpp.sent).toEqual([{ to: 'nick@example.com', text: expect.stringContaining('hello') }])
  })

  test('both failing is a failure naming each', async () => {
    const tool = makeTool({
      outbound: new Map([['discord', recorder(true)]]),
      fallback: 'matrix:!room:example.com',
    })
    const result = await tool.execute({ message: 'hello' }, dir)
    expect(result.success).toBe(false)
    expect(result.output).toContain('Missing Access')
    expect(result.output).toContain('"matrix" is not connected')
  })

  test('the hourly limit holds across two tool instances sharing one db', async () => {
    const a = recorder()
    const b = recorder()
    const serve = makeTool({ outbound: new Map([['discord', a]]), maxPerHour: 3 })
    const api = makeTool({ outbound: new Map([['discord', b]]), maxPerHour: 3 })
    expect((await serve.execute({ message: '1' }, dir)).success).toBe(true)
    expect((await api.execute({ message: '2' }, dir)).success).toBe(true)
    expect((await serve.execute({ message: '3' }, dir)).success).toBe(true)
    const refused = await api.execute({ message: '4' }, dir)
    expect(refused.success).toBe(false)
    expect(refused.output).toContain('limit')
    expect(a.sent.length + b.sent.length).toBe(3)
    // Another instance's workspace has its own count.
    const other = makeTool({ outbound: new Map([['discord', b]]), maxPerHour: 3, dbFile: 'x.db' })
    expect((await other.execute({ message: '5' }, dir)).success).toBe(true)
  })

  test('the window rolls: a slot frees an hour after it was taken', () => {
    let now = 1_000_000
    const limit = tracked(new PrincipalRateLimit(join(dir, 'p.db'), 1, () => now))
    expect(limit.take().ok).toBe(true)
    const full = limit.take()
    expect(full.ok).toBe(false)
    if (!full.ok) expect(full.retryInMs).toBe(3_600_000)
    now += 3_600_001
    expect(limit.take().ok).toBe(true)
  })

  test('halted: refuses and sends nothing', async () => {
    const discord = recorder()
    const tool = makeTool({ outbound: new Map([['discord', discord]]), halted: true })
    const result = await tool.execute({ message: 'hi' }, dir)
    expect(result.success).toBe(false)
    expect(result.output).toContain('halted')
    expect(discord.sent).toHaveLength(0)
  })

  test('ask resolves with the reply delivered through the broker', async () => {
    const broker = new ReplyBroker()
    const discord = recorder()
    const tool = makeTool({ outbound: new Map([['discord', discord]]), to: 'discord:123', broker })
    const pending = tool.execute({ message: 'Merge it?', mode: 'ask' }, dir)
    await new Promise((r) => setTimeout(r, 5))
    expect(discord.sent[0]?.text).toContain('Question from juno')
    expect(discord.sent[0]?.text).toContain('awaiting your reply')
    expect(broker.tryDeliver('discord', '123', 'yes, merge')).toBe(true)
    const result = await pending
    expect(result.success).toBe(true)
    expect(result.output).toContain('yes, merge')
  })

  test('ask from api over Discord REST to a DM: serve hears the reply, through asks.db', async () => {
    const asks = join(dir, 'asks.db')
    const apiBroker = tracked(new ReplyBroker({ dbPath: asks, pollMs: 10 }))
    const serveBroker = tracked(new ReplyBroker({ dbPath: asks, pollMs: 10 }))
    const calls: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchFn: FetchFn = async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init.body)) })
      return new Response(url.endsWith('/users/@me/channels') ? '{"id":"777"}' : '{}')
    }
    const discord = createDiscordRestOutbound('bot-token', fetchFn)
    const tool = makeTool({ outbound: new Map([['discord', discord]]), broker: apiBroker })
    const pending = tool.execute({ message: 'Rotate the key?', mode: 'ask' }, dir)
    await new Promise((r) => setTimeout(r, 20))
    expect(calls[0]?.url).toBe('https://discord.com/api/v10/users/@me/channels')
    expect(calls[0]?.body).toEqual({ recipient_id: '42' })
    expect(calls[1]?.url).toBe('https://discord.com/api/v10/channels/777/messages')
    // serve's gateway sees the reply in the DM channel and hands it to the ask api parked
    expect(serveBroker.tryDeliver('discord', '777', 'not yet')).toBe(true)
    const result = await pending
    expect(result.output).toContain('not yet')
  })

  test('an unanswered ask parks the run as awaiting input', async () => {
    const tool = makeTool({
      outbound: new Map([['discord', recorder()]]),
      broker: new ReplyBroker(),
      askTimeoutMs: 10,
    })
    const result = await tool.execute({ message: 'Still there?', mode: 'ask' }, dir)
    expect(result.success).toBe(false)
    expect(result.awaitingInput).toBe(true)
    expect(result.output).toContain('awaiting input')
  })

  test('an ask whose send fails withdraws, so the next message is not swallowed', async () => {
    const broker = new ReplyBroker()
    const tool = makeTool({
      outbound: new Map([['discord', recorder(true)]]),
      to: 'discord:123',
      broker,
    })
    const result = await tool.execute({ message: 'x', mode: 'ask' }, dir)
    expect(result.success).toBe(false)
    expect(broker.tryDeliver('discord', '123', 'an ordinary message')).toBe(false)
  })
})

describe('describeSource', () => {
  const task = (over: Partial<Task>): Task => ({ name: 'nightly', ...over }) as Task
  test('names the task, the mailbox thread, or the session', () => {
    const tasks = {
      get: (id: string) =>
        id === 't1'
          ? task({ channel: 'discord', channelTarget: '1' })
          : id === 't2'
            ? task({ name: 'mail from hermes', channel: MAIL_CHANNEL, channelTarget: 'hermes#th9' })
            : undefined,
    }
    expect(describeSource('task:t1', tasks)).toBe('task "nightly"')
    expect(describeSource('task:t2', tasks)).toBe('mailbox: hermes, thread th9')
    expect(describeSource('task:gone', tasks)).toBe('task gone')
    expect(describeSource('discord:channel:5', tasks)).toBe('session discord:channel:5')
    expect(describeSource(undefined, tasks)).toBe('an unnamed run')
  })
})
