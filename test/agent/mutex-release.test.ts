import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { AgentLoop } from '../../src/agent/loop'
import { SessionMutex } from '../../src/agent/session-mutex'
import { PEER_PROTOCOL } from '../../src/peers/protocol'
import type { ChatMessage, ChatResponse, LLMProvider, ToolCall } from '../../src/providers/types'
import { ReplyBroker } from '../../src/report/broker'
import { createReportTool, parseReportTarget } from '../../src/report/tool'
import { createCodeAgentTool } from '../../src/tools/builtin/code-agent'
import { createPeerTools } from '../../src/tools/builtin/peers'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig, makeWorkspace, stubResponse } from './helpers'

/**
 * One SessionMutex serves every session in the process. A session whose tool phase waits on a
 * human (report ask), a peer (peer_message) or a code agent's process (code_agent) lets it go
 * for the wait, so another session's tools run at once instead of queuing behind it, and the
 * waiting tool takes the lock back before its result returns to the loop.
 */

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await tick()
  }
}

/** A model that calls `call` once, then answers "done". Records what the tool returned. */
function oneCall(call: ToolCall, seen: string[]): LLMProvider {
  let n = 0
  return {
    name: 'stub',
    async chat(req: { messages: ChatMessage[] }): Promise<ChatResponse> {
      if (n++ === 0) return stubResponse({ tool_calls: [call], finish_reason: 'tool_calls' })
      const tool = req.messages.filter((m) => m.role === 'tool').at(-1)
      if (typeof tool?.content === 'string') seen.push(tool.content)
      return stubResponse({ content: 'done' })
    },
  } as LLMProvider
}

const broker = new ReplyBroker()
let peerGate: () => void = () => {}
let peerAsked = false
let reportAsked = 0
let server: ReturnType<typeof Bun.serve>
const port = 3989
const scratch = mkdtempSync(join(tmpdir(), 'egirl-mutex-release-'))

/** Tools under test, plus `probe`: another session's ordinary tool. */
function makeExecutor(probeLog: string[]) {
  const executor = createToolExecutor()
  executor.register({
    definition: { name: 'probe', description: 'x', parameters: { type: 'object', properties: {} } },
    execute: async () => {
      probeLog.push('probe ran')
      return { success: true, output: 'probed' }
    },
  })
  const target = parseReportTarget('xmpp:boss@example.com')
  if (!target) throw new Error('unreachable')
  executor.register(
    createReportTool({
      to: target,
      toRaw: 'xmpp:boss@example.com',
      selfName: 'kira',
      peers: [],
      outbound: new Map([
        [
          'xmpp',
          {
            send: async () => {
              reportAsked++
            },
          },
        ],
      ]),
      broker,
      askTimeoutMs: 5000,
    }),
  )
  executor.register(
    createPeerTools({
      selfName: 'kira',
      peers: () => [{ name: 'luna', url: `http://127.0.0.1:${port}`, timeoutMs: 5000 }],
    }).peerMessageTool,
  )
  executor.register(
    createCodeAgentTool({
      provider: 'acp',
      permissionMode: 'bypassPermissions',
      workingDir: scratch,
      timeoutMs: 20_000,
      acpCommand: [
        process.execPath,
        join(import.meta.dir, '..', 'fixtures', 'acp-gated-agent.ts'),
        join(scratch, 'started'),
        join(scratch, 'gate'),
      ],
    }),
  )
  return executor
}

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req) {
      if (new URL(req.url).pathname !== '/peer/message') return new Response('', { status: 404 })
      peerAsked = true
      await new Promise<void>((resolve) => {
        peerGate = resolve
      })
      return Response.json({
        protocol: PEER_PROTOCOL,
        from: 'luna',
        content: 'luna says yes',
        session_id: 'peer:kira',
      })
    },
  })
})

afterAll(() => {
  server.stop(true)
})

interface Case {
  name: string
  call: ToolCall
  waiting: () => boolean
  answer: () => void
  expected: string
}

