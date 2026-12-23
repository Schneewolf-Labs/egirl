import { describe, expect, test } from 'bun:test'
import { SessionMutex } from '../../src/agent/session-mutex'
import { HostedSession } from '../../src/operator/hosted'
import type { Operator } from '../../src/operator/types'
import type { LLMProvider } from '../../src/providers/types'
import { ReplyBroker } from '../../src/report/broker'
import { createReportTool, parseReportTarget } from '../../src/report/tool'
import type { ToolExecutor } from '../../src/tools'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig, makeWorkspace } from '../agent/helpers'

/**
 * The hosted operator (Codex and Antigravity serve tools through HostedSession) takes the
 * shared SessionMutex per tool call. A report ask on one session lets it go for the wait, so
 * another session's tool call runs at once; ordinary tool calls stay serialized.
 */

const silentProvider: LLMProvider = {
  name: 'stub',
  chat: async () => ({ content: '', usage: { input_tokens: 0, output_tokens: 0 }, model: 'stub' }),
}

function makeSession(
  sessionId: string,
  executor: ToolExecutor,
  mutex: SessionMutex,
): HostedSession {
  const owner = { interrupt: () => false, inject: () => false } as unknown as Operator
  return new HostedSession(
    {
      config: makeConfig(makeWorkspace()),
      toolExecutor: executor,
      sessionId,
      localProvider: silentProvider,
      sessionMutex: mutex,
    },
    owner,
    'codex',
    128_000,
  )
}

function runToolOnce(
  session: HostedSession,
  name: string,
  args: Record<string, unknown>,
  seen: string[],
) {
  return session.run('go', {}, async (turn) => {
    const served = await turn.callTool(name, args)
    seen.push(served.result.output)
    return { content: 'done', turns: 1, usage: { input_tokens: 1, output_tokens: 1 } }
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
    const a = makeSession('chat:a', executor, mutex)
    const b = makeSession('task:b', executor, mutex)

    const runA = runToolOnce(a, 'report', { mode: 'ask', message: 'ship it?' }, seenA).then((r) => {
      order.push('A done')
      return r
    })
    while (!asked) await tick()
    await runToolOnce(b, 'probe', {}, [])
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
      runToolOnce(makeSession('a', executor, mutex), 'write', {}, []),
      runToolOnce(makeSession('b', executor, mutex), 'write', {}, []),
    ])
    expect(order).toEqual(['a start', 'a end', 'b start', 'b end'])
  })
})
