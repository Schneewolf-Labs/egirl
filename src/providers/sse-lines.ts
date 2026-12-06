/**
 * Server-Sent Events arrive as lines, but a network read is not a line: one read can end in
 * the middle of a `data:` line and the next one start with the rest of it. Splitting each read
 * on its own newlines handed both halves to the parser separately. The first half failed to
 * parse and the second did not start with `data: `, so the fragment vanished: a streamed
 * write_file came back as valid JSON with a hole in the file.
 *
 * This keeps the unfinished tail of each read and hands out only complete lines. Line endings
 * are `\n`, `\r\n` or a lone `\r` (the SSE spec allows all three). A `\r` that ends a read is
 * held back, because the `\n` that completes it may be the first byte of the next one.
 */
export interface SseLineSplitter {
  /** Add decoded text; returns the lines it completed, without their line endings. */
  push(text: string): string[]
  /** End of stream: the last line, if the stream did not end with a newline. */
  end(): string[]
}

// `\r` at the very end of the buffer is not a line ending yet (see above).
const LINE_END = /\r\n|\r(?!$)|\n/

export function createSseLineSplitter(): SseLineSplitter {
  let pending = ''
  return {
    push(text: string): string[] {
      pending += text
      const lines = pending.split(LINE_END)
      pending = lines.pop() ?? ''
      return lines
    },
    end(): string[] {
      const rest = pending.endsWith('\r') ? pending.slice(0, -1) : pending
      pending = ''
      return rest ? [rest] : []
    },
  }
}
