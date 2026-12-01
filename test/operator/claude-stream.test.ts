import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { AgentEventHandler, ModelActivity } from '../../src/agent/events'
import { consumeQuery } from '../../src/operator/claude-messages'
import { createStreamNarrator } from '../../src/operator/claude-stream'

/**
 * The Agent SDK's partial-message stream as egirl's events. Claude's thinking lands as one delta
 * at the end of its block and a tool call's arguments as JSON fragments, so the block starts are
 * what tell a surface the model is busy rather than silent.
 */

function recorder(): {
  events: AgentEventHandler
  activity: ModelActivity[]
  tokens: string[]
  thoughts: string[]
} {
  const activity: ModelActivity[] = []
  const tokens: string[] = []
  const thoughts: string[] = []
  return {
    activity,
    tokens,
    thoughts,
    events: {
      onModelActivity: (a) => void activity.push(a),
      onToken: (t) => void tokens.push(t),
      onThinkingToken: (t) => void thoughts.push(t),
    },
  }
}

const start = (block: Record<string, unknown>) => ({
  type: 'content_block_start',
  index: 0,
  content_block: block,
})
const delta = (d: Record<string, unknown>) => ({ type: 'content_block_delta', index: 0, delta: d })
const json = (partial: string) => delta({ type: 'input_json_delta', partial_json: partial })

describe('Claude stream narration', () => {
  test('block starts report thinking, the tool being written, and the reply', () => {
    const { events, activity, tokens, thoughts } = recorder()
    const narrate = createStreamNarrator(events, () => 0)
    narrate({ type: 'message_start' })
    narrate(start({ type: 'thinking', thinking: '' }))
    narrate(delta({ type: 'thinking_delta', thinking: 'plan it' }))
    narrate(delta({ type: 'signature_delta', signature: 'sig' }))
    narrate({ type: 'content_block_stop', index: 0 })
    narrate(start({ type: 'tool_use', id: 'tu1', name: 'mcp__egirl__code_agent', input: {} }))
    narrate({ type: 'content_block_stop', index: 1 })
    narrate(start({ type: 'text', text: '' }))
    narrate(delta({ type: 'text_delta', text: 'done' }))

    expect(activity).toEqual([
      { kind: 'thinking' },
      { kind: 'tool_input', name: 'code_agent', chars: 0 },
      { kind: 'writing' },
    ])
    expect(thoughts).toEqual(['plan it'])
    expect(tokens).toEqual(['done'])
  })

  test('tool argument progress is throttled by time and by size', () => {
    const { events, activity } = recorder()
    let now = 1_000
    const narrate = createStreamNarrator(events, () => now)
    narrate(start({ type: 'tool_use', id: 'tu1', name: 'mcp__egirl__code_agent' }))
    narrate(json('x'.repeat(100)))
    now += 100
    narrate(json('x'.repeat(100)))
    expect(activity).toHaveLength(1)

    now += 200 // 300ms since the start was reported
    narrate(json('x'.repeat(10)))
    expect(activity.at(-1)).toEqual({ kind: 'tool_input', name: 'code_agent', chars: 210 })

    narrate(json('x'.repeat(600))) // same instant, but 600 more characters
    expect(activity.at(-1)).toEqual({ kind: 'tool_input', name: 'code_agent', chars: 810 })
    narrate(json('x'.repeat(5)))
    expect(activity).toHaveLength(3)
  })

  test('each tool call counts its own arguments', () => {
    const { events, activity } = recorder()
    let now = 0
    const narrate = createStreamNarrator(events, () => now)
    narrate(start({ type: 'tool_use', id: 'a', name: 'mcp__egirl__read_file' }))
    narrate(json('{"path":"a"}'))
    narrate({ type: 'content_block_stop', index: 0 })
    narrate(start({ type: 'tool_use', id: 'b', name: 'mcp__egirl__web_search' }))
    now += 300
    narrate(json('{"q":1}'))
    expect(activity).toEqual([
      { kind: 'tool_input', name: 'read_file', chars: 0 },
      { kind: 'tool_input', name: 'web_search', chars: 0 },
      { kind: 'tool_input', name: 'web_search', chars: 7 },
    ])
  })

  test('JSON fragments outside a tool block are ignored', () => {
    const { events, activity } = recorder()
    const narrate = createStreamNarrator(events, () => 0)
    narrate(json('{"stray":true}'))
    expect(activity).toEqual([])
  })
})

describe('consumeQuery', () => {
  test('narrates only the top-level stream; a subagent frame says nothing', async () => {
    const { events, activity, tokens } = recorder()
    const frame = (parent: string | null, event: unknown): SDKMessage =>
      ({ type: 'stream_event', parent_tool_use_id: parent, event }) as unknown as SDKMessage
    const messages: SDKMessage[] = [
      frame('tu-sub', start({ type: 'thinking' })),
      frame('tu-sub', start({ type: 'tool_use', id: 's', name: 'Bash' })),
      frame('tu-sub', delta({ type: 'text_delta', text: 'sub' })),
      frame(null, start({ type: 'thinking' })),
      frame(null, start({ type: 'text' })),
      frame(null, delta({ type: 'text_delta', text: 'top' })),
    ]
    async function* stream(): AsyncGenerator<SDKMessage> {
      for (const m of messages) yield m
    }
    await consumeQuery(stream(), new AbortController(), events, () => {})
    expect(activity).toEqual([{ kind: 'thinking' }, { kind: 'writing' }])
    expect(tokens).toEqual(['top'])
  })
})
