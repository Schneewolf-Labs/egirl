import { afterEach, describe, expect, test } from 'bun:test'
import { LlamaCppProvider } from '../../src/providers/llamacpp'
import { createSseLineSplitter } from '../../src/providers/sse-lines'

/**
 * A network read is not an SSE line. A `data:` line cut across two reads used to be split per
 * read and lost: a write_file whose arguments streamed AAAA/BBBB/CCCC came back as
 * `{"content":"AAAACCCC"}`, valid JSON with a hole in the file.
 */

const enc = new TextEncoder()

let server: ReturnType<typeof Bun.serve> | undefined
afterEach(() => {
  server?.stop(true)
  server = undefined
})

/** Fake llama-server that writes each piece as its own read, with a pause between them. */
function fakeServer(pieces: Uint8Array[]): string {
  server = Bun.serve({
    port: 0,
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const piece of pieces) {
            controller.enqueue(piece)
            await Bun.sleep(15) // a separate read on the client
          }
          controller.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  return `http://127.0.0.1:${server.port}`
}

const argsFrame = (args: string, eol = '\n'): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }] })}${eol}${eol}`
const headFrame = (eol = '\n'): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write_file', arguments: '' } }] } }] })}${eol}${eol}`
const endFrames = (eol = '\n'): string =>
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}${eol}${eol}data: [DONE]${eol}${eol}`
const contentFrame = (text: string, eol = '\n'): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}${eol}${eol}`

const PARTS = ['{"path":"a.txt","content":"', 'AAAA', 'BBBB', 'CCCC', '"}']

/** The write_file stream with the BBBB frame cut at `cutAt` (a fraction of its length). */
function splitToolCallStream(eol: string, cutAt: (frame: string) => number): Uint8Array[] {
  const split = argsFrame(PARTS[2] as string, eol)
  const cut = cutAt(split)
  return [
    headFrame(eol),
    argsFrame(PARTS[0] as string, eol),
    argsFrame(PARTS[1] as string, eol),
    split.slice(0, cut),
    split.slice(cut),
    argsFrame(PARTS[3] as string, eol),
    argsFrame(PARTS[4] as string, eol),
    endFrames(eol),
  ].map((s) => enc.encode(s))
}

async function writeFileArgs(pieces: Uint8Array[]): Promise<unknown> {
  const provider = new LlamaCppProvider(fakeServer(pieces), 'test')
  const res = await provider.chat({
    messages: [{ role: 'user', content: 'write it' }],
    tools: [
      {
        name: 'write_file',
        description: 'write a file',
        parameters: { type: 'object', properties: {} },
      },
    ],
  })
  return res.tool_calls?.[0]?.arguments
}

describe('an SSE line split across network reads', () => {
  test('a data line cut in half is put back together', async () => {
    const args = await writeFileArgs(splitToolCallStream('\n', (f) => Math.floor(f.length / 2)))
    expect(args).toEqual({ path: 'a.txt', content: 'AAAABBBBCCCC' })
  })

  test('\\r\\n line endings, cut mid-line', async () => {
    const args = await writeFileArgs(splitToolCallStream('\r\n', (f) => Math.floor(f.length / 2)))
    expect(args).toEqual({ path: 'a.txt', content: 'AAAABBBBCCCC' })
  })

  test('\\r\\n line endings, cut between the \\r and the \\n', async () => {
    const args = await writeFileArgs(splitToolCallStream('\r\n', (f) => f.indexOf('\r') + 1))
    expect(args).toEqual({ path: 'a.txt', content: 'AAAABBBBCCCC' })
  })

  test('a multi-byte UTF-8 character cut across reads arrives whole', async () => {
    const frame = enc.encode(contentFrame('café 😀 done'))
    // Cut inside the two bytes of é, and inside the four bytes of the emoji.
    const e = frame.indexOf(0xc3) + 1
    const emoji = frame.indexOf(0xf0) + 2
    const pieces = [
      frame.slice(0, e),
      frame.slice(e, emoji),
      frame.slice(emoji),
      enc.encode(endFrames()),
    ]
    const tokens: string[] = []
    const provider = new LlamaCppProvider(fakeServer(pieces), 'test')
    const res = await provider.chat({
      messages: [{ role: 'user', content: 'hi' }],
      onToken: (t) => void tokens.push(t),
    })
    expect(res.content).toBe('café 😀 done')
    expect(tokens.join('')).toBe('café 😀 done')
  })

  test('a last line with no trailing newline is still read', async () => {
    const pieces = [
      contentFrame('hello '),
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'world' } }] })}`,
    ]
    const provider = new LlamaCppProvider(fakeServer(pieces.map((s) => enc.encode(s))), 'test')
    const res = await provider.chat({ messages: [{ role: 'user', content: 'hi' }] })
    expect(res.content).toBe('hello world')
  })
})

describe('createSseLineSplitter', () => {
  test('hands out complete lines only, across pushes', () => {
    const s = createSseLineSplitter()
    expect(s.push('data: a')).toEqual([])
    expect(s.push('bc\n\ndata: d')).toEqual(['data: abc', ''])
    expect(s.push('ef\n')).toEqual(['data: def'])
    expect(s.end()).toEqual([])
  })

  test('\\r\\n, a lone \\r, and a \\r held back at the end of a push', () => {
    const s = createSseLineSplitter()
    expect(s.push('one\r\ntwo\rthree\r')).toEqual(['one', 'two'])
    // The held \r and this \n are one line ending, not two.
    expect(s.push('\nfour')).toEqual(['three'])
    expect(s.end()).toEqual(['four'])
  })

  test('a trailing \\r at the end of the stream ends the last line', () => {
    const s = createSseLineSplitter()
    expect(s.push('last\r')).toEqual([])
    expect(s.end()).toEqual(['last'])
  })
})
