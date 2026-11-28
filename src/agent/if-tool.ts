/**
 * Conditional blocks in workspace files: text that only makes sense when a tool is registered.
 *
 *   <!-- if-tool: code_agent -->
 *   For real coding work she calls `code_agent`.
 *   <!-- end-if -->
 *
 * The block is kept when the named tool is registered and removed when it is not; the markers
 * never reach the model either way. A marker on a line of its own takes the whole line with it.
 * Blocks do not nest. A nested, unclosed or stray marker leaves every block's text in (only the
 * markers are removed) and reports a warning, so a typo cannot silently drop the rest of a file.
 */

const MARKER =
  /^[ \t]*<!--[ \t]*(?:if-tool:[ \t]*([\w.:-]+)|end-if)[ \t]*-->[ \t]*(?:\r?\n|$)|<!--[ \t]*(?:if-tool:[ \t]*([\w.:-]+)|end-if)[ \t]*-->/gm

export interface IfToolResult {
  text: string
  /** Set when the markers are malformed; the text was left in. */
  warning?: string
}

function toolName(match: RegExpMatchArray): string | undefined {
  return match[1] ?? match[2]
}

function findProblem(markers: RegExpMatchArray[]): string | undefined {
  let isOpen = false
  for (const marker of markers) {
    const opens = toolName(marker) !== undefined
    if (opens && isOpen) return 'nested <!-- if-tool --> block'
    if (!opens && !isOpen) return '<!-- end-if --> without a matching <!-- if-tool -->'
    isOpen = opens
  }
  return isOpen ? 'unclosed <!-- if-tool --> block' : undefined
}

/** Resolve the if-tool blocks in `text` against the registered tools. */
export function applyIfToolBlocks(text: string, hasTool: (name: string) => boolean): IfToolResult {
  const markers = [...text.matchAll(MARKER)]
  if (markers.length === 0) return { text }

  const problem = findProblem(markers)
  if (problem) return { text: text.replace(MARKER, ''), warning: problem }

  let out = ''
  let pos = 0
  let isKeeping = true
  let hasRemoved = false
  for (const marker of markers) {
    const index = marker.index ?? 0
    if (isKeeping) out += text.slice(pos, index)
    pos = index + marker[0].length
    const name = toolName(marker)
    isKeeping = name === undefined || hasTool(name)
    if (!isKeeping) hasRemoved = true
  }
  out += text.slice(pos)

  // A removed block between two paragraphs leaves both blank lines behind.
  return { text: hasRemoved ? out.replace(/\n{3,}/g, '\n\n') : out }
}

/** What an instance with none of the tools sees: everything outside if-tool blocks. */
export function textOutsideIfToolBlocks(text: string): string {
  return applyIfToolBlocks(text, () => false).text
}
