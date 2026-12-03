/**
 * An image tool result is published to watchers (SSE, the trace journal, Stage) as a one-line
 * summary, while the model still gets the whole data URL.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { AgentLoop } from '../../src/agent/loop'
import { resetSessionEvents, type SessionEvent, subscribe } from '../../src/agent/session-events'
import type { ChatMessage, ChatResponse, LLMProvider } from '../../src/providers/types'
import { createToolExecutor } from '../../src/tools'
import { pngHeader } from '../fixtures/image-headers'
import { makeConfig, makeWorkspace, stubResponse } from './helpers'

describe('an image tool result on the session bus', () => {
  afterEach(() => resetSessionEvents())

  test('tool_done carries the summary; the model gets the data URL', async () => {
    const bytes = new Uint8Array(50_000)
    bytes.set(pngHeader(640, 480))
    const base64 = Buffer.from(bytes).toString('base64')
    const url = `data:image/png;base64,${base64}`

    const executor = createToolExecutor()
    executor.register({
      definition: {
        name: 'snap',
        description: 'returns an image',
        parameters: { type: 'object', properties: {} },
      },
      execute: async () => ({ success: true, isImage: true, output: url }),
    })

    let n = 0
    let seenByModel: ChatMessage[] = []
    const provider: LLMProvider = {
      name: 'stub',
      async chat(req): Promise<ChatResponse> {
        n++
        if (n >= 2) {
          seenByModel = req.messages
          return stubResponse({ content: 'done' })
        }
        return stubResponse({
          tool_calls: [{ id: 'c1', name: 'snap', arguments: {} }],
          finish_reason: 'tool_calls',
        })
      },
    }
    const agent = new AgentLoop({
      config: makeConfig(makeWorkspace()),
      toolExecutor: executor,
      localProvider: provider,
      sessionId: 'test:image-bus',
    })
    const events: SessionEvent[] = []
    subscribe('test:image-bus', (e) => events.push(e))

    await agent.run('look', { maxTurns: 4 })

    const done = events.find((e) => e.t === 'tool_done')
    if (done?.t !== 'tool_done') throw new Error('expected tool_done')
    expect(done.v.output).toBe('[image: PNG 640×480, 48.8 KB]')
    expect(JSON.stringify(events)).not.toContain(base64.slice(0, 40))
    expect(JSON.stringify(seenByModel)).toContain(base64)
  })
})
