import { describe, expect, test } from 'bun:test'
import { mergeEvents } from '../../src/channels/spine'
import {
  describeToolCall,
  formatElapsed,
  type StatusSink,
  startStatusLine,
} from '../../src/channels/status-line'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Log {
  posts: string[]
  edits: Array<{ text: string; at: number }>
  removed: number
}

function fakeSink(opts: { failPost?: boolean; failRemove?: boolean; failEdit?: boolean } = {}): {
  sink: StatusSink
  log: Log
} {
  const log: Log = { posts: [], edits: [], removed: 0 }
  const sink: StatusSink = {
    post: async (text) => {
      if (opts.failPost) throw new Error('missing permissions')
      log.posts.push(text)
      return {
        edit: async (next) => {
          if (opts.failEdit) throw new Error('rate limited')
          log.edits.push({ text: next, at: Date.now() })
        },
        remove: async () => {
          if (opts.failRemove) throw new Error('cannot delete')
          log.removed++
        },
      }
    },
  }
  return { sink, log }
}

const call = (name: string) => ({ id: name, name, arguments: {} })
const FAST = { thresholdMs: 40, minEditMs: 50, clockMs: 10_000, tickMs: 5 }

describe('status line', () => {
  test('a quick turn never posts one', async () => {
    const { sink, log } = fakeSink()
    const status = startStatusLine(sink, FAST)
    await wait(10)
    await status.finish()
    expect(log.posts).toEqual([])
    expect(log.removed).toBe(0)
  })

  test('posts once the turn has run past the threshold', async () => {
    const { sink, log } = fakeSink()
    const status = startStatusLine(sink, FAST)
    await wait(70)
    expect(log.posts).toEqual(['working… thinking · 0:00'])
    await status.finish()
    expect(log.removed).toBe(1)
  })

  test('a tool call posts at once, in plain words', async () => {
    const { sink, log } = fakeSink()
    const status = startStatusLine(sink, FAST)
    status.events.onToolCallStart?.([call('execute_command')])
    await wait(0)
    expect(log.posts).toEqual(['working… running a shell command · 1 step · 0:00'])
    await status.finish()
  })

  test('lowered by a streamed paragraph: down until the next tool call, not the clock', async () => {
    const { sink, log } = fakeSink()
    const status = startStatusLine(sink, FAST)
    status.events.onToolCallStart?.([call('execute_command')])
    await status.lower()
    expect(log.removed).toBe(1)
    await wait(80) // past the threshold: still down while she writes
    expect(log.posts).toHaveLength(1)
    status.events.onToolCallStart?.([call('web_search')])
    await wait(0)
    expect(log.posts).toHaveLength(2)
    expect(log.posts[1]).toContain('searching the web · 2 steps')
    await status.finish()
    expect(log.removed).toBe(2)
  })

  test('edits are throttled and carry the latest step', async () => {
    const { sink, log } = fakeSink()
    const status = startStatusLine(sink, FAST)
    const postedAt = Date.now()
    status.events.onToolCallStart?.([call('execute_command')])
    status.events.onToolCallStart?.([call('web_search')])
    status.events.onToolCallStart?.([call('code_agent')])
    await wait(20)
    expect(log.edits).toEqual([])
    await wait(80)
    expect(log.edits.length).toBe(1)
    expect(log.edits[0]?.text).toBe('working… working with the code agent · 3 steps · 0:00')
    expect((log.edits[0]?.at ?? 0) - postedAt).toBeGreaterThanOrEqual(45)
    status.events.onToolCallComplete?.('x', 'code_agent', { success: true, output: '' })
    await wait(80)
    expect(log.edits.length).toBe(2)
    expect(log.edits[1]?.text).toContain('thinking it over')
    const gap = (log.edits[1]?.at ?? 0) - (log.edits[0]?.at ?? 0)
    expect(gap).toBeGreaterThanOrEqual(45)
    await status.finish()
    expect(log.removed).toBe(1)
  })

  test('when it cannot be deleted it is left as a dim footer', async () => {
    const { sink, log } = fakeSink({ failRemove: true })
    const status = startStatusLine(sink, FAST)
    status.events.onToolCallStart?.([call('read_file'), call('read_file')])
    await wait(0)
    await status.finish()
    expect(log.edits.at(-1)?.text).toBe('-# worked 0:00 · 2 steps')
  })

  test('a failed post, edit or delete never throws', async () => {
    const failing = fakeSink({ failPost: true })
    const a = startStatusLine(failing.sink, FAST)
    a.events.onToolCallStart?.([call('web_fetch')])
    await wait(0)
    await a.finish()

    const flaky = fakeSink({ failEdit: true, failRemove: true })
    const b = startStatusLine(flaky.sink, FAST)
    b.events.onToolCallStart?.([call('web_fetch')])
    b.events.onToolCallStart?.([call('web_fetch')])
    await wait(80)
    await b.finish()
    expect(flaky.log.posts.length).toBe(1)
  })

  test("a hosted operator's activity says what she is producing", async () => {
    const { sink, log } = fakeSink()
    const status = startStatusLine(sink, FAST)
    status.events.onModelActivity?.({ kind: 'tool_input', name: 'code_agent', chars: 0 })
    await wait(70)
    expect(log.posts).toEqual(['working… writing a code_agent call · 0:00'])
    // The call growing is shown, so a long one does not look frozen.
    status.events.onModelActivity?.({ kind: 'tool_input', name: 'code_agent', chars: 900 })
    await wait(80)
    expect(log.edits.at(-1)?.text).toBe('working… writing a code_agent call · 900 chars · 0:00')
    status.events.onToolCallStart?.([call('code_agent')])
    status.events.onToolCallComplete?.('code_agent', 'code_agent', { success: true, output: '' })
    status.events.onModelActivity?.({ kind: 'thinking' })
    await wait(80)
    expect(log.edits.at(-1)?.text).toBe('working… thinking · 1 step · 0:00')
    status.events.onModelActivity?.({ kind: 'writing' })
    await wait(80)
    expect(log.edits.at(-1)?.text).toBe('working… writing · 1 step · 0:00')
    await status.finish()
  })

  test('a local file being written shows its path and size, at most one edit per minEditMs', async () => {
    const { sink, log } = fakeSink()
    const status = startStatusLine(sink, FAST)
    status.events.onModelActivity?.({ kind: 'tool_input', name: 'write_file', chars: 20 })
    await wait(70)
    expect(log.posts).toEqual(['working… writing a write_file call · 20 chars · 0:00'])
    // The provider reports ~4 times a second; the sink must not be edited that often.
    const editsBefore = log.edits.length
    for (let kb = 1; kb <= 12; kb++) {
      status.events.onModelActivity?.({
        kind: 'tool_input',
        name: 'write_file',
        chars: kb * 1024 + 307,
        path: 'src/foo.ts',
      })
      await wait(5)
    }
    await wait(80)
    expect(log.edits.length - editsBefore).toBeLessThanOrEqual(3)
    expect(log.edits.at(-1)?.text).toBe('working… writing src/foo.ts · 12.3 KB · 0:00')
    await status.finish()
  })

  test('the chat spine fans the activity out', () => {
    const seen: string[] = []
    const merged = mergeEvents([
      { onModelActivity: (a) => void seen.push(`a:${a.kind}`) },
      undefined,
      { onModelActivity: (a) => void seen.push(`b:${a.kind}`) },
    ])
    merged.onModelActivity?.({ kind: 'thinking' })
    expect(seen).toEqual(['a:thinking', 'b:thinking'])
  })

  test('nothing is posted or edited after finish', async () => {
    const { sink, log } = fakeSink()
    const status = startStatusLine(sink, FAST)
    await status.finish()
    status.events.onToolCallStart?.([call('execute_command')])
    await wait(70)
    expect(log.posts).toEqual([])
  })
})

describe('describeToolCall / formatElapsed', () => {
  test('known tools, families and a fallback', () => {
    expect(describeToolCall('web_search')).toBe('searching the web')
    expect(describeToolCall('browser_click')).toBe('using the browser')
    expect(describeToolCall('gh_pr_view')).toBe('checking GitHub')
    expect(describeToolCall('niku_generate')).toBe('using niku generate')
    expect(describeToolCall('toString')).toBe('using toString')
  })
  test('m:ss', () => {
    expect(formatElapsed(42_000)).toBe('0:42')
    expect(formatElapsed(72_500)).toBe('1:12')
  })
})
