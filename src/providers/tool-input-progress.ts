import type { ToolInputProgress } from './types'

/**
 * Progress on a tool call the model is still writing, for a status line to show.
 *
 * A large write_file is all argument tokens, and those are never shown as text: the server's
 * structured `delta.tool_calls` carry no content, and markup inside `<tool_call>` is swallowed
 * so it does not leak to the user. Nothing reached the interface until the whole call landed,
 * so the CLI sat frozen for minutes and then printed everything at once. The provider reports
 * this instead: the tool, the path when it can be read off the partial arguments, and the size.
 */

/** At most this often (about four updates a second). */
const INTERVAL_MS = 250
/** A path longer than this is cut: it is a status line, not a listing. */
const MAX_PATH_CHARS = 120

// The `path` argument as JSON (`"path": "src/foo.ts"`) or as Qwen3.5 markup
// (`<parameter=path>src/foo.ts</parameter>`). Only a complete value matches: a half-streamed
// path would show as a different file on every update. An escaped `\"path\"` inside another
// string value cannot match, since its quote is preceded by a backslash, not followed by `:`.
const JSON_PATH = /"path"\s*:\s*"((?:[^"\\]|\\.)*)"/
const MARKUP_PATH = /<parameter=path>\s*([^<\n]+?)\s*(?:\n|<\/parameter>)/
const JSON_NAME = /"name"\s*:\s*"([^"\\]+)"/
const MARKUP_NAME = /<function=([^>\s]+)>/

function clean(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
  const flat = text.replace(/[\x00-\x1f\x7f]/g, ' ').trim()
  return flat.length > MAX_PATH_CHARS ? `…${flat.slice(-(MAX_PATH_CHARS - 1))}` : flat
}

/** The call's `path`, if the partial arguments already hold all of it. */
export function partialArgPath(text: string): string | undefined {
  const json = JSON_PATH.exec(text)?.[1]
  if (json !== undefined) {
    try {
      return clean(JSON.parse(`"${json}"`) as string) || undefined
    } catch {
      return undefined
    }
  }
  const markup = MARKUP_PATH.exec(text)?.[1]
  return markup ? clean(markup) || undefined : undefined
}

/** The tool named in a call written as text (`{"name": ...}` or `<function=...>`), if yet. */
export function partialCallName(text: string): string | undefined {
  return JSON_NAME.exec(text)?.[1] ?? MARKUP_NAME.exec(text)?.[1]
}

/**
 * A throttle in front of `emit`. Call it on every argument fragment with a reader for the call
 * so far; the reader (which may scan the whole argument text) runs only when an update is due.
 * The reader returns undefined while there is nothing to say yet (no tool name).
 */
export function createToolInputReporter(
  emit: ((progress: ToolInputProgress) => void) | undefined,
  now: () => number = Date.now,
): (read: () => ToolInputProgress | undefined) => void {
  let lastAt = Number.NEGATIVE_INFINITY
  return (read) => {
    if (!emit) return
    const at = now()
    if (at - lastAt < INTERVAL_MS) return
    const progress = read()
    if (!progress) return
    lastAt = at
    emit(progress)
  }
}
