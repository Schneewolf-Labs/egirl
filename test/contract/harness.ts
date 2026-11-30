/**
 * Shared fakes for the client contract tests: an operator that narrates a turn on the session
 * bus the way the real one does, an agent that narrates nothing (so the API has to synthesize
 * run_end itself), a server on a free port, and an SSE reader.
 */

import { expect } from 'bun:test'
import type { AgentContext } from '../../src/agent/context'
import { endRun, publish, startRun } from '../../src/agent/session-events'
import type { AgentResponse } from '../../src/agent/types'
import { type APIConfig, type APIDeps, startAPIServer } from '../../src/api'
import type { Operator } from '../../src/operator/types'
import type { ChatMessage, ThinkingConfig } from '../../src/providers/types'

export const TOOL_CALL = { name: 'memory_search', args: '{"query":"yesterday"}' }

/**
 * One turn with one tool call: run_start, reasoning, a preamble, the tool and its result, the
 * answer, run_end. With `hold`, the first run waits after run_start until interrupted, so a
 * test can queue behind it or abort it. With `gate`, every run waits after run_start until the
 * gate resolves, then finishes normally, so a test can attach to a run in progress.
 */
export function fakeOperator(
  sessionId: string,
  opts: { hold?: boolean; gate?: Promise<void> } = {},
): Operator {
  const messages: ChatMessage[] = []
  let thinking: ThinkingConfig['level'] | undefined
  let release: (() => void) | undefined
  let running = false
  let aborted = false
  let held = false

  const op: Operator = {
    async run(message: string): Promise<AgentResponse> {
      running = true
      aborted = false
      startRun(sessionId, op, message)
      if (opts.hold && !held) {
        held = true
        await new Promise<void>((r) => (release = r))
      }
      if (opts.gate) await opts.gate
      publish(sessionId, { t: 'reasoning', v: 'they want yesterday' })
      publish(sessionId, { t: 'token', v: 'Let me check.' })
      publish(sessionId, { t: 'tool', v: [TOOL_CALL] })
      publish(sessionId, {
        t: 'tool_done',
        v: { ...TOOL_CALL, success: true, output: 'heartbeat parser' },
      })
      publish(sessionId, {
        t: 'turn',
        v: {
          model: 'fake',
          input_tokens: 10,
          output_tokens: 5,
          duration_ms: 3,
          content: 'Let me check.',
          thinking: 'they want yesterday',
          tool_calls: JSON.stringify([TOOL_CALL]),
        },
      })
      const content = `echo: ${message}`
      publish(sessionId, { t: 'token', v: content })
      messages.push({ role: 'user', content: message }, { role: 'assistant', content })
      running = false
      endRun(sessionId, {
        t: 'run_end',
        v: {
          content,
          input_tokens: 20,
          output_tokens: 9,
          turns: 2,
          duration_ms: 7,
          aborted,
          awaiting: false,
        },
      })
      return {
        content,
        provider: 'fake',
        usage: { input_tokens: 20, output_tokens: 9 },
        turns: 2,
        aborted,
      }
    },
    interrupt() {
      if (!running) return false
      aborted = true
      release?.()
      return true
    },
    inject(message: string) {
      if (!running) return false
      publish(sessionId, { t: 'inject', v: message })
      return true
    },
    isRunning: () => running,
    setThinking(level) {
      thinking = level
    },
    getThinking: () =>
      thinking ? { level: thinking, source: 'session' } : { level: 'medium', source: 'config' },
    getContext: () => ({ sessionId, systemPrompt: 'fake', messages }) as unknown as AgentContext,
    async contextStatus() {
      return {
        sessionId,
        contextLength: 32768,
        systemPromptTokens: 100,
        messageCount: messages.length,
        messageTokens: 50,
        summaryTokens: 0,
        totalUsed: 150,
        available: 32618,
        utilization: 150 / 32768,
        hasSummary: false,
      }
    },
    clearContext() {
      messages.length = 0
    },
    resetSession() {
      messages.length = 0
    },
    async compactNow() {
      const before = messages.length
      messages.splice(0, Math.max(0, before - 1))
      return { messagesBefore: before, messagesAfter: messages.length }
    },
  }
  return op
}

/** An agent that never publishes on the bus: the API synthesizes run_end from its return value. */
export function quietOperator(sessionId: string): Operator {
  const op = fakeOperator(sessionId)
  return {
    ...op,
    async run(message: string): Promise<AgentResponse> {
      return {
        content: `echo: ${message}`,
        provider: 'fake',
        usage: { input_tokens: 4, output_tokens: 2 },
        turns: 1,
      }
    },
  }
}

export function startServer(
  deps: Partial<APIDeps> = {},
  config: Partial<APIConfig> = {},
): {
  base: string
  /** Resolves once the server has stopped and in-flight handlers are done with any store. */
  stop: () => Promise<void>
} {
  const server = startAPIServer(
    { host: '127.0.0.1', port: 0, ...config },
    { agentFactory: (id) => fakeOperator(id), agents: new Map(), ...deps },
  )
  return { base: `http://127.0.0.1:${server.port}`, stop: () => Promise.resolve(server.stop(true)) }
}

export function post(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

export interface Frame {
  t: string
  v: unknown
}

/**
 * Read a whole SSE body the way the clients do: split on blank lines, keep each block's
 * `data:` line, ignore comment lines. `raw` is every non-comment block, for asserting the wire
 * format. A block's `id:` line (the events route's resume id) is skipped here; see `sseBlock`.
 */
export async function readSSE(res: Response): Promise<{ raw: string[]; data: string[] }> {
  const text = await res.text()
  const blocks = text.split('\n\n').filter((b) => b !== '')
  const raw = blocks.filter((b) => !b.startsWith(':'))
  const data = raw.map((b) => sseBlock(b).data).filter((d): d is string => d !== undefined)
  return { raw, data }
}

/** One SSE block's `id:` and `data:` values, as an EventSource reads them. */
export function sseBlock(block: string): { id?: string; data?: string } {
  const out: { id?: string; data?: string } = {}
  for (const line of block.split('\n')) {
    if (line.startsWith('id: ')) out.id = line.slice('id: '.length)
    if (line.startsWith('data: ')) out.data = line.slice('data: '.length)
  }
  return out
}

export async function readFrames(res: Response): Promise<Frame[]> {
  return (await readSSE(res)).data.map((d) => JSON.parse(d) as Frame)
}

type Kind = 'string' | 'number' | 'boolean' | 'array' | 'object'

/** Assert each named field is present with the given type. Nothing about other fields. */
export function expectFields(obj: unknown, fields: Record<string, Kind>): void {
  expect(obj).toBeObject()
  const rec = obj as Record<string, unknown>
  for (const [key, kind] of Object.entries(fields)) {
    const value = rec[key]
    const actual = Array.isArray(value)
      ? 'array'
      : value === null
        ? 'null'
        : (typeof value as string)
    expect({ field: key, type: actual }).toEqual({ field: key, type: kind })
  }
}
