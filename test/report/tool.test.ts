import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { PEER_PROTOCOL, type PeerMessageRequest } from '../../src/peers/protocol'
import { ReplyBroker } from '../../src/report/broker'
import { ConsoleInbox } from '../../src/report/console-channel'
import { createReportTool, parseReportTarget } from '../../src/report/tool'

describe('parseReportTarget', () => {
  test('parses peer, xmpp and discord targets', () => {
    expect(parseReportTarget('peer:hermes')).toEqual({
      kind: 'peer',
      channel: 'hermes',
      target: '',
    })
    expect(parseReportTarget('xmpp:boss@example.com')).toEqual({
      kind: 'channel',
      channel: 'xmpp',
      target: 'boss@example.com',
    })
    expect(parseReportTarget('discord:12345')).toEqual({
      kind: 'channel',
      channel: 'discord',
      target: '12345',
    })
  })

  test('rejects malformed targets', () => {
    expect(parseReportTarget('hermes')).toBeUndefined()
    expect(parseReportTarget('peer:')).toBeUndefined()
    expect(parseReportTarget(':x')).toBeUndefined()
  })
})

describe('report tool — channel target', () => {
  function makeChannelTool(broker?: ReplyBroker) {
    const sent: Array<{ target: string; message: string }> = []
    const outbound = new Map([
      [
        'xmpp',
        {
          send: async (target: string, message: string) => {
            sent.push({ target, message })
          },
        },
      ],
    ])
    const target = parseReportTarget('xmpp:boss@example.com')
    if (!target) throw new Error('unreachable')
    const tool = createReportTool({
      to: target,
      toRaw: 'xmpp:boss@example.com',
      selfName: 'zero',
      peers: [],
      outbound,
      broker,
      askTimeoutMs: 5000,
    })
    return { tool, sent }
  }

  test('notify sends one-way and returns immediately', async () => {
    const { tool, sent } = makeChannelTool()
    const result = await tool.execute({ mode: 'notify', message: 'goal exhausted' }, '.')
    expect(result.success).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.target).toBe('boss@example.com')
    expect(sent[0]?.message).toContain('goal exhausted')
    // A channel without sendCard gets the card rendered to markdown (see rich.ts).
    expect(sent[0]?.message).toContain('Report from zero')
  })

  test('suggest sends a non-blocking proposal without requiring a broker', async () => {
    const { tool, sent } = makeChannelTool(undefined)
    const result = await tool.execute(
      { mode: 'suggest', message: 'branch fix/old has been idle a week — close it?' },
      '.',
    )
    expect(result.success).toBe(true)
    expect(result.awaitingInput).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(sent[0]?.message).toContain('Suggestion from zero')
    expect(sent[0]?.message).toContain('act on it or ignore')
  })

  test('suggest routes to ConsoleInbox.suggest with kind=suggestion', async () => {
    const inbox = new ConsoleInbox('zero')
    const target = parseReportTarget('console:nick')
    if (!target) throw new Error('unreachable')
    const tool = createReportTool({
      to: target,
      toRaw: 'console:nick',
      selfName: 'zero',
      peers: [],
      outbound: new Map([['console', inbox]]),
      askTimeoutMs: 5000,
    })
    const result = await tool.execute(
      { mode: 'suggest', message: 'finishing A unblocks B — start B?' },
      '.',
      { sessionId: 'task:42' },
    )
    expect(result.success).toBe(true)
    expect(result.awaitingInput).toBeUndefined()
    const items = inbox.list()
    expect(items).toHaveLength(1)
    expect(items[0]?.kind).toBe('suggestion')
    expect(items[0]?.sessionId).toBe('task:42')
    expect(items[0]?.question).toContain('finishing A unblocks B')
  })

  test('ask blocks until the broker delivers the reply', async () => {
    const broker = new ReplyBroker()
    const { tool, sent } = makeChannelTool(broker)
    const pending = tool.execute({ mode: 'ask', message: 'DX9 or DX11?' }, '.')
    // Let the send happen, then answer as the human would.
    await new Promise((r) => setTimeout(r, 10))
    expect(sent).toHaveLength(1)
    expect(sent[0]?.message).toContain('awaiting your reply')
    expect(broker.tryDeliver('xmpp', 'boss@example.com', 'DX9')).toBe(true)
    const result = await pending
    expect(result.success).toBe(true)
    expect(result.output).toContain('DX9')
  })

  test('ask timeout tells the agent to park, not fail silently', async () => {
    const broker = new ReplyBroker()
    const { tool } = makeChannelTool(broker)
    const result = await tool.execute({ mode: 'ask', message: 'anyone?', timeout_ms: 20 }, '.')
    expect(result.success).toBe(false)
    expect(result.output).toContain('durable notes')
    // The park signal that lets the task runner mark the run awaiting-input.
    expect(result.awaitingInput).toBe(true)
  })

  test('ask without a broker degrades with an explanation', async () => {
    const { tool } = makeChannelTool(undefined)
    const result = await tool.execute({ mode: 'ask', message: 'anyone?' }, '.')
    expect(result.success).toBe(false)
    expect(result.output).toContain('mode=ask is not available')
  })

  test('validates mode and message', async () => {
    const { tool } = makeChannelTool()
    expect((await tool.execute({ mode: 'shout', message: 'x' }, '.')).success).toBe(false)
    expect((await tool.execute({ mode: 'notify' }, '.')).success).toBe(false)
  })
})

