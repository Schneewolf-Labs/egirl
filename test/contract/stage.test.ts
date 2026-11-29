/**
 * Contract: Stage (Riko's vtuber front end), ~/Projects/stage @ cc2a656.
 * Mirrors src/egirl.ts (every egirl call), src/types.ts (the SSE frames it parses) and
 * web/core.js (contextUse, riskyTools) / web/console.js (asks cards).
 *
 * If this fails, you are about to break Stage. Fix egirl, or bump the major version and
 * update the client.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { isRunning, resetSessionEvents } from '../../src/agent/session-events'
import type { RuntimeConfig } from '../../src/config'
import { ConsoleInbox } from '../../src/report/console-channel'
import {
  expectFields,
  type Frame,
  fakeOperator,
  post,
  quietOperator,
  readFrames,
  readSSE,
  startServer,
  TOOL_CALL,
} from './harness'

// The keys web/core.js checks `=== true` to call an instance "not locked down".
const RISKY = ['browser', 'codeAgent', 'exec', 'files', 'git', 'github', 'process']

const RUN_END_FIELDS = {
  content: 'string',
  input_tokens: 'number',
  output_tokens: 'number',
  turns: 'number',
  duration_ms: 'number',
  aborted: 'boolean',
  awaiting: 'boolean',
} as const

/** Stage's exact /chat body (egirl.ts:14-17). */
const chat = (base: string, session_id: string, message = 'what did we do yesterday?') =>
  post(base, '/chat', { message, session_id, stream: true })

/** Every frame shape Stage parses (types.ts:10-34). Unknown `t` is skipped, as Stage does. */
function expectStageFrame(f: Frame): void {
  switch (f.t) {
    case 'queued':
      expect(f.v).toBeNumber()
      break
    case 'run_start':
      expectFields(f.v, { message: 'string' })
      break
    case 'inject':
    case 'reasoning':
    case 'token':
    case 'error':
      expect(f.v).toBeString()
      break
    case 'tool':
      expect(f.v).toBeArray()
      for (const c of f.v as unknown[]) expectFields(c, { name: 'string', args: 'string' })
      break
    case 'tool_done':
      expectFields(f.v, { name: 'string', success: 'boolean', args: 'string', output: 'string' })
      break
    case 'run_end':
      expectFields(f.v, RUN_END_FIELDS)
      break
  }
}

