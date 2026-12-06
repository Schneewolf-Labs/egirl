import type { AgentEventHandler } from '../agent/events'
import { partialArgPath } from '../providers/tool-input-progress'
import { stripToolPrefix } from './claude-tools'

/**
 * The Agent SDK's partial-message stream, narrated as egirl's events: text and thinking deltas
 * as token events, and where each content block starts as model activity.
 *
 * The activity is what keeps a turn from reading as "waiting for model". Claude's thinking
 * arrives as one delta at the end of its block, and a tool call's arguments (a long code_agent
 * brief) stream as JSON fragments no token event carries, so without it both are silence.
 */

/** Tool-argument progress is reported at most this often, or after this many more characters. */
const TOOL_INPUT_MS = 250
const TOOL_INPUT_CHARS = 500

interface StreamEvent {
  type?: string
  content_block?: { type?: string; name?: string }
  delta?: { type?: string; text?: string; thinking?: string; partial_json?: string }
}

/** A narrator for one query's top-level stream events (the caller drops subagent frames). */
export function createStreamNarrator(
  events: AgentEventHandler,
  now: () => number = Date.now,
): (event: unknown) => void {
  // The tool call whose arguments are streaming, if any.
  let tool:
    | { name: string; chars: number; reportedChars: number; reportedAt: number; path?: string }
    | undefined
  // The call's arguments so far, kept only until its `path` (if any) has streamed in full.
  let head = ''
  const HEAD_MAX = 4096

  const start = (block: StreamEvent['content_block']): void => {
    tool = undefined
    head = ''
    if (block?.type === 'thinking' || block?.type === 'redacted_thinking') {
      events.onModelActivity?.({ kind: 'thinking' })
    } else if (block?.type === 'text') {
      events.onModelActivity?.({ kind: 'writing' })
    } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
      const name = stripToolPrefix(block.name)
      tool = { name, chars: 0, reportedChars: 0, reportedAt: now() }
      events.onModelActivity?.({ kind: 'tool_input', name, chars: 0 })
    }
  }

  const toolInput = (json: string): void => {
    if (!tool) return
    tool.chars += json.length
    if (!tool.path && head.length < HEAD_MAX) {
      head += json
      tool.path = partialArgPath(head)
    }
    const at = now()
    if (at - tool.reportedAt < TOOL_INPUT_MS && tool.chars - tool.reportedChars < TOOL_INPUT_CHARS)
      return
    tool.reportedAt = at
    tool.reportedChars = tool.chars
    events.onModelActivity?.({
      kind: 'tool_input',
      name: tool.name,
      chars: tool.chars,
      ...(tool.path && { path: tool.path }),
    })
  }

  return (event) => {
    const e = event as StreamEvent
    if (e.type === 'content_block_start') {
      start(e.content_block)
      return
    }
    if (e.type === 'content_block_stop') {
      tool = undefined
      return
    }
    if (e.type !== 'content_block_delta' || !e.delta) return
    if (e.delta.type === 'text_delta' && e.delta.text) events.onToken?.(e.delta.text)
    if (e.delta.type === 'thinking_delta' && e.delta.thinking) {
      events.onThinkingToken?.(e.delta.thinking)
    }
    if (e.delta.type === 'input_json_delta' && e.delta.partial_json) {
      toolInput(e.delta.partial_json)
    }
  }
}
