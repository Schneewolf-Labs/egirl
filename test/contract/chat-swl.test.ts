/**
 * Contract: chat-swl (the web backend in front of Luna, chat.swl.ai), ~/Projects/chat-swl @
 * 0561982. Mirrors server/egirl.ts: the frames it parses (5-12), its /chat call (60-63) and its
 * history load (82).
 *
 * If this fails, you are about to break chat-swl. Fix egirl, or bump the major version and
 * update the client.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { isRunning, resetSessionEvents } from '../../src/agent/session-events'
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

/** chat-swl's exact /chat body. */
const chat = (base: string, session_id: string, message = 'hello luna') =>
  post(base, '/chat', { message, session_id, stream: true })

/** The frames chat-swl acts on; any other `t` it skips, as the client does. */
function expectSwlFrame(f: Frame): void {
  switch (f.t) {
    case 'queued':
      expect(f.v).toBeNumber()
      break
    case 'reasoning':
    case 'token':
    case 'error':
      expect(f.v).toBeString()
      break
    case 'tool':
      expect(f.v).toBeArray()
      for (const c of f.v as unknown[]) expectFields(c, { name: 'string', args: 'string' })
      break
    case 'run_end':
      expectFields(f.v, { content: 'string', aborted: 'boolean' })
      break
  }
}

describe('chat-swl contract', () => {
  let srv: ReturnType<typeof startServer>

  beforeEach(() => {
    resetSessionEvents()
    srv = startServer({ agentFactory: (id) => fakeOperator(id, { hold: id === 'web:held' }) })
  })

  afterEach(() => srv.stop())

  test('POST /chat is an event stream of `data: {t, v}` frames', async () => {
    const res = await chat(srv.base, 'web:fmt')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const { raw } = await readSSE(res)
    for (const block of raw) {
      expect(block.startsWith('data: ')).toBe(true)
      const frame = JSON.parse(block.slice('data: '.length)) as Frame
      expect(frame.t).toBeString()
      expect('v' in frame).toBe(true)
    }
  })

  test('a turn with one tool call ends with run_end carrying content and aborted', async () => {
    const frames = await readFrames(await chat(srv.base, 'web:turn'))
    for (const f of frames) expectSwlFrame(f)
    const types = frames.map((f) => f.t)
    expect(types).toContain('reasoning')
    expect(types).toContain('token')
    expect(frames.find((f) => f.t === 'tool')?.v).toEqual([TOOL_CALL])
    expect(types.indexOf('tool')).toBeLessThan(types.indexOf('run_end'))
    expect(types.at(-1)).toBe('run_end')
    const end = frames.at(-1)?.v as { content: string; aborted: boolean }
    expect(end.content).toBe('echo: hello luna')
    expect(end.aborted).toBe(false)
  })

  test('run_end has content and aborted when the API synthesizes it', async () => {
    srv.stop()
    srv = startServer({ agentFactory: (id) => quietOperator(id) })
    const frames = await readFrames(await chat(srv.base, 'web:quiet'))
    expect(frames.at(-1)?.t).toBe('run_end')
    expectFields(frames.at(-1)?.v, { content: 'string', aborted: 'boolean' })
  })

  test('a message sent while a turn runs streams `queued` first', async () => {
    const first = await chat(srv.base, 'web:held', 'one')
    const second = await chat(srv.base, 'web:held', 'two')
    while (!isRunning('web:held')) await Bun.sleep(5)
    await post(srv.base, '/sessions/web%3Aheld/interrupt', { action: 'abort' })
    await first.text()
    const frames = await readFrames(second)
    for (const f of frames) expectSwlFrame(f)
    expect(frames[0]).toEqual({ t: 'queued', v: 1 })
    expect(frames.at(-1)?.t).toBe('run_end')
  })

  test('a run that throws ends the stream with an error frame', async () => {
    srv.stop()
    srv = startServer({
      agentFactory: (id) => ({
        ...quietOperator(id),
        run: async () => {
          throw new Error('model unreachable')
        },
      }),
    })
    const frames = await readFrames(await chat(srv.base, 'web:err'))
    expect(frames.at(-1)).toEqual({ t: 'error', v: 'model unreachable' })
  })

  test('POST /chat with a blank message is non-2xx', async () => {
    const res = await post(srv.base, '/chat', { message: ' ', session_id: 'web:x', stream: true })
    expect(res.ok).toBe(false)
  })

  test('GET /sessions/:id after a turn: messages with string role and content', async () => {
    await (await chat(srv.base, 'web:hist')).text()
    const res = await fetch(`${srv.base}/sessions/${encodeURIComponent('web:hist')}`)
    expect(res.status).toBe(200)
    const { messages } = (await res.json()) as { messages: unknown[] }
    expect(messages).toBeArray()
    expect(messages.length).toBe(2)
    for (const m of messages) expectFields(m, { role: 'string', content: 'string' })
    expect((messages as Array<{ role: string }>).map((m) => m.role)).toEqual(['user', 'assistant'])
  })

  test('GET /sessions/:id for an unknown session is 404, which chat-swl reads as empty', async () => {
    const res = await fetch(`${srv.base}/sessions/web%3Anever`)
    expect(res.status).toBe(404)
  })
})