describe('Stage contract', () => {
  let srv: ReturnType<typeof startServer>
  const inbox = new ConsoleInbox('riko')
  const delivered: string[] = []

  beforeEach(() => {
    resetSessionEvents()
    delivered.length = 0
    srv = startServer({
      agentFactory: (id) => fakeOperator(id, { hold: id === 'stage:held' }),
      consoleInbox: inbox,
      replyBroker: {
        tryDeliver: (_channel, _target, message) => {
          delivered.push(message)
          return true
        },
      },
      config: {
        source: {},
        workspace: { path: '/w' },
        local: { model: 'qwen3', endpoint: 'http://x', contextLength: 32768 },
        // Typed as egirl's own: renaming a key Stage checks fails typecheck here first.
        tools: {
          files: true,
          exec: false,
          calculate: true,
          runCode: false,
          process: false,
          git: true,
          memory: true,
          browser: false,
          github: false,
          tasks: false,
          codeAgent: true,
          peers: true,
          consult: true,
          consultFiles: true,
          webResearch: true,
          webResearchPrivate: true,
          webSearch: true,
          screenshot: 'auto',
          sessionSearch: true,
          skillManage: true,
        } satisfies RuntimeConfig['tools'],
        channels: {},
        skills: { dirs: [] },
        thinking: { level: 'low' },
        peers: [{ name: 'juno', url: 'http://juno' }],
        mcp: { servers: [{ name: 'witchgrid', url: 'http://cp/mcp' }] },
        permissionSupervisor: { mode: 'off', defaultAction: 'deny' },
      } as unknown as RuntimeConfig,
    })
  })

  afterEach(() => srv.stop())

  test('POST /chat streams data: frames, one JSON object each', async () => {
    const res = await chat(srv.base, 'stage:fmt')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const { raw } = await readSSE(res)
    expect(raw.length).toBeGreaterThan(0)
    for (const block of raw) {
      expect(block.startsWith('data: ')).toBe(true)
      const frame = JSON.parse(block.slice('data: '.length)) as Frame
      expect(frame.t).toBeString()
      expect('v' in frame).toBe(true)
    }
  })

  test('a turn with one tool call: run_start … tool, tool_done … run_end, run_end last', async () => {
    const frames = await readFrames(await chat(srv.base, 'stage:turn'))
    for (const f of frames) expectStageFrame(f)
    const types = frames.map((f) => f.t)
    expect(types[0]).toBe('run_start')
    expect(types.at(-1)).toBe('run_end')
    const tool = types.indexOf('tool')
    expect(tool).toBeGreaterThan(0)
    expect(types.indexOf('tool_done')).toBeGreaterThan(tool)
    expect(types).toContain('reasoning')
    expect(types).toContain('token')
    expect(types).toContain('turn')
    expect(frames[tool]?.v).toEqual([TOOL_CALL])
    const end = frames.at(-1)?.v as Record<string, unknown>
    expectFields(end, RUN_END_FIELDS)
    expect(end.content).toBe('echo: what did we do yesterday?')
  })

  test('run_end carries every field Stage reads when the API synthesizes it', async () => {
    srv.stop()
    srv = startServer({ agentFactory: (id) => quietOperator(id) })
    const frames = await readFrames(await chat(srv.base, 'stage:quiet'))
    expect(frames.at(-1)?.t).toBe('run_end')
    expectFields(frames.at(-1)?.v, RUN_END_FIELDS)
  })

  test('a second /chat on a busy session gets queued first; interrupt aborts the first', async () => {
    const first = await chat(srv.base, 'stage:held', 'one')
    const second = await chat(srv.base, 'stage:held', 'two')
    while (!isRunning('stage:held')) await Bun.sleep(5)

    // Stage's exact interrupt body (egirl.ts:44-49).
    const res = await post(srv.base, `/sessions/${encodeURIComponent('stage:held')}/interrupt`, {
      action: 'abort',
    })
    expect(res.status).toBe(200)
    expectFields(await res.json(), { delivered: 'boolean' })

    const a = await readFrames(first)
    expect(a.at(-1)?.t).toBe('run_end')
    expect((a.at(-1)?.v as { aborted: boolean }).aborted).toBe(true)

    const b = await readFrames(second)
    for (const f of b) expectStageFrame(f)
    expect(b[0]).toEqual({ t: 'queued', v: 1 })
    expect(b[1]?.t).toBe('run_start')
    expect(b.at(-1)?.t).toBe('run_end')
  })

  test('POST /sessions/:id/interrupt on an idle session: delivered is false', async () => {
    const res = await post(srv.base, '/sessions/stage%3Aidle/interrupt', { action: 'abort' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expectFields(body, { delivered: 'boolean' })
    expect(body.delivered).toBe(false)
  })

  test('POST /sessions/:id/compact returns before and after message counts', async () => {
    await (await post(srv.base, '/chat', { message: 'hi', session_id: 'stage:c' })).json()
    const res = await post(srv.base, '/sessions/stage%3Ac/compact', {})
    expect(res.status).toBe(200)
    expectFields(await res.json(), {
      ok: 'boolean',
      messages_before: 'number',
      messages_after: 'number',
      dropped: 'number',
    })
  })

  test('POST /sessions/:id/thinking accepts every level Stage sends', async () => {
    for (const level of ['off', 'low', 'medium', 'high']) {
      const res = await post(srv.base, '/sessions/stage%3At/thinking', { level })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true, level })
    }
  })

  test('DELETE /sessions/:id answers 200', async () => {
    const res = await fetch(`${srv.base}/sessions/stage%3Ad`, { method: 'DELETE' })
    expect(res.status).toBe(200)
  })

  test('GET /asks, then reply and dismiss with the bodies Stage sends', async () => {
    await inbox.send('console:nick', 'ship it?')
    await inbox.notice('console:nick', 'nightly done')
    const res = await fetch(`${srv.base}/asks`)
    expect(res.status).toBe(200)
    const { asks } = (await res.json()) as { asks: unknown[] }
    expect(asks).toBeArray()
    expect(asks.length).toBe(2)
    for (const a of asks) {
      expectFields(a, { id: 'string', from: 'string', question: 'string', kind: 'string' })
    }
    const [ask, notice] = asks as Array<{ id: string }>

    const reply = await post(srv.base, `/asks/${ask?.id}/reply`, { reply: 'yes' })
    expect(reply.status).toBe(200)
    expectFields(await reply.json(), { delivered: 'boolean' })
    expect(delivered).toEqual(['yes'])

    const dismiss = await post(srv.base, `/asks/${notice?.id}/dismiss`, {})
    expect(dismiss.status).toBe(200)
    expectFields(await dismiss.json(), { ok: 'boolean' })
  })

  test('POST /asks/:id/reply to a gone ask: an error body Stage can show', async () => {
    const res = await post(srv.base, '/asks/nope/reply', { reply: 'yes' })
    expect(res.status).toBe(404)
    expectFields(await res.json(), { error: 'string' })
  })

  test('GET /info has the Brain panel fields and the tools keys Stage checks', async () => {
    const res = await fetch(`${srv.base}/info`)
    expect(res.status).toBe(200)
    const info = (await res.json()) as Record<string, unknown>
    expectFields(info, {
      name: 'string',
      model: 'string',
      contextLength: 'number',
      thinking: 'string',
      peers: 'number',
      mcp: 'array',
      tools: 'object',
    })
    for (const m of info.mcp as unknown[]) expect(m).toBeString()
    const tools = info.tools as Record<string, unknown>
    for (const k of RISKY)
      expect({ key: k, type: typeof tools[k] }).toEqual({ key: k, type: 'boolean' })
  })

  test('GET /sessions/:id/context has what contextUse reads', async () => {
    const res = await fetch(`${srv.base}/sessions/stage%3Actx/context`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expectFields(body, { context_length: 'number', utilization: 'number', available: 'number' })
    expect(body.utilization as number).toBeGreaterThanOrEqual(0)
    expect(body.utilization as number).toBeLessThanOrEqual(1)
    // null when the session follows config; the level once Stage has set one.
    expect(body.thinking).toBeNull()
    await post(srv.base, '/sessions/stage%3Actx/thinking', { level: 'high' })
    const after = (await (await fetch(`${srv.base}/sessions/stage%3Actx/context`)).json()) as {
      thinking: unknown
    }
    expect(after.thinking).toBe('high')
  })
})
