import { afterEach, describe, expect, test } from 'bun:test'
import { LlamaCppProvider } from '../../src/providers/llamacpp'
import {
  createToolInputReporter,
  partialArgPath,
  partialCallName,
} from '../../src/providers/tool-input-progress'
import type { ToolInputProgress } from '../../src/providers/types'

/**
 * A large write_file is minutes of argument tokens nobody sees. The provider reports how far
 * along the call is (tool, path, size), throttled, so the CLI and Discord can show it instead
 * of looking frozen.
 */

const enc = new TextEncoder()
const frame = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`

let server: ReturnType<typeof Bun.serve> | undefined
afterEach(() => {
  server?.stop(true)
  server = undefined
})

/** Fake llama-server: each entry is written as one read, `gapMs` apart. */
function fakeServer(frames: string[], gapMs: number): string {
  server = Bun.serve({
    port: 0,
    fetch() {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          for (const f of frames) {
            controller.enqueue(enc.encode(f))
            if (gapMs > 0) await Bun.sleep(gapMs)
          }
          controller.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  return `http://127.0.0.1:${server.port}`
}

const TOOLS = [
  {
    name: 'write_file',
    description: 'write a file',
    parameters: { type: 'object', properties: {} },
  },
]
const CHUNK = 'x'.repeat(200)
const END = [frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }), 'data: [DONE]\n\n']

async function run(frames: string[], gapMs: number): Promise<ToolInputProgress[]> {
  const seen: ToolInputProgress[] = []
  const provider = new LlamaCppProvider(fakeServer(frames, gapMs), 'test')
  await provider.chat({
    messages: [{ role: 'user', content: 'write it' }],
    tools: TOOLS,
    onToolInputProgress: (p) => void seen.push(p),
  })
  return seen
}

const argDelta = (args: string, head = false) =>
  frame({
    choices: [
      {
        delta: {
          tool_calls: [
            head
              ? { index: 0, id: 'c1', function: { name: 'write_file', arguments: args } }
              : { index: 0, function: { arguments: args } },
          ],
        },
      },
    ],
  })

describe('tool-call argument progress from the provider', () => {
  test('delta.tool_calls: name, path once complete, growing size, throttled', async () => {
    const frames = [
      argDelta('{"path":"src/f', true),
      argDelta('oo.ts","content":"'),
      ...Array.from({ length: 12 }, () => argDelta(CHUNK)),
      argDelta('"}'),
      ...END,
    ]
    const started = Date.now()
    const seen = await run(frames, 60)
    const elapsed = Date.now() - started

    expect(seen.length).toBeGreaterThanOrEqual(2)
    // About four a second at most, whatever the token rate.
    expect(seen.length).toBeLessThanOrEqual(Math.ceil(elapsed / 250) + 1)
    expect(seen.every((p) => p.name === 'write_file')).toBe(true)
    // The half-streamed path was never shown as a different file.
    expect(seen.every((p) => p.path === undefined || p.path === 'src/foo.ts')).toBe(true)
    expect(seen.at(-1)?.path).toBe('src/foo.ts')
    const sizes = seen.map((p) => p.chars)
    expect([...sizes].sort((a, b) => a - b)).toEqual(sizes)
    expect(sizes.at(-1)).toBeGreaterThan(1000)
  })

  test('a burst of fragments is one update, not one per fragment', async () => {
    const frames = [
      argDelta('{"path":"a.txt","content":"', true),
      ...Array.from({ length: 50 }, () => argDelta(CHUNK)),
      argDelta('"}'),
      ...END,
    ]
    const seen = await run([frames.join('')], 0)
    expect(seen.length).toBe(1)
  })

  test('a call written as <tool_call> text, which is swallowed from the reply', async () => {
    const tokens: string[] = []
    const seen: ToolInputProgress[] = []
    const content = (text: string) => frame({ choices: [{ delta: { content: text } }] })
    const frames = [
      content('Writing it now.'),
      content('<tool_call>\n{"name": "write_file", '),
      content('"arguments": {"path": "src/bar.ts", "content": "'),
      ...Array.from({ length: 10 }, () => content(CHUNK)),
      content('"}}\n</tool_call>'),
      ...END,
    ]
    const provider = new LlamaCppProvider(fakeServer(frames, 60), 'test')
    const res = await provider.chat({
      messages: [{ role: 'user', content: 'write it' }],
      tools: TOOLS,
      onToken: (t) => void tokens.push(t),
      onToolInputProgress: (p) => void seen.push(p),
    })

    expect(res.tool_calls?.[0]?.name).toBe('write_file')
    // The file content itself never reaches the reply stream.
    expect(tokens.join('')).toBe('Writing it now.')
    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(seen.every((p) => p.name === 'write_file')).toBe(true)
    expect(seen.at(-1)?.path).toBe('src/bar.ts')
    expect(seen.at(-1)?.chars).toBeGreaterThan(1500)
  })
})

describe('reading the partial arguments', () => {
  test('path: complete JSON values only, escapes decoded, markup form too', () => {
    expect(partialArgPath('{"path":"src/f')).toBeUndefined()
    expect(partialArgPath('{"path": "src/foo.ts", "content": "')).toBe('src/foo.ts')
    expect(partialArgPath('{"path":"a\\\\b\\"c.ts"')).toBe('a\\b"c.ts')
    // An escaped "path" inside another value is not the argument.
    expect(partialArgPath('{"content":"say \\"path\\": \\"x\\"')).toBeUndefined()
    expect(partialArgPath('<function=write_file>\n<parameter=path>\nsrc/q.ts\n</parameter>')).toBe(
      'src/q.ts',
    )
    expect(partialArgPath('{"path":"evil\\nname"}')).toBe('evil name')
  })

  test('name of a call written as text', () => {
    expect(partialCallName('\n{"name": "write_file", "arg')).toBe('write_file')
    expect(partialCallName('<function=edit_file>')).toBe('edit_file')
    expect(partialCallName('\n{"na')).toBeUndefined()
  })

  test('the reporter reads only when an update is due', () => {
    let clock = 0
    const out: ToolInputProgress[] = []
    let reads = 0
    const report = createToolInputReporter(
      (p) => void out.push(p),
      () => clock,
    )
    const read = () => {
      reads++
      return { name: 't', chars: clock }
    }
    for (clock = 0; clock < 1000; clock += 10) report(read)
    expect(out.map((p) => p.chars)).toEqual([0, 250, 500, 750])
    expect(reads).toBe(4)
  })
})
