import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { writeFileSync } from 'fs'
import { join } from 'path'
import type { AgentEventHandler } from '../../src/agent/events'
import { resetSessionEvents, subscribe } from '../../src/agent/session-events'
import { formatTurnStamp } from '../../src/agent/turn-stamp'
import { DEFAULT_MAX_TURNS } from '../../src/config/schema'
import { ClaudeOperator, type QueryFn } from '../../src/operator/claude'
import { CAP_GRACE } from '../../src/operator/run-cap'
import type { SessionMap } from '../../src/operator/session-map'
import type { LLMProvider, ToolCall } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace } from '../agent/helpers'

/**
 * Claude as the operator: the SDK session is driven with egirl's prompt and tools, resumes the
 * same conversation turn after turn, and reports back in the shape every surface already reads.
 */

const PNG = 'iVBORw0KGgoAAAANSUhEUg=='

interface Call {
  prompt: string | AsyncIterable<SDKUserMessage>
  options: Options
}

function memorySessions(): SessionMap & { entries: Map<string, string> } {
  const entries = new Map<string, string>()
  return {
    entries,
    get: (k) => entries.get(k),
    set: (k, v) => void entries.set(k, v),
    delete: (k) => void entries.delete(k),
  }
}

const silentProvider: LLMProvider = {
  name: 'stub',
  chat: async () => ({ content: '', usage: { input_tokens: 0, output_tokens: 0 }, model: 'stub' }),
}

function msg(m: Record<string, unknown>): SDKMessage {
  return m as unknown as SDKMessage
}

function result(text: string, extra: Record<string, unknown> = {}): SDKMessage {
  return msg({
    type: 'result',
    subtype: 'success',
    result: text,
    num_turns: 2,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 0,
    },
    ...extra,
  })
}

/** A fake SDK: records each query, plays the given script, and ends. */
function fakeQuery(script: (call: Call, index: number) => SDKMessage[]): {
  query: QueryFn
  calls: Call[]
} {
  const calls: Call[] = []
  const query = ((params: Call) => {
    calls.push(params)
    const messages = script(params, calls.length - 1)
    return (async function* () {
      for (const m of messages) yield m
    })()
  }) as unknown as QueryFn
  return { query, calls }
}

/**
 * The prompt a query hands the SDK. It must be a custom prompt with snapshot off: Claude Code
 * otherwise records the first request's prompt and replays it on every resume, ignoring this one.
 */
function sentPrompt(options: Options | undefined): string {
  const prompt = options?.systemPrompt
  if (typeof prompt !== 'object' || Array.isArray(prompt) || prompt.type !== 'custom') {
    throw new Error(`expected a custom system prompt, got ${JSON.stringify(prompt)}`)
  }
  expect(prompt.snapshot).toBe(false)
  if (typeof prompt.prompt !== 'string') throw new Error('expected a string prompt')
  return prompt.prompt
}

afterEach(() => setSystemTime())

function operator(
  query: QueryFn,
  overrides: Partial<ConstructorParameters<typeof ClaudeOperator>[0]> = {},
): { op: ClaudeOperator; sessions: ReturnType<typeof memorySessions>; workspace: string } {
  const workspace = makeWorkspace()
  writeFileSync(join(workspace, 'SOUL.md'), 'You are Claude, and Nina is your principal.')
  const sessions = memorySessions()
  const op = new ClaudeOperator({
    config: makeConfig(workspace),
    toolExecutor: makeExecutorWithNoop(),
    sessionId: 'discord:channel:1',
    localProvider: silentProvider,
    sessions,
    queryFn: query,
    ...overrides,
  })
  return { op, sessions, workspace }
}

