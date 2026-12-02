import { openFenceAfter } from './chunk'

/**
 * Cut a token stream into paragraphs as they complete, for surfaces that show a reply while it
 * is being written (reply-stream.ts). A paragraph is complete at a blank line once the next one
 * has started, so the last paragraph of a run is always still held when the run ends. A blank
 * line inside a fenced code block is not a break: a block goes out whole, once it is closed.
 * A paragraph shorter than `minChars` (a lone heading, "Sure.") waits to go out with the next.
 */

export interface Paragraph {
  /** What to send, trimmed. */
  text: string
  /** The stream text this covers, exactly as it arrived, for matching against the final reply. */
  raw: string
  /** The paragraphs merged into `text`, each trimmed. */
  parts: string[]
}

export interface ParagraphBuffer {
  /** Add streamed text; returns the paragraphs it completed, in order. */
  push(token: string): Paragraph[]
  /** Everything still held, complete or not, as one paragraph; empties the buffer. */
  drain(): Paragraph | undefined
}

/** Merge threshold: shorter paragraphs wait for the next one. */
export const MIN_PARAGRAPH_CHARS = 60

/**
 * Where the first complete paragraph of `text` ends: `end` is the end of its text, `next` where
 * the following paragraph's line starts. Undefined while none is complete.
 */
export function paragraphBreak(text: string): { end: number; next: number } | undefined {
  let fence: ReturnType<typeof openFenceAfter>
  let hasContent = false
  let pos = 0
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    if (nl === -1) return undefined // a line still being written
    const line = text.slice(pos, nl)
    if (!fence && hasContent && line.trim() === '') {
      const after = text.slice(nl + 1).search(/\S/)
      if (after === -1) return undefined
      const first = nl + 1 + after
      return { end: pos, next: text.lastIndexOf('\n', first) + 1 }
    }
    fence = openFenceAfter(line, fence)
    if (line.trim() !== '') hasContent = true
    pos = nl + 1
  }
  return undefined
}

/** Every paragraph of a finished text, unmerged and trimmed. */
export function splitParagraphs(text: string): string[] {
  const buffer = createParagraphBuffer({ minChars: 0 })
  const parts = buffer.push(text).map((p) => p.text)
  const rest = buffer.drain()
  if (rest) parts.push(rest.text)
  return parts
}

export function createParagraphBuffer(opts: { minChars?: number } = {}): ParagraphBuffer {
  const minChars = opts.minChars ?? MIN_PARAGRAPH_CHARS
  let pending = ''
  let held: Paragraph | undefined

  const join = (a: Paragraph | undefined, b: Paragraph): Paragraph =>
    a ? { text: `${a.text}\n\n${b.text}`, raw: a.raw + b.raw, parts: [...a.parts, ...b.parts] } : b

  return {
    push(token) {
      pending += token
      const out: Paragraph[] = []
      for (let cut = paragraphBreak(pending); cut; cut = paragraphBreak(pending)) {
        const text = pending.slice(0, cut.end).trim()
        const next = join(held, { text, raw: pending.slice(0, cut.next), parts: [text] })
        pending = pending.slice(cut.next)
        if (next.text.length < minChars) {
          held = next
          continue
        }
        held = undefined
        out.push(next)
      }
      return out
    },
    drain() {
      const text = pending.trim()
      const rest = text ? join(held, { text, raw: pending, parts: [text] }) : held
      pending = ''
      held = undefined
      return rest
    },
  }
}
