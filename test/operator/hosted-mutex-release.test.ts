import { describe, expect, test } from 'bun:test'
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { SessionMutex } from '../../src/agent/session-mutex'
import { ClaudeOperator, type QueryFn } from '../../src/operator/claude'
import type { LLMProvider } from '../../src/providers/types'
import { ReplyBroker } from '../../src/report/broker'
import { createReportTool, parseReportTarget } from '../../src/report/tool'
import type { ToolExecutor } from '../../src/tools'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig, makeWorkspace } from '../agent/helpers'

/**
 * The hosted operator (Claude here; Codex serves tools through the same HostedSession) takes the
 * shared SessionMutex per tool call. A report ask on one session lets it go for the wait, so
 * another session's tool call runs at once; ordinary tool calls stay serialized.
 */

const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage
const done = msg({
  type: 'result',
  subtype: 'success',
  result: 'done',
  num_turns: 1,
  usage: { input_tokens: 1, output_tokens: 1 },
})

/** A fake Claude that calls `name` once on the operator's MCP server, then finishes. */
function callsOnce(name: string, args: Record<string, unknown>, seen: string[]): QueryFn {
  return ((params: { options: Options }) => {
    const servers = params.options.mcpServers as Record<string, { instance: McpServer }>
    const server = servers.egirl?.instance
    return (async function* () {
      yield msg({ type: 'system', subtype: 'init', session_id: `sdk-${name}` })
      if (!server) throw new Error('no egirl MCP server')
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
      await server.connect(serverSide)
      const client = new Client({ name: 'fake-claude', version: '1' })
      await client.connect(clientSide)
      const r = (await client.callTool({ name, arguments: args })) as {
        content: Array<{ text?: string }>
      }
      seen.push(r.content.map((c) => c.text ?? '').join(''))
      yield done
    })()
  }) as unknown as QueryFn
}

const silentProvider: LLMProvider = {
  name: 'stub',
  chat: async () => ({ content: '', usage: { input_tokens: 0, output_tokens: 0 }, model: 'stub' }),
}

function operator(
  sessionId: string,
  executor: ToolExecutor,
  mutex: SessionMutex,
  query: QueryFn,
): ClaudeOperator {
  const entries = new Map<string, string>()
  return new ClaudeOperator({
    config: makeConfig(makeWorkspace()),
    toolExecutor: executor,
    sessionId,
    localProvider: silentProvider,
    sessions: {
      get: (k) => entries.get(k),
      set: (k, v) => void entries.set(k, v),
      delete: (k) => void entries.delete(k),
    },
    queryFn: query,
    sessionMutex: mutex,
  })
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))

describe('hosted operator: tool calls and the shared mutex', () => {
  test("a report ask lets another session's tool call run during the wait", async () => {
    const mutex = new SessionMutex()
    const broker = new ReplyBroker()
    const order: string[] = []
    let asked = false
    const executor = createToolExecutor()
    const target = parseReportTarget('xmpp:boss@example.com')
    if (!target) throw new Error('unreachable')
    executor.register(
      createReportTool({
        to: target,
        toRaw: 'xmpp:boss@example.com',
        selfName: 'juno',
        peers: [],
        outbound: new Map([
          [
            'xmpp',
            {
              send: async () => {
                asked = true
              },
            },
          ],
        ]),
        broker,
        askTimeoutMs: 5000,
      }),
    )
    executor.register({
      definition: {
        name: 'probe',
        description: 'x',
        parameters: { type: 'object', properties: {} },
      },
      execute: async () => {
        order.push('probe ran')
        return { success: true, output: 'probed' }
      },
    })

    const seenA: string[] = []
    const a = operator(
      'chat:a',
      executor,
      mutex,
      callsOnce('report', { mode: 'ask', message: 'ship it?' }, seenA),
    )
    const b = operator('task:b', executor, mutex, callsOnce('probe', {}, []))

    const runA = a.run('go').then((r) => {
      order.push('A done')
      return r
    })
    while (!asked) await tick()
    await b.run('go')
    expect(order).toEqual(['probe ran'])

    broker.tryDeliver('xmpp', 'boss@example.com', 'ship it')
    await runA
    expect(order).toEqual(['probe ran', 'A done'])
    expect(seenA[0]).toContain('ship it')
    expect(mutex.isLocked()).toBe(false)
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
    await Promise.all([
      operator('a', executor, mutex, callsOnce('write', {}, [])).run('go'),
      operator('b', executor, mutex, callsOnce('write', {}, [])).run('go'),
    ])
    expect(order).toEqual(['a start', 'a end', 'b start', 'b end'])
  })
})
