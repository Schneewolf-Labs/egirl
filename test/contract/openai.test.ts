/**
 * Contract: any standard OpenAI client (the `openai` SDK, Open WebUI, SillyTavern) pointed at
 * egirl's /v1. No client file of ours to mirror: the inventory's "OpenAI-compatible" section
 * names the shape a standard client needs, and that shape is OpenAI's.
 *
 * If this fails, you are about to break every OpenAI-compatible client. Fix egirl, or bump the
 * major version and update the client.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { AgentLoop } from '../../src/agent'
import { resetSessionEvents } from '../../src/agent/session-events'
import type { StatelessAgentFactory } from '../../src/openai-compat'
import { expectFields, fakeOperator, post, readSSE, startServer } from './harness'

// A throwaway loop per request, narrating one tool call on the bus like AgentLoop does.
const factory: StatelessAgentFactory = () =>
  fakeOperator(`openai:${crypto.randomUUID()}`) as unknown as AgentLoop

const REQUEST = {
  model: 'egirl',
  messages: [
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'what did we do yesterday?' },
  ],
}

describe('OpenAI-compatible contract', () => {
  let srv: ReturnType<typeof startServer>

  beforeEach(() => {
    resetSessionEvents()
    srv = startServer({ statelessAgentFactory: factory, selfName: 'egirl' })
  })

  afterEach(() => srv.stop())

  test('GET /v1/models lists the instance as a model', async () => {
    const res = await fetch(`${srv.base}/v1/models`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { data: unknown[] }
    expect(body.data).toBeArray()
    expectFields(body.data[0], { id: 'string' })
  })

  test('non-stream: the answer is choices[0].message.content', async () => {
    const res = await post(srv.base, '/v1/chat/completions', { ...REQUEST, stream: false })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { choices: Array<{ message: unknown }> }
    expect(body.choices).toBeArray()
    expectFields(body.choices[0]?.message, { content: 'string' })
    expect((body.choices[0]?.message as { content: string }).content).toBe(
      'echo: what did we do yesterday?',
    )
  })

  test('stream: choices[0].delta.content chunks, then data: [DONE]', async () => {
    const res = await post(srv.base, '/v1/chat/completions', { ...REQUEST, stream: true })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    const { raw, data } = await readSSE(res)
    for (const block of raw) expect(block.startsWith('data: ')).toBe(true)
    expect(data.at(-1)).toBe('[DONE]')

    let content = ''
    for (const d of data.slice(0, -1)) {
      const chunk = JSON.parse(d) as { choices: Array<{ delta: Record<string, unknown> }> }
      expect(chunk.choices).toBeArray()
      const delta = chunk.choices[0]?.delta
      expect(delta).toBeObject()
      if (delta?.content !== undefined) {
        expect(delta.content).toBeString()
        content += delta.content as string
      }
    }
    expect(content).toBe('echo: what did we do yesterday?')
  })
})
