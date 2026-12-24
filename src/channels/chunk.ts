/**
 * Split a reply into pieces no longer than a transport's message cap, preferring paragraph, then
 * line, then word boundaries.
 */
export function splitMessage(content: string, maxLength: number): string[] {
  const chunks: string[] = []
  let remaining = content

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining)
      break
    }

    // Try to split between paragraphs, then at a newline
    let splitIndex = remaining.lastIndexOf('\n\n', maxLength)
    let splitKind: 'newline' | 'space' | 'hard' = 'newline'
    if (splitIndex === -1 || splitIndex < maxLength / 2) {
      splitIndex = remaining.lastIndexOf('\n', maxLength)
      splitKind = 'newline'
    }
    if (splitIndex === -1 || splitIndex < maxLength / 2) {
      // Try to split at a space
      splitIndex = remaining.lastIndexOf(' ', maxLength)
      splitKind = 'space'
    }
    if (splitIndex === -1 || splitIndex < maxLength / 2) {
      // Hard split
      splitIndex = maxLength
      splitKind = 'hard'
    }

    chunks.push(remaining.slice(0, splitIndex))
    const tail = remaining.slice(splitIndex)
    // Preserve leading spaces on the next line so split code blocks and nested lists keep their
    // indentation; only strip the break character(s) we split on.
    if (splitKind === 'newline') remaining = tail.replace(/^\n+/, '')
    else if (splitKind === 'space') remaining = tail.replace(/^ +/, '')
    else remaining = tail
  }

  return chunks
}

const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/

/**
 * The fence still open after `text`, given the one open before it: the opening line and its
 * marker, or undefined when outside a code block. A closing fence is the same character, at
 * least as long, with nothing after it.
 */
export function openFenceAfter(
  text: string,
  open?: { line: string; marker: string },
): { line: string; marker: string } | undefined {
  let fence = open
  for (const line of text.split('\n')) {
    const m = FENCE_LINE_RE.exec(line)
    if (!m?.[1]) continue
    const marker = m[1]
    if (!fence) fence = { line: line.trimEnd(), marker }
    else if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length && !m[2]?.trim())
      fence = undefined
  }
  return fence
}

/**
 * splitMessage, but a code block cut between pieces stays a code block in each: the piece that
 * cuts it is closed with its fence and the next one reopens it with the same opening line.
 */
export function splitKeepingFences(content: string, maxLength: number): string[] {
  const openers = content.split('\n').filter((line) => FENCE_LINE_RE.test(line))
  if (openers.length === 0) return splitMessage(content, maxLength)
  const longest = Math.max(...openers.map((line) => line.trimEnd().length))
  const reserve = Math.min(2 * longest + 2, Math.floor(maxLength / 4))
  const pieces = splitMessage(content, maxLength - reserve)
  const out: string[] = []
  let open: { line: string; marker: string } | undefined
  for (const piece of pieces) {
    const head = open ? `${open.line}\n` : ''
    open = openFenceAfter(piece, open)
    out.push(`${head}${piece}${open ? `\n${open.marker}` : ''}`)
  }
  return out
}
