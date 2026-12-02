import { describe, expect, test } from 'bun:test'
import type { AgentLoop } from '../../src/agent'
import type { AgentEventHandler } from '../../src/agent/events'
import { startReplyStream } from '../../src/channels/reply-stream'
import { runTurn, type Surface } from '../../src/channels/spine'
import type { StatusSink } from '../../src/channels/status-line'

const A = 'The first paragraph is long enough to go out on its own as a message.'
const B = 'The second paragraph is also long enough to stand by itself in the chat.'
const C = 'And a third one closes the answer, which is held until the run ends.'

/** Stream `text` through `events` a few characters at a time. */
function emit(events: AgentEventHandler, text: string): void {
  for (let i = 0; i < text.length; i += 4) events.onToken?.(text.slice(i, i + 4))
}

function collect(): { sent: string[]; send: (t: string) => Promise<void> } {
  const sent: string[] = []
  return { sent, send: async (t) => void sent.push(t) }
}

const call = (name: string) => ({ id: name, name, arguments: {} })

describe('reply stream', () => {
  test('sends each paragraph as it completes, holding the last', async () => {
    const { sent, send } = collect()
    const stream = startReplyStream({ send })
    emit(stream.events, `${A}\n\n${B}\n\n${C}`)
    await stream.idle()
    expect(sent).toEqual([A, B])
    expect(await stream.finish(`${A}\n\n${B}\n\n${C}`)).toBe(C)
  })

  test('text before a tool call goes out when the call starts', async () => {
    const { sent, send } = collect()
    const stream = startReplyStream({ send })
    emit(stream.events, 'let me check the repo…')
    await stream.idle()
    expect(sent).toEqual([])
    stream.events.onToolCallStart?.([call('git_status')])
    await stream.idle()
    expect(sent).toEqual(['let me check the repo…'])
  })

  test('the final reply equal to the last step is not sent twice', async () => {
    const { sent, send } = collect()
    const stream = startReplyStream({ send })
    emit(stream.events, 'looking…')
    stream.events.onToolCallStart?.([call('web_search')])
    emit(stream.events, `${A}\n\n${B}`)
    const rest = await stream.finish(`${A}\n\n${B}\n`)
    expect(sent).toEqual(['looking…', A])
    expect(rest).toBe(B)
  })

  test('everything already sent leaves nothing to deliver', async () => {
    const { send } = collect()
    const stream = startReplyStream({ send })
    emit(stream.events, `${A}\n\n${B}`)
    stream.events.onToolCallStart?.([call('end_task')])
    expect(await stream.finish(`${A}\n\n${B}`)).toBe('')
  })

  test('a reply that is not the streamed text drops only the paragraphs already sent', async () => {
    const { sent, send } = collect()
    const stream = startReplyStream({ send })
    // A first attempt streams, then a retried answer reuses its opening.
    emit(stream.events, `${A}\n\n${B}\n\n`)
    emit(stream.events, `${A}\n\n${C}`)
    await stream.idle()
    expect(sent).toEqual([A, B, A])
    expect(await stream.finish(`${A}\n\n${C}`)).toBe(C)
  })

  test('a new message starting ends the step (Codex commentary, then its answer)', async () => {
    const { sent, send } = collect()
    const stream = startReplyStream({ send })
    stream.events.onModelActivity?.({ kind: 'writing' })
    emit(stream.events, 'one sec, reading it')
    stream.events.onModelActivity?.({ kind: 'writing' })
    emit(stream.events, `${A}\n\n${B}`)
    expect(await stream.finish(`${A}\n\n${B}`)).toBe(B)
    expect(sent).toEqual(['one sec, reading it', A])
  })

  test('no tokens at all: the whole reply is delivered', async () => {
    const { sent, send } = collect()
    const stream = startReplyStream({ send })
    expect(await stream.finish(`${A}\n\n${B}`)).toBe(`${A}\n\n${B}`)
    expect(sent).toEqual([])
  })

  test('a failed send stops streaming and the reply covers the rest', async () => {
    const sent: string[] = []
    let calls = 0
    const stream = startReplyStream({
      send: async (t) => {
        if (calls++ === 0) throw new Error('rate limited')
        sent.push(t)
      },
    })
    emit(stream.events, `${A}\n\n${B}\n\n${C}`)
    expect(await stream.finish(`${A}\n\n${B}\n\n${C}`)).toBe(`${A}\n\n${B}\n\n${C}`)
    expect(sent).toEqual([])
  })
})

