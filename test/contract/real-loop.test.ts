/**
 * Contract: the frames the REAL agent loop (src/agent/loop.ts) puts on the wire through POST
 * /chat, read the way Stage (~/Projects/stage @ cc2a656, src/types.ts:10-34) and chat-swl
 * (~/Projects/chat-swl @ 0561982, server/egirl.ts:5-12) read them. The other contract files
 * drive a fake operator that publishes on the bus itself, so they check the API's transport;
 * this one checks what egirl's own producer emits. Only the LLM provider is faked.
 *
 * If this fails, you are about to break Stage and chat-swl. Fix egirl, or bump the major
 * version and update the clients.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createAgentLoop } from '../../src/agent/loop'
import { resetSessionEvents } from '../../src/agent/session-events'
import type { RuntimeConfig } from '../../src/config'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { calculateTool } from '../../src/tools/builtin'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig, makeWorkspace, stubResponse } from '../agent/helpers'
import { expectFields, type Frame, post, readFrames, startServer } from './harness'

const CALC_ARGS = { expression: '6 * 7' }

const RUN_END_FIELDS = {
  content: 'string',
  input_tokens: 'number',
  output_tokens: 'number',
  turns: 'number',
  duration_ms: 'number',
  aborted: 'boolean',
  awaiting: 'boolean',
} as const

/**
 * Turn one: think, say a preamble, call calculate. Turn two: think, answer. With `gate`, the
 * first chat call waits for it, so a second request can queue behind the run.
 */
function toolThenAnswer(gate?: Promise<void>): LLMProvider {
  let calls = 0
  return {
    name: 'stub',
    async chat(req: ChatRequest): Promise<ChatResponse> {
      calls++
      if (calls === 1 && gate) await gate
      const hasToolResult = req.messages.some((m) => m.role === 'tool')
      if (!hasToolResult) {
        req.onThinkingToken?.('they want a product')
        req.onToken?.('Let me work it out.')
        return stubResponse({
          content: 'Let me work it out.',
          tool_calls: [{ id: 'c1', name: 'calculate', arguments: CALC_ARGS }],
          finish_reason: 'tool_calls',
        })
      }
      req.onThinkingToken?.('the tool said 42')
      req.onToken?.('It is 42.')
      return stubResponse({ content: 'It is 42.' })
    },
  }
}

function realLoopServer(
  provider: LLMProvider,
  configure: (config: RuntimeConfig) => void = () => {},
): ReturnType<typeof startServer> {
  const config = makeConfig(makeWorkspace())
  configure(config)
  const toolExecutor = createToolExecutor()
  toolExecutor.register(calculateTool)
  return startServer({
    agentFactory: (sessionId) =>
      createAgentLoop({ config, toolExecutor, localProvider: provider, sessionId }),
  })
}

/** Both clients' exact /chat body. */
const chat = (base: string, session_id: string, message = 'what is 6 times 7?') =>
  post(base, '/chat', { message, session_id, stream: true })

function only(frames: Frame[], t: string): Frame {
  const hits = frames.filter((f) => f.t === t)
  expect({ t, count: hits.length }).toEqual({ t, count: 1 })
  return hits[0] as Frame
}