describe('report tool — peer target', () => {
  let base = ''
  let server: ReturnType<typeof Bun.serve>
  const received: PeerMessageRequest[] = []

  beforeAll(() => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/peer/message' && req.method === 'POST') {
          const body = (await req.json()) as PeerMessageRequest
          received.push(body)
          if (body.message.includes('slow')) await new Promise((r) => setTimeout(r, 300))
          return Response.json({
            protocol: PEER_PROTOCOL,
            from: 'hermes',
            content: `supervisor says: proceed`,
            session_id: `peer:${body.from}`,
          })
        }
        return new Response('not found', { status: 404 })
      },
    })
    base = `http://127.0.0.1:${server.port}`
  })

  afterAll(() => {
    server.stop(true)
  })

  function makePeerTool() {
    const target = parseReportTarget('peer:hermes')
    if (!target) throw new Error('unreachable')
    return createReportTool({
      to: target,
      toRaw: 'peer:hermes',
      selfName: 'zero',
      peers: [{ name: 'hermes', url: base, timeoutMs: 5000 }],
      outbound: new Map(),
      askTimeoutMs: 5000,
    })
  }

  test('ask rides the peer protocol and returns the reply', async () => {
    const tool = makePeerTool()
    const result = await tool.execute({ mode: 'ask', message: 'what next?' }, '.')
    expect(result.success).toBe(true)
    expect(result.output).toContain('supervisor says: proceed')
    const last = received[received.length - 1]
    expect(last?.from).toBe('zero')
    expect(last?.message).toContain('[report:ask]')
    expect(last?.message).toContain('what next?')
  })

  test('notify does not wait for the supervisor agent', async () => {
    const tool = makePeerTool()
    const started = Date.now()
    const result = await tool.execute({ mode: 'notify', message: 'slow milestone' }, '.')
    expect(result.success).toBe(true)
    // The stub peer takes 300ms on this message; notify must return well before that.
    expect(Date.now() - started).toBeLessThan(200)
    // Give the background send time to land for the next assertion.
    await new Promise((r) => setTimeout(r, 400))
    expect(received.some((r) => r.message.includes('slow milestone'))).toBe(true)
  })

  test('suggest to a peer is non-blocking and carries [report:suggest]', async () => {
    const tool = makePeerTool()
    const started = Date.now()
    const result = await tool.execute({ mode: 'suggest', message: 'slow proposal' }, '.')
    expect(result.success).toBe(true)
    expect(result.output).toContain('Suggestion sent')
    expect(Date.now() - started).toBeLessThan(200)
    await new Promise((r) => setTimeout(r, 400))
    expect(
      received.some(
        (r) => r.message.includes('[report:suggest]') && r.message.includes('slow proposal'),
      ),
    ).toBe(true)
  })

  test('a peer ask that times out carries the park signal', async () => {
    const tool = makePeerTool()
    const result = await tool.execute(
      { mode: 'ask', message: 'slow question', timeout_ms: 50 },
      '.',
    )
    expect(result.success).toBe(false)
    expect(result.awaitingInput).toBe(true)
  })

  test('unknown peer target errors cleanly', async () => {
    const target = parseReportTarget('peer:ghost')
    if (!target) throw new Error('unreachable')
    const tool = createReportTool({
      to: target,
      toRaw: 'peer:ghost',
      selfName: 'zero',
      peers: [],
      outbound: new Map(),
      askTimeoutMs: 5000,
    })
    const result = await tool.execute({ mode: 'ask', message: 'hello?' }, '.')
    expect(result.success).toBe(false)
    expect(result.output).toContain('not among the configured peers')
  })
})
