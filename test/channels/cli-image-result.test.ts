import { afterEach, describe, expect, test } from 'bun:test'
import { createCLIEventHandler } from '../../src/channels/cli-events'
import { pngHeader } from '../fixtures/image-headers'

const realWrite = process.stdout.write.bind(process.stdout)

afterEach(() => {
  process.stdout.write = realWrite
})

describe('CLI tool result preview', () => {
  test('an image result prints one summary line, not its base64', () => {
    let captured = ''
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += String(chunk)
      return true
    }) as typeof process.stdout.write
    const bytes = new Uint8Array(200_000)
    bytes.set(pngHeader(1024, 768))
    const base64 = Buffer.from(bytes).toString('base64')
    const { handler } = createCLIEventHandler(false)
    handler.onToolCallStart?.([{ id: 'a', name: 'screenshot', arguments: {} }])
    handler.onToolCallComplete?.('a', 'screenshot', {
      success: true,
      isImage: true,
      output: `data:image/png;base64,${base64}`,
    })
    expect(captured).toContain('[image: PNG 1024×768, 195.3 KB]')
    expect(captured).not.toContain('base64')
    expect(captured).not.toContain(base64.slice(0, 40))
  })
})
