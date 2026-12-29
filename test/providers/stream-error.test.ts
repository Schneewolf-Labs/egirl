import { afterEach, describe, expect, test } from 'bun:test'
import { LlamaCppProvider } from '../../src/providers/llamacpp'
import { parseStreamErrorLine, streamErrorToException } from '../../src/providers/stream-error'
import { ContextSizeError } from '../../src/providers/types'

/**
 * An error llama-server sends after the 200 (#352). A unified KV shared by two slots runs out
 * at decode time, the server writes one error event and ends the stream. It used to be dropped,
 * the reply came back with no tokens, and the agent loop posted "[The model returned an empty
 * response.]" after two pointless retries.
 */

const enc = new TextEncoder()

let server: ReturnType<typeof Bun.serve> | undefined
afterEach(() => {
  server?.stop(true)
  server = undefined
})

/** Fake llama-server streaming each piece as its own read. */
function fakeServer(pieces: string[]): string {
  server = Bun.serve({
    port: 0,
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const piece of pieces) {
            controller.enqueue(enc.encode(piece))
            await Bun.sleep(5)
          }
          controller.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  return `http://127.0.0.1:${server.port}`
}

const frame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`
const progress = (total: number): string =>
  frame({ choices: [], prompt_progress: { total, processed: total, cache: 0, time_ms: 10 } })
const content = (text: string): string => frame({ choices: [{ delta: { content: text } }] })
/** What current llama-server writes for a decode-time overflow (format_oai_sse of {error}). */
const decodeOverflow = frame({
  error: { code: 500, message: 'Context size has been exceeded.', type: 'server_error' },
})

async function chat(pieces: string[]) {
  const provider = new LlamaCppProvider(fakeServer(pieces), 'test')
  return provider.chat({ messages: [{ role: 'user', content: 'hi' }] })
}

describe('a mid-stream server error', () => {
  test('a data-JSON context overflow is a ContextSizeError sized to the prompt', async () => {
    const err = await chat([progress(48000), content('Hel'), decodeOverflow]).catch((e) => e)
    expect(err).toBeInstanceOf(ContextSizeError)
    expect(err.promptTokens).toBe(48000)
    expect(err.contextSize).toBe(48000)
  })

  test('an exceed_context_size_error with numbers uses them', async () => {
    const err = await chat([
      progress(10),
      frame({
        error: {
          code: 400,
          message: 'too long',
          type: 'exceed_context_size_error',
          n_prompt_tokens: 70000,
          n_ctx: 65536,
        },
      }),
    ]).catch((e) => e)
    expect(err).toBeInstanceOf(ContextSizeError)
    expect(err.promptTokens).toBe(70000)
    expect(err.contextSize).toBe(65536)
  })

  test('an `error:` SSE field line (older builds) is raised, split across reads', async () => {
    const line = `error: ${JSON.stringify({ code: 500, message: 'Context size has been exceeded.', type: 'server_error' })}\n\n`
    const cut = Math.floor(line.length / 2)
    const err = await chat([progress(30000), line.slice(0, cut), line.slice(cut)]).catch((e) => e)
    expect(err).toBeInstanceOf(ContextSizeError)
    expect(err.contextSize).toBe(30000)
  })

  test('a non-context error reports the stream code without publishing server text', async () => {
    const err = await chat([
      progress(100),
      frame({ error: { code: 500, message: 'Compute error.', type: 'server_error' } }),
    ]).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(ContextSizeError)
    expect(err.message).toContain('stream code 500')
    expect(err.message).not.toContain('HTTP 500')
    expect(err.message).not.toContain('Compute error.')
    expect(err.originalError().message).toContain('Compute error.')
  })

  test('an overflow with no known prompt size stays a plain error with the server text', async () => {
    const err = await chat([content('x'), decodeOverflow]).catch((e) => e)
    expect(err).not.toBeInstanceOf(ContextSizeError)
    expect(err.message).toContain('Context size has been exceeded.')
  })

  test('a normal stream is unaffected', async () => {
    const res = await chat([
      progress(20),
      content('hello '),
      content('world'),
      frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
      frame({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 2 } }),
      'data: [DONE]\n\n',
    ])
    expect(res.content).toBe('hello world')
    expect(res.usage.output_tokens).toBe(2)
  })
})

describe('parseStreamErrorLine', () => {
  test('a string error and a bare error field are read; ordinary chunks are not errors', () => {
    expect(parseStreamErrorLine('data: {"error":"boom"}')).toEqual({ message: 'boom' })
    expect(parseStreamErrorLine('error: not json')).toEqual({ message: 'not json' })
    expect(parseStreamErrorLine(content('hi').trim())).toBeUndefined()
    expect(parseStreamErrorLine('data: [DONE]')).toBeUndefined()
    expect(parseStreamErrorLine('data: {"error":null}')).toBeUndefined()
  })

  test('the "Prompt (N tokens) exceeds context size (M tokens)" text is a ContextSizeError', () => {
    const err = streamErrorToException(
      { message: 'Prompt (9000 tokens) exceeds context size (8192 tokens)' },
      0,
    )
    expect(err).toBeInstanceOf(ContextSizeError)
    expect((err as ContextSizeError).contextSize).toBe(8192)
  })
})