describe('real AgentLoop through POST /chat stream', () => {
  let srv: ReturnType<typeof startServer> | undefined

  beforeEach(() => resetSessionEvents())
  afterEach(() => srv?.stop())

  test('a tool-call turn emits every frame both clients read, with their field types', async () => {
    srv = realLoopServer(toolThenAnswer())
    const res = await chat(srv.base, 'real:tool')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const frames = await readFrames(res)
    const kinds = frames.map((f) => f.t)

    // Stage: run_start first. Both: run_end last (Stage stops reading there).
    expect(kinds[0]).toBe('run_start')
    expect(kinds[kinds.length - 1]).toBe('run_end')
    expect(kinds).not.toContain('error')

    // Stage: run_start {message}
    expectFields(only(frames, 'run_start').v, { message: 'string' })

    // Both: reasoning and token are strings, and the answer streams as tokens.
    const reasoning = frames.filter((f) => f.t === 'reasoning')
    expect(reasoning.length).toBeGreaterThan(0)
    for (const f of reasoning) expect(f.v).toBeString()
    const tokens = frames.filter((f) => f.t === 'token')
    expect(tokens.length).toBeGreaterThan(0)
    for (const f of tokens) expect(f.v).toBeString()
    expect(tokens.map((f) => f.v).join('')).toContain('It is 42.')

    // Both: tool [{name, args}], args a JSON string.
    const tool = only(frames, 'tool')
    expect(tool.v).toBeArray()
    const calls = tool.v as unknown[]
    expect(calls.length).toBe(1)
    expectFields(calls[0], { name: 'string', args: 'string' })
    const call = calls[0] as { name: string; args: string }
    expect(call.name).toBe('calculate')
    expect(JSON.parse(call.args)).toEqual(CALC_ARGS)

    // Stage: tool_done {name, success, args, output}, after the tool frame.
    const done = only(frames, 'tool_done')
    expectFields(done.v, { name: 'string', success: 'boolean', args: 'string', output: 'string' })
    const doneV = done.v as { name: string; success: boolean; output: string }
    expect(doneV.name).toBe('calculate')
    expect(doneV.success).toBe(true)
    expect(doneV.output).toContain('42')
    expect(kinds.indexOf('tool')).toBeLessThan(kinds.indexOf('tool_done'))

    // chat-swl reads {content, aborted}; Stage the full set.
    const end = only(frames, 'run_end')
    expectFields(end.v, RUN_END_FIELDS)
    const endV = end.v as { content: string; aborted: boolean; awaiting: boolean; turns: number }
    expect(endV.content).toBe('It is 42.')
    expect(endV.aborted).toBe(false)
    expect(endV.awaiting).toBe(false)
    expect(endV.turns).toBe(2)
  })

  test('a request behind a running turn gets queued {number}, then its own run', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    srv = realLoopServer(toolThenAnswer(gate))
    const first = await chat(srv.base, 'real:queue')
    const second = await chat(srv.base, 'real:queue', 'and 6 times 8?')
    release()
    const [a, b] = await Promise.all([readFrames(first), readFrames(second)])

    expect(a.map((f) => f.t)).not.toContain('queued')
    expect(b[0]?.t).toBe('queued')
    expect(b[0]?.v).toBeNumber()
    // The queued request relays its own run only, not the one it waited behind.
    expect(only(b, 'run_start').v).toEqual({ message: 'and 6 times 8?' })
    expectFields(only(a, 'run_end').v, RUN_END_FIELDS)
    expectFields(only(b, 'run_end').v, RUN_END_FIELDS)
  })

  test('a provider failure ends the stream with error {string} and no run_end', async () => {
    srv = realLoopServer({
      name: 'stub',
      async chat(): Promise<ChatResponse> {
        // Non-retryable, so the loop fails fast instead of backing off for 3s.
        throw new Error('billing: insufficient funds')
      },
    })
    const frames = await readFrames(await chat(srv.base, 'real:error'))
    const kinds = frames.map((f) => f.t)
    expect(kinds[kinds.length - 1]).toBe('error')
    expect(kinds).not.toContain('run_end')
    const error = only(frames, 'error')
    expect(error.v).toBeString()
    expect(error.v as string).toContain('insufficient funds')
  })

  test('with turn timestamps on, the model sees the stamp; run_start and history read as typed', async () => {
    let seen = ''
    srv = realLoopServer(
      {
        name: 'stub',
        async chat(req: ChatRequest): Promise<ChatResponse> {
          seen = String(req.messages.find((m) => m.role === 'user')?.content ?? '')
          return stubResponse({ content: 'hi' })
        },
      },
      (config) => {
        config.conversation.turnTimestamps = true
      },
    )
    const frames = await readFrames(await chat(srv.base, 'real:stamp', 'hello luna'))
    expect(seen).toMatch(
      /^\[(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+\] hello luna$/,
    )
    // Stage reads run_start {message}; chat-swl reads messages[].content from GET /sessions/:id.
    expect(only(frames, 'run_start').v).toEqual({ message: 'hello luna' })
    const res = await fetch(`${srv.base}/sessions/${encodeURIComponent('real:stamp')}`)
    const { messages } = (await res.json()) as {
      messages: Array<{ role: string; content: string }>
    }
    expect(messages).toEqual([
      { role: 'user', content: 'hello luna' },
      { role: 'assistant', content: 'hi' },
    ])
  })
})
