import { describe, expect, test } from 'bun:test'
import type { AgentEventHandler } from '../../src/agent/events'
import { createCLIEventHandler } from '../../src/channels/cli-events'
import type { StatusLine } from '../../src/channels/cli-status'
import { toolInputDetail } from '../../src/channels/status-line'
import { setTheme } from '../../src/ui/theme'

/**
 * A Claude operator turn on the CLI status line. Its thinking arrives in one piece at the end of
 * the block and its tool arguments never arrive as tokens, so without the model's activity the
 * whole turn read "waiting for model".
 */

setTheme('vapor')

function captureStdout(run: () => void): string {
  const chunks: string[] = []
  const orig = process.stdout.write.bind(process.stdout)
  // @ts-expect-error test double
  process.stdout.write = (c: string) => {
    chunks.push(String(c))
    return true
  }
  try {
    run()
  } finally {
    process.stdout.write = orig
  }
  return chunks.join('')
}

function fakeStatus(): { shown: string[]; line: StatusLine } {
  const shown: string[] = []
  return {
    shown,
    line: {
      set: (phase, detail) => void shown.push(detail ? `${phase}: ${detail}` : phase),
      clear: () => {},
      stop: () => {},
    },
  }
}

/** One Claude turn: think, write a code_agent call, run it, then answer. */
function claudeTurn(h: AgentEventHandler): void {
  h.onModelActivity?.({ kind: 'thinking' })
  h.onThinkingToken?.('the brief should say')
  h.onModelActivity?.({ kind: 'tool_input', name: 'code_agent', chars: 0 })
  h.onModelActivity?.({ kind: 'tool_input', name: 'code_agent', chars: 1234 })
  h.onToolCallStart?.([{ id: 'tu1', name: 'code_agent', arguments: { task: 'fix it' } }])
  h.onToolCallComplete?.('tu1', 'code_agent', { success: true, output: 'fixed' })
  h.onModelActivity?.({ kind: 'thinking' })
  h.onModelActivity?.({ kind: 'writing' })
  h.onToken?.('done')
}

describe('Claude operator activity on the CLI status line', () => {
  test('reasoning hidden: thinking, writing the call, running it, waiting, answering', () => {
    const { shown, line } = fakeStatus()
    const { handler } = createCLIEventHandler(false, line)
    captureStdout(() => claudeTurn(handler))
    expect(shown).toEqual([
      'thinking',
      'thinking',
      'writing: code_agent call',
      'writing: code_agent call · 1.2k chars',
      'tool: code_agent',
      'waiting',
      'thinking',
      'idle',
    ])
  })

  test('reasoning shown: the printed thought is closed before the spinner returns', () => {
    const { shown, line } = fakeStatus()
    const { handler } = createCLIEventHandler(true, line)
    const out = captureStdout(() => claudeTurn(handler))
    expect(shown).toEqual([
      'thinking',
      'idle',
      'writing: code_agent call',
      'writing: code_agent call · 1.2k chars',
      'tool: code_agent',
      'waiting',
      'thinking',
      'idle',
    ])
    // The spinner never paints on the line the reasoning ended on.
    expect(out).toMatch(/the brief should say[^\n]*\n/)
  })

  test('a thinking block starting while reasoning is mid-line leaves it alone', () => {
    const { shown, line } = fakeStatus()
    const { handler } = createCLIEventHandler(true, line)
    captureStdout(() => {
      handler.onThinkingToken?.('still going')
      handler.onModelActivity?.({ kind: 'thinking' })
    })
    expect(shown).toEqual(['idle'])
  })

  test('the local loop, which never reports activity, keeps its phases', () => {
    const { shown, line } = fakeStatus()
    const { handler } = createCLIEventHandler(false, line)
    captureStdout(() => {
      handler.onPhase?.('waiting')
      handler.onThinkingToken?.('hm')
      handler.onToolCallStart?.([{ id: '1', name: 'read_file', arguments: {} }])
      handler.onToolCallComplete?.('1', 'read_file', { success: true, output: 'ok' })
      handler.onToken?.('answer')
    })
    expect(shown).toEqual(['waiting', 'thinking', 'tool: read_file', 'waiting', 'idle'])
  })

  test('a local write_file shows its path and size, then clears when the call runs', () => {
    const calls: string[] = []
    const line: StatusLine = {
      set: (phase, detail) => void calls.push(detail ? `${phase}: ${detail}` : phase),
      clear: () => void calls.push('clear'),
      stop: () => {},
    }
    const { handler } = createCLIEventHandler(false, line)
    captureStdout(() => {
      handler.onModelActivity?.({ kind: 'tool_input', name: 'write_file', chars: 30 })
      handler.onModelActivity?.({
        kind: 'tool_input',
        name: 'write_file',
        chars: 12_595,
        path: 'src/foo.ts',
      })
      handler.onToolCallStart?.([
        { id: 'w1', name: 'write_file', arguments: { path: 'src/foo.ts', content: 'x' } },
      ])
    })
    expect(calls).toEqual([
      'writing: write_file call · 30 chars',
      'writing: src/foo.ts · 12.3 KB',
      'clear',
      'tool: write_file',
    ])
  })

  test('tool input detail', () => {
    expect(toolInputDetail('code_agent', 0)).toBe('code_agent call')
    expect(toolInputDetail('web_search', 42)).toBe('web_search call · 42 chars')
    expect(toolInputDetail('code_agent', 12_345)).toBe('code_agent call · 12.3k chars')
    expect(toolInputDetail('write_file', 0, 'a.ts')).toBe('a.ts')
    expect(toolInputDetail('write_file', 812, 'a.ts')).toBe('a.ts · 812 B')
    expect(toolInputDetail('write_file', 1_500_000, 'a.ts')).toBe('a.ts · 1.4 MB')
  })
})