describe('ClaudeOperator', () => {
  test('resumes the same SDK session with the refreshed workspace prompt', async () => {
    const { query, calls } = fakeQuery(() => [
      msg({ type: 'system', subtype: 'init', session_id: 'sdk-refresh' }),
      result('ok'),
    ])
    const { op, sessions, workspace } = operator(query)
    await op.run('one')
    const context = op.getContext()
    const original = sentPrompt(calls[0]?.options)

    writeFileSync(join(workspace, 'SOUL.md'), 'Updated SDK test persona.')
    writeFileSync(join(workspace, 'MEMORY.md'), 'Remember the SDK test plan.')
    await op.run('two')

    expect(calls).toHaveLength(2)
    expect(calls[1]?.options.resume).toBe('sdk-refresh')
    const refreshed = sentPrompt(calls[1]?.options)
    expect(refreshed).toBe(context.systemPrompt)
    expect(refreshed).toContain('Updated SDK test persona.')
    expect(refreshed).toContain('Remember the SDK test plan.')
    expect(refreshed).not.toBe(original)
    expect(sessions.entries.get('discord:channel:1')).toBe('sdk-refresh')
    expect(op.getContext()).toBe(context)
    expect(context.messages).toEqual([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'two' },
      { role: 'assistant', content: 'ok' },
    ])
  })

  test("a session resumed days later is sent that day's date, and not snapshotted", async () => {
    // Juno, live: a session begun Monday 2026-11-30 still read Monday's date on Friday, because
    // Claude Code replayed the prompt it recorded on the first request and ignored the new one.
    const { query, calls } = fakeQuery(() => [
      msg({ type: 'system', subtype: 'init', session_id: 'sdk-days' }),
      result('ok'),
    ])
    const { op } = operator(query)
    setSystemTime(new Date(2026, 10, 30, 16, 20))
    await op.run('monday')
    setSystemTime(new Date(2026, 11, 4, 21, 42))
    await op.run('friday')

    expect(calls[1]?.options.resume).toBe('sdk-days')
    expect(sentPrompt(calls[0]?.options)).toContain('Current date: 2026-11-30 (Monday)')
    const friday = sentPrompt(calls[1]?.options)
    expect(friday).toContain('Current date: 2026-12-04 (Friday)')
    expect(friday).not.toContain('2026-11-30')
  })

  test('drives the SDK with the workspace prompt and only egirl tools, and mirrors the turn', async () => {
    const { query, calls } = fakeQuery(() => [
      msg({ type: 'system', subtype: 'init', session_id: 'sdk-1' }),
      msg({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hel' } },
      }),
      msg({
        type: 'stream_event',
        parent_tool_use_id: null,
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } },
      }),
      msg({
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu1', name: 'mcp__egirl__noop', input: { a: 1 } },
            { type: 'text', text: 'hello' },
          ],
          usage: { input_tokens: 10, cache_read_input_tokens: 5990, output_tokens: 5 },
        },
      }),
      result('hello from claude'),
    ])
    const { op, sessions, workspace } = operator(query)
    const tokens: string[] = []
    const toolCalls: ToolCall[] = []
    const events: AgentEventHandler = {
      onToken: (t) => void tokens.push(t),
      onToolCallStart: (c) => void toolCalls.push(...c),
    }

    const res = await op.run('hey', { events })

    expect(res.content).toBe('hello from claude')
    expect(res.provider).toBe('claude')
    expect(res.turns).toBe(2)
    expect(res.usage).toEqual({ input_tokens: 1000, output_tokens: 20 })
    expect(tokens.join('')).toBe('hello')
    expect(toolCalls).toEqual([{ id: 'tu1', name: 'noop', arguments: { a: 1 } }])

    expect(calls).toHaveLength(1)
    const opts = calls[0]?.options as Options
    const sent: SDKUserMessage[] = []
    for await (const m of calls[0]?.prompt as AsyncIterable<SDKUserMessage>) sent.push(m)
    expect(sent.map((m) => m.message.content)).toEqual(['hey'])
    expect(sentPrompt(opts)).toContain('Nina is your principal')
    expect(opts.tools).toEqual([])
    expect(opts.settingSources).toEqual([])
    expect(opts.strictMcpConfig).toBe(true)
    expect(opts.permissionMode).toBe('bypassPermissions')
    expect(opts.cwd).toBe(workspace)
    expect(Object.keys(opts.mcpServers ?? {})).toEqual(['egirl'])
    expect(opts.resume).toBeUndefined()
    expect(opts.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(opts.thinking).toEqual({ type: 'disabled' })

    expect(sessions.entries.get('discord:channel:1')).toBe('sdk-1')
    expect(op.getContext().messages).toEqual([
      { role: 'user', content: 'hey' },
      { role: 'assistant', content: 'hello from claude' },
    ])
    const status = await op.contextStatus()
    expect(status.contextLength).toBe(200_000)
    // the last call's prompt, not the run's summed usage
    expect(status.totalUsed).toBe(6000)
    // Claude Code compacts its own window: the readouts say so instead of a percentage.
    expect(status.managedBy).toBe('claude')
    expect(status.lastPromptTokens).toBe(6000)
  })

  test('before any turn the context is still Claude-managed, with nothing measured', async () => {
    const { query } = fakeQuery(() => [result('unused')])
    const { op } = operator(query)
    const status = await op.contextStatus()
    expect(status.managedBy).toBe('claude')
    expect(status.lastPromptTokens).toBeUndefined()
  })

  test('the next turn resumes the session the first one started', async () => {
    const { query, calls } = fakeQuery((_c, i) => [
      msg({ type: 'system', subtype: 'init', session_id: `sdk-${i}` }),
      result(`turn ${i}`),
    ])
    const { op, sessions } = operator(query)
    await op.run('one')
    await op.run('two')
    expect(calls[1]?.options.resume).toBe('sdk-0')
    expect(calls[1]?.options.sessionId).toBeUndefined()
    expect(sessions.entries.get('discord:channel:1')).toBe('sdk-1')
  })

  test('a resume that fails before anything ran starts over once', async () => {
    const { query, calls } = fakeQuery((c) =>
      c.options.resume
        ? [
            msg({
              type: 'result',
              subtype: 'error_during_execution',
              errors: ['No conversation found with session ID: stale'],
              num_turns: 0,
              usage: { input_tokens: 0, output_tokens: 0 },
            }),
          ]
        : [msg({ type: 'system', subtype: 'init', session_id: 'fresh' }), result('ok')],
    )
    const { op, sessions } = operator(query)
    sessions.set('discord:channel:1', 'stale')
    const res = await op.run('hi')
    expect(res.content).toBe('ok')
    expect(calls.map((c) => c.options.resume)).toEqual(['stale', undefined])
    expect(sessions.entries.get('discord:channel:1')).toBe('fresh')
  })

  test('only a missing transcript drops the resume id; any other early failure keeps it', async () => {
    const { query, calls } = fakeQuery(() => [
      msg({
        type: 'result',
        subtype: 'error_during_execution',
        errors: ['API Error: Connection error.'],
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0 },
      }),
    ])
    const { op, sessions } = operator(query)
    sessions.set('discord:channel:1', 'kept')
    await expect(op.run('hi')).rejects.toThrow('Connection error')
    expect(calls).toHaveLength(1)
    expect(sessions.entries.get('discord:channel:1')).toBe('kept')
    // the failed turn's message is still stored, as on the local loop
    expect(op.getContext().messages).toEqual([{ role: 'user', content: 'hi' }])
  })

  test('running out of turns returns what Claude last said, not an error', async () => {
    const { query } = fakeQuery(() => [
      msg({ type: 'system', subtype: 'init', session_id: 'sdk-1' }),
      msg({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'checked three of five' }] },
      }),
      msg({
        type: 'result',
        subtype: 'error_max_turns',
        errors: [],
        num_turns: 10,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ])
    const { op } = operator(query)
    const res = await op.run('go')
    expect(res.content).toBe('checked three of five')
    expect(res.turnLimitReached).toBe(true)
  })

  test('an unbounded run (a task) sets no turn cap', async () => {
    const { query, calls } = fakeQuery(() => [result('ok')])
    const { op } = operator(query)
    await op.run('x', { unbounded: true })
    expect(calls[0]?.options.maxTurns).toBeUndefined()
    await op.run('y')
    // The session's cap is DEFAULT_MAX_TURNS; the SDK's sits past the grace steps as a backstop.
    expect(calls[1]?.options.maxTurns).toBe(DEFAULT_MAX_TURNS + CAP_GRACE + 1)
  })

  test('an error result after the session ran is the run failing, and the bus hears it', async () => {
    const { query } = fakeQuery(() => [
      msg({ type: 'system', subtype: 'init', session_id: 'sdk-1' }),
      msg({
        type: 'assistant',
        parent_tool_use_id: null,
        message: { role: 'assistant', content: [{ type: 'text', text: 'half' }] },
      }),
      msg({
        type: 'result',
        subtype: 'error_during_execution',
        errors: ['overloaded'],
        num_turns: 3,
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ])
    const { op } = operator(query)
    resetSessionEvents()
    const seen: string[] = []
    subscribe('discord:channel:1', (e) => void seen.push(e.t))
    await expect(op.run('go')).rejects.toThrow('overloaded')
    expect(seen).toEqual(['run_start', 'error'])
  })

  test('interrupt aborts the SDK run and the reply says so', async () => {
    let signal: AbortSignal | undefined
    const query = ((params: Call) => {
      signal = params.options.abortController?.signal
      return (async function* () {
        yield msg({ type: 'system', subtype: 'init', session_id: 'sdk-1' })
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()))
        throw new Error('Claude Code process aborted by user')
      })()
    }) as unknown as QueryFn
    const { op } = operator(query)
    const running = op.run('long')
    await new Promise((r) => setTimeout(r, 10))
    expect(op.isRunning()).toBe(true)
    expect(op.interrupt()).toBe(true)
    const res = await running
    expect(res.aborted).toBe(true)
    expect(op.isRunning()).toBe(false)
    expect(op.interrupt()).toBe(false)
  })

  test('a message sent mid-turn goes down the running turn’s input; after the result it queues', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const read: SDKUserMessage[] = []
    let inputDone = false
    const query = ((params: Call) => {
      const input = params.prompt as AsyncIterable<SDKUserMessage>
      // The SDK reads the input stream alongside the turn, as the real one does.
      void (async () => {
        for await (const m of input) read.push(m)
        inputDone = true
      })()
      return (async function* () {
        yield msg({ type: 'system', subtype: 'init', session_id: 'sdk-1' })
        await gate
        yield result('DONE BANANA')
      })()
    }) as unknown as QueryFn
    const { op } = operator(query)
    resetSessionEvents()
    const seen: Array<{ t: string; v?: unknown }> = []
    subscribe('discord:channel:1', (e) => void seen.push(e as { t: string; v?: unknown }))

    expect(op.inject('too early')).toBe(false)
    const running = op.run('run two commands')
    await new Promise((r) => setTimeout(r, 10))
    expect(op.inject('Also say BANANA.')).toBe(true)
    await new Promise((r) => setTimeout(r, 10))
    expect(read.map((m) => m.message.content)).toEqual(['run two commands', 'Also say BANANA.'])
    expect(read[1]?.priority).toBe('next')
    expect(seen).toContainEqual({ t: 'inject', v: 'Also say BANANA.' })

    release()
    const res = await running
    expect(res.content).toBe('DONE BANANA')
    // The result closed the input: the SDK's read of it ends, and a late message queues instead.
    await new Promise((r) => setTimeout(r, 10))
    expect(inputDone).toBe(true)
    expect(op.inject('too late')).toBe(false)
    expect(read).toHaveLength(2)
  })

  test('a message absorbed too late runs as one more turn; its result is the reply', async () => {
    const { query } = fakeQuery(() => [
      msg({ type: 'system', subtype: 'init', session_id: 'sdk-1' }),
      result('DONE'),
      result('DONE BANANA'),
    ])
    const { op } = operator(query)
    const res = await op.run('go')
    expect(res.content).toBe('DONE BANANA')
    expect(res.turns).toBe(4)
    expect(res.usage).toEqual({ input_tokens: 2000, output_tokens: 40 })
  })

  test('the session thinking level becomes the SDK effort', async () => {
    const { query, calls } = fakeQuery(() => [result('ok')])
    const { op } = operator(query)
    op.setThinking('high')
    await op.run('x')
    expect(calls[0]?.options.effort).toBe('high')
    expect(calls[0]?.options.thinking).toBeUndefined()
    expect(op.getThinking()).toEqual({ level: 'high', source: 'session' })
  })

  test('an attached image rides the turn as an image block', async () => {
    const { query, calls } = fakeQuery(() => [result('a cat')])
    const { op } = operator(query)
    await op.run('what is this', { images: [`data:image/png;base64,${PNG}`] })
    const prompt = calls[0]?.prompt
    expect(typeof prompt).not.toBe('string')
    const turns: SDKUserMessage[] = []
    for await (const t of prompt as AsyncIterable<SDKUserMessage>) turns.push(t)
    expect(turns).toHaveLength(1)
    const content = turns[0]?.message.content as Array<Record<string, unknown>>
    expect(content[0]?.type).toBe('text')
    expect(String(content[0]?.text)).toContain('what is this')
    expect(content[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: PNG },
    })
  })

  test('clearContext forgets the Claude session so the next turn starts a new one', async () => {
    const { query, calls } = fakeQuery((_c, i) => [
      msg({ type: 'system', subtype: 'init', session_id: `sdk-${i}` }),
      result('ok'),
    ])
    const { op, sessions } = operator(query)
    await op.run('one')
    op.clearContext()
    expect(sessions.entries.has('discord:channel:1')).toBe(false)
    expect(op.getContext().messages).toEqual([])
    await op.run('two')
    expect(calls[1]?.options.resume).toBeUndefined()
  })
})