/** An agent that streams `steps` (tool calls between them) and returns `content`. */
function streamingAgent(
  steps: string[],
  content: string,
  opts: { thinking?: string; between?: () => Promise<void> } = {},
): AgentLoop {
  return {
    setThinking() {},
    getThinking: () => ({ level: 'off', source: 'config' }),
    async run(_message: string, options?: { events?: AgentEventHandler }) {
      const events = options?.events ?? {}
      for (const [i, step] of steps.entries()) {
        if (opts.thinking) events.onThinkingToken?.(opts.thinking)
        emit(events, step)
        if (i < steps.length - 1) {
          events.onToolCallStart?.([call('web_search')])
          await opts.between?.()
          events.onToolCallComplete?.('web_search', 'web_search', { success: true, output: '' })
        }
      }
      return { content, provider: 'local' }
    },
  } as unknown as AgentLoop
}

interface Recorded {
  surface: Surface
  out: string[]
  statusLog: string[]
}

function streamingSurface(opts: { stream?: boolean; status?: boolean } = {}): Recorded {
  const out: string[] = []
  const statusLog: string[] = []
  const status: StatusSink = {
    post: async (text) => {
      statusLog.push(`post ${text.split(' · ')[0]}`)
      return {
        edit: async () => {},
        remove: async () => void statusLog.push('remove'),
      }
    },
  }
  const surface: Surface = {
    channel: 'test',
    target: 'room',
    maxLength: 2000,
    format: 'markdown',
    send: async (chunk) => void out.push(`send:${chunk}`),
    reply: async (text, turn) => void out.push(`reply:${text}|tools=${turn.toolLines.length}`),
    ...(opts.stream !== false && {
      stream: async (p: string) => {
        statusLog.push('paragraph')
        out.push(`stream:${p}`)
      },
    }),
    ...(opts.status && { status }),
  }
  return { surface, out, statusLog }
}

const QUIET = {
  get: () => ({ tools: false, thinking: false }),
  set: () => ({ tools: false, thinking: false }),
}

describe('runTurn with a streaming surface', () => {
  test('streams paragraphs and delivers only the unsent tail through reply()', async () => {
    const { surface, out } = streamingSurface()
    const agent = streamingAgent(['checking…', `${A}\n\n${B}\n\n${C}`], `${A}\n\n${B}\n\n${C}`)
    await runTurn(agent, surface, 'hi', undefined, { verbosity: QUIET })
    expect(out).toEqual(['stream:checking…', `stream:${A}`, `stream:${B}`, `reply:${C}|tools=1`])
  })

  test('reasoning tokens are never sent', async () => {
    const { surface, out } = streamingSurface()
    const agent = streamingAgent([`${A}\n\n${B}`], `${A}\n\n${B}`, {
      thinking: 'SECRET chain of thought\n\nmore of it\n\n',
    })
    await runTurn(agent, surface, 'hi', undefined, { verbosity: QUIET })
    expect(out.join('\n')).not.toContain('SECRET')
    expect(out).toEqual([`stream:${A}`, `reply:${B}|tools=0`])
  })

  test('without a stream sender the reply goes out whole, as before', async () => {
    const { surface, out } = streamingSurface({ stream: false })
    const agent = streamingAgent(['checking…', `${A}\n\n${B}`], `${A}\n\n${B}`)
    await runTurn(agent, surface, 'hi', undefined, { verbosity: QUIET })
    expect(out).toEqual([`reply:${A}\n\n${B}|tools=1`])
  })

  test('an operator that emits no tokens gets the whole reply', async () => {
    const { surface, out } = streamingSurface()
    const agent = streamingAgent([], `${A}\n\n${B}`)
    await runTurn(agent, surface, 'hi', undefined, { verbosity: QUIET })
    expect(out).toEqual([`reply:${A}\n\n${B}|tools=0`])
  })

  test('the tool-call dump turns streaming off, so it still leads the reply', async () => {
    const { surface, out } = streamingSurface()
    const agent = streamingAgent(['checking…', `${A}\n\n${B}`], `${A}\n\n${B}`)
    await runTurn(agent, surface, 'hi')
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('Web Search')
    expect(out[0]).toContain(B)
  })

  test('the status message is taken down by a paragraph and back for the next tool call', async () => {
    const { surface, statusLog } = streamingSurface({ status: true })
    const agent = streamingAgent(['checking…', `${A}\n\n${B}`, C], C, {
      between: () => new Promise((r) => setTimeout(r, 10)),
    })
    await runTurn(agent, surface, 'hi', undefined, { verbosity: QUIET })
    expect(statusLog).toEqual([
      'post working… searching the web', // first tool call
      'remove', // "checking…" lands below it
      'paragraph',
      'post working… searching the web', // the second tool call brings it back
      'remove',
      'paragraph', // A
      'paragraph', // B, flushed at the call; the status stays down until the next call
    ])
  })
})
