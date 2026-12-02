import { describe, expect, test } from 'bun:test'
import { splitKeepingFences } from '../../src/channels/chunk'
import { createParagraphBuffer, splitParagraphs } from '../../src/channels/paragraphs'

const LONG_A = 'The first paragraph is long enough to go out on its own as a message.'
const LONG_B = 'The second paragraph is also long enough to stand by itself in the chat.'

/** Push `text` a few characters at a time, as a model streams it; collect what comes out. */
function stream(text: string, minChars?: number): { out: string[]; rest: string | undefined } {
  const buffer = createParagraphBuffer({ minChars })
  const out: string[] = []
  for (let i = 0; i < text.length; i += 3) {
    for (const p of buffer.push(text.slice(i, i + 3))) out.push(p.text)
  }
  return { out, rest: buffer.drain()?.text }
}

describe('paragraph buffer', () => {
  test('a paragraph goes out at a blank line once the next one has started', () => {
    const buffer = createParagraphBuffer()
    expect(buffer.push(`${LONG_A}\n\n`)).toEqual([])
    const out = buffer.push('The')
    expect(out.map((p) => p.text)).toEqual([LONG_A])
    expect(buffer.drain()?.text).toBe('The')
  })

  test('the last paragraph is held until drained', () => {
    const { out, rest } = stream(`${LONG_A}\n\n${LONG_B}\n\n`)
    expect(out).toEqual([LONG_A])
    expect(rest).toBe(LONG_B)
  })

  test('a single newline is not a paragraph break', () => {
    const { out, rest } = stream(`${LONG_A}\n${LONG_B}`)
    expect(out).toEqual([])
    expect(rest).toBe(`${LONG_A}\n${LONG_B}`)
  })

  test('a short paragraph is merged with the next one', () => {
    const { out, rest } = stream(`## Plan\n\n${LONG_A}\n\nSure.\n\n${LONG_B}\n\nend`)
    expect(out).toEqual([`## Plan\n\n${LONG_A}`, `Sure.\n\n${LONG_B}`])
    expect(rest).toBe('end')
  })

  test('a code block with blank lines is held until its fence closes', () => {
    const code = '```ts\nconst a = 1\n\nconst b = 2\n\n\nconst c = 3\n```'
    const buffer = createParagraphBuffer({ minChars: 0 })
    const out: string[] = []
    const cut = code.indexOf('const c')
    for (const p of buffer.push(code.slice(0, cut))) out.push(p.text)
    expect(out).toEqual([])
    for (const p of buffer.push(`${code.slice(cut)}\n\nAfter the block.`)) out.push(p.text)
    expect(out).toEqual([code])
    expect(buffer.drain()?.text).toBe('After the block.')
  })

  test('raw covers exactly the stream text consumed', () => {
    const text = `\n${LONG_A}\n\n  \n${LONG_B}\n\nx`
    const buffer = createParagraphBuffer()
    const raws = buffer.push(text).map((p) => p.raw)
    expect(`${raws.join('')}x`).toBe(text)
  })

  test('splitParagraphs splits a finished text without merging', () => {
    expect(splitParagraphs('a\n\nb\n\n```\nc\n\nd\n```')).toEqual(['a', 'b', '```\nc\n\nd\n```'])
  })
})

describe('splitKeepingFences', () => {
  test('a block cut between pieces is closed and reopened', () => {
    const body = Array.from({ length: 40 }, (_, i) => `line ${i} of the code block`).join('\n')
    const pieces = splitKeepingFences(`\`\`\`ts\n${body}\n\`\`\``, 300)
    expect(pieces.length).toBeGreaterThan(1)
    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(300)
      expect(piece.startsWith('```ts\n')).toBe(true)
      expect(piece.endsWith('```')).toBe(true)
    }
  })

  test('text without fences splits as splitMessage does', () => {
    expect(splitKeepingFences('short', 100)).toEqual(['short'])
  })
})