describe('ClaudeOperator turn timestamps', () => {
  function stampingOperator(query: QueryFn) {
    const workspace = makeWorkspace()
    const config = makeConfig(workspace)
    config.conversation.turnTimestamps = true
    return operator(query, { config })
  }

  async function firstText(call: Call | undefined): Promise<string> {
    for await (const m of call?.prompt as AsyncIterable<SDKUserMessage>) {
      return String(m.message.content)
    }
    return ''
  }

  test('the turn Claude reads and the mirrored message carry when it arrived, once', async () => {
    const { query, calls } = fakeQuery((c) =>
      c.options.resume
        ? [
            msg({
              type: 'result',
              subtype: 'error_during_execution',
              errors: ['No conversation found with session ID: stale'],
              num_turns: 0,
              usage: { input_tokens: 0, output_tokens: 0 },
            }),
          ]
        : [msg({ type: 'system', subtype: 'init', session_id: 'fresh' }), result('ok')],
    )
    const { op, sessions } = stampingOperator(query)
    sessions.set('discord:channel:1', 'stale')
    const at = new Date(2026, 11, 4, 21, 42)
    setSystemTime(at)
    await op.run('what day is it?')

    // A stale resume retries with the same body: stamped once, on both attempts.
    expect(calls).toHaveLength(2)
    const expected = `${formatTurnStamp(at)} what day is it?`
    expect(await firstText(calls[0])).toBe(expected)
    expect(await firstText(calls[1])).toBe(expected)
    expect(op.getContext().messages).toEqual([
      { role: 'user', content: expected },
      { role: 'assistant', content: 'ok' },
    ])
    expect(sentPrompt(calls[1]?.options)).not.toContain('21:42')
  })

  test('a message sent mid-turn carries its own arrival time', async () => {
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const read: SDKUserMessage[] = []
    const query = ((params: Call) => {
      void (async () => {
        for await (const m of params.prompt as AsyncIterable<SDKUserMessage>) read.push(m)
      })()
      return (async function* () {
        yield msg({ type: 'system', subtype: 'init', session_id: 'sdk-1' })
        await gate
        yield result('done')
      })()
    }) as unknown as QueryFn
    const { op } = stampingOperator(query)
    const start = new Date(2026, 11, 4, 21, 0)
    const later = new Date(2026, 11, 4, 21, 17)
    setSystemTime(start)
    const running = op.run('work')
    await new Promise((r) => setTimeout(r, 10))
    setSystemTime(later)
    expect(op.inject('also check the tests')).toBe(true)
    await new Promise((r) => setTimeout(r, 10))
    release()
    await running
    expect(read.map((m) => m.message.content)).toEqual([
      `${formatTurnStamp(start)} work`,
      `${formatTurnStamp(later)} also check the tests`,
    ])
  })

  test('off by config: the turn goes in as typed', async () => {
    const { query, calls } = fakeQuery(() => [
      msg({ type: 'system', subtype: 'init', session_id: 'sdk-1' }),
      result('ok'),
    ])
    const { op } = operator(query)
    await op.run('hey')
    expect(await firstText(calls[0])).toBe('hey')
  })
})
