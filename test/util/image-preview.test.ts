import { describe, expect, test } from 'bun:test'
import { formatBytes, previewToolOutput, summarizeImage } from '../../src/util/image-preview'
import { jpegHeader, pngHeader, webpVp8 } from '../fixtures/image-headers'

/** A data URL for `header` padded with zeros to `total` bytes. */
function dataUrl(mime: string, header: Uint8Array, total = header.length): string {
  const bytes = new Uint8Array(Math.max(total, header.length))
  bytes.set(header)
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
}

describe('previewToolOutput on an image result', () => {
  test('PNG: format, dimensions and size, no base64', () => {
    const url = dataUrl('image/png', pngHeader(1024, 1024), Math.round(1.2 * 1024 * 1024))
    expect(previewToolOutput(url, true)).toBe('[image: PNG 1024×1024, 1.2 MB]')
  })

  test('JPEG and WebP', () => {
    expect(previewToolOutput(dataUrl('image/jpeg', jpegHeader(4032, 3024), 2048), true)).toBe(
      '[image: JPEG 4032×3024, 2.0 KB]',
    )
    expect(previewToolOutput(dataUrl('image/webp', webpVp8(640, 480)), true)).toMatch(
      /^\[image: WebP 640×480, \d+ B\]$/,
    )
  })

  test('garbage base64 falls back to the MIME type and size', () => {
    const url = `data:image/png;base64,${Buffer.from('x'.repeat(3000)).toString('base64')}`
    expect(previewToolOutput(url, true)).toBe('[image: image/png, 2.9 KB]')
  })

  test('an image result with text around it (MCP) keeps the text', () => {
    const url = dataUrl('image/png', pngHeader(8, 8))
    expect(previewToolOutput(`Rendered chart:\n${url}`, true)).toBe(
      'Rendered chart:\n[image: PNG 8×8, 33 B]',
    )
  })
})

describe('previewToolOutput on text', () => {
  test('a long data URL embedded in JSON is replaced', () => {
    const url = dataUrl('image/png', pngHeader(300, 200), 4096)
    const out = previewToolOutput(JSON.stringify({ ok: true, thumbnail: url }))
    expect(out).toBe('{"ok":true,"thumbnail":"[image: PNG 300×200, 4.0 KB]"}')
    expect(out).not.toContain('base64')
  })

  test('normal text is untouched', () => {
    const text =
      'Wrote 12 lines to src/x.ts\nexit 0\nsee data:image/png;base64,iVBOR for the format'
    expect(previewToolOutput(text)).toBe(text)
    expect(previewToolOutput('')).toBe('')
  })
})

describe('summary pieces', () => {
  test('formatBytes', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })

  test('size accounts for base64 padding', () => {
    expect(summarizeImage('image/gif', Buffer.from('ab').toString('base64'))).toBe(
      '[image: image/gif, 2 B]',
    )
  })
})
