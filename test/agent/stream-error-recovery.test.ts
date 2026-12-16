import { afterEach, describe, expect, test } from 'bun:test'
import { AgentLoop } from '../../src/agent/loop'
import { LlamaCppProvider } from '../../src/providers/llamacpp'
import { makeConfig, makeExecutorWithNoop, makeWorkspace } from './helpers'

/**
 * #352: a llama-server whose unified KV runs out mid-stream sends one error event after the 200.
 * The agent loop must take the refit path, not the empty-response rule that ended in
 * "[The model returned an empty response.]".
 */

const enc = new TextEncoder()
const frame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`

let server: ReturnType<typeof Bun.serve> | undefined
afterEach(() => {
  server?.stop(true)
  server = undefined
})

/** A server whose shared KV is still full: every request overflows at decode time. */
function overflowingServer(): { url: string; requests: () => number } {
  let requests = 0
  server = Bun.serve({
    port: 0,
    fetch() {
      requests++
      const body = [
        frame({ choices: [], prompt_progress: { total: 20000, processed: 20000 } }),
        frame({
          error: { code: 500, message: 'Context size has been exceeded.', type: 'server_error' },
        }),
      ]
      return new Response(enc.encode(body.join('')), {
        headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, requests: () => requests }
}

describe('mid-stream context overflow in the agent loop', () => {
  test('takes the refit path, not the empty-response retries', async () => {
    const fake = overflowingServer()
    const agent = new AgentLoop({
      config: makeConfig(makeWorkspace()),
      toolExecutor: makeExecutorWithNoop(),
      localProvider: new LlamaCppProvider(fake.url, 'test'),
      sessionId: 'test:stream-overflow',
    })
    const outcome = await agent.run('hi').then(
      (r) => r.content,
      (e: Error) => e.message,
    )
    expect(outcome).not.toContain('[The model returned an empty response.]')
    expect(outcome).toMatch(/context size/i)
    // The request, then one refit to the server-counted prompt; no blind retries of a full KV.
    expect(fake.requests()).toBe(2)
  })
})