const cases: Case[] = [
  {
    name: 'report ask',
    call: { id: 'a1', name: 'report', arguments: { mode: 'ask', message: 'DX9 or DX11?' } },
    waiting: () => reportAsked === 1,
    answer: () => {
      broker.tryDeliver('xmpp', 'boss@example.com', 'DX9')
    },
    expected: 'DX9',
  },
  {
    name: 'peer_message',
    call: { id: 'a1', name: 'peer_message', arguments: { peer: 'luna', message: 'ok?' } },
    waiting: () => peerAsked,
    answer: () => peerGate(),
    expected: 'luna says yes',
  },
  {
    name: 'code_agent run',
    call: { id: 'a1', name: 'code_agent', arguments: { task: 'build it' } },
    waiting: () => existsSync(join(scratch, 'started')),
    answer: () => writeFileSync(join(scratch, 'gate'), 'go'),
    expected: 'built it',
  },
]

describe('local loop: a long external wait does not stall other sessions', () => {
  for (const c of cases) {
    test(`${c.name}: another session's tool phase runs during the wait`, async () => {
      const mutex = new SessionMutex()
      const order: string[] = []
      const executor = makeExecutor(order)
      const config = makeConfig(makeWorkspace())
      const seenA: string[] = []
      const a = new AgentLoop({
        config,
        toolExecutor: executor,
        localProvider: oneCall(c.call, seenA),
        sessionId: 'chat:a',
        sessionMutex: mutex,
      })
      const b = new AgentLoop({
        config,
        toolExecutor: executor,
        localProvider: oneCall({ id: 'b1', name: 'probe', arguments: {} }, []),
        sessionId: 'task:b',
        sessionMutex: mutex,
      })

      let aDone = false
      const runA = a.run('go').then((r) => {
        aDone = true
        order.push('A done')
        return r
      })
      await until(c.waiting)

      // B is not queued behind A's wait: it finishes while A is still waiting.
      const resB = await b.run('go')
      expect(resB.content).toBe('done')
      expect(aDone).toBe(false)

      c.answer()
      const resA = await runA
      expect(resA.content).toBe('done')
      expect(seenA[0]).toContain(c.expected)
      expect(order).toEqual(['probe ran', 'A done'])
      expect(mutex.isLocked()).toBe(false)
      expect(mutex.pending).toBe(0)
    }, 20_000)
  }

  test('an interrupted run whose ask times out leaves the lock free and B unaffected', async () => {
    const mutex = new SessionMutex()
    const order: string[] = []
    const executor = makeExecutor(order)
    const config = makeConfig(makeWorkspace())
    const a = new AgentLoop({
      config,
      toolExecutor: executor,
      localProvider: oneCall(
        {
          id: 'a1',
          name: 'report',
          arguments: { mode: 'ask', message: 'anyone?', timeout_ms: 300 },
        },
        [],
      ),
      sessionId: 'chat:a2',
      sessionMutex: mutex,
    })
    const b = new AgentLoop({
      config,
      toolExecutor: executor,
      localProvider: oneCall({ id: 'b1', name: 'probe', arguments: {} }, []),
      sessionId: 'task:b2',
      sessionMutex: mutex,
    })
    const runA = a.run('go')
    await until(() => reportAsked === 2)
    a.interrupt()
    await b.run('go')
    expect(order).toEqual(['probe ran'])
    const resA = await runA
    expect(resA.aborted).toBe(true)
    expect(mutex.isLocked()).toBe(false)
    expect(mutex.pending).toBe(0)
  })

  test('two sessions running ordinary tools are still serialized', async () => {
    const mutex = new SessionMutex()
    const order: string[] = []
    const executor = createToolExecutor()
    executor.register({
      definition: {
        name: 'write',
        description: 'x',
        parameters: { type: 'object', properties: {} },
      },
      execute: async (_args, _cwd, ctx) => {
        order.push(`${ctx?.sessionId} start`)
        await tick(20)
        order.push(`${ctx?.sessionId} end`)
        return { success: true, output: 'ok' }
      },
    })
    const config = makeConfig(makeWorkspace())
    const loop = (id: string) =>
      new AgentLoop({
        config,
        toolExecutor: executor,
        localProvider: oneCall({ id: 'w', name: 'write', arguments: {} }, []),
        sessionId: id,
        sessionMutex: mutex,
      })
    await Promise.all([loop('a').run('go'), loop('b').run('go')])
    // Which session reaches its tool phase first depends on scheduling (CI saw b first); what
    // the lock guarantees is that the two phases never interleave.
    expect([
      ['a start', 'a end', 'b start', 'b end'],
      ['b start', 'b end', 'a start', 'a end'],
    ]).toContainEqual(order)
  })
})
