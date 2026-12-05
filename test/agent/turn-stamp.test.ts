import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { AgentLoop } from '../../src/agent/loop'
import {
  formatTurnStamp,
  hasTurnStamp,
  stampTurn,
  stripTurnStamp,
} from '../../src/agent/turn-stamp'
import type { RuntimeConfig } from '../../src/config'
import { extractMemories } from '../../src/memory/extractor'
import type { ChatMessage, ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { getTextContent } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace, stubResponse } from './helpers'

/**
 * Per-turn timestamps: each message the principal sends reaches the model with when it arrived,
 * so a session that spans days shows the model how much time passed between messages.
 */

afterEach(() => setSystemTime())

const STAMP = /^\[(Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d{2}-\d{2} \d{2}:\d{2} \S+\] /

function stampingConfig(isOn = true): RuntimeConfig {
  const config = makeConfig(makeWorkspace())
  config.conversation.turnTimestamps = isOn
  return config
}

describe('formatTurnStamp', () => {
  const at = new Date('2026-12-05T02:42:00Z')

  test('weekday, date, 24-hour time and the short zone name', () => {
    expect(formatTurnStamp(at, 'America/New_York')).toBe('[Fri 2026-12-04 21:42 EST]')
    expect(formatTurnStamp(at, 'UTC')).toBe('[Sat 2026-12-05 02:42 UTC]')
    expect(formatTurnStamp(new Date('2026-07-04T04:05:00Z'), 'America/Los_Angeles')).toBe(
      '[Fri 2026-07-03 21:05 PDT]',
    )
  })

  test('midnight is 00, not 24', () => {
    expect(formatTurnStamp(new Date('2026-12-05T05:00:00Z'), 'America/New_York')).toBe(
      '[Sat 2026-12-05 00:00 EST]',
    )
  })

  test('falls back to the UTC offset where the zone has no short name', () => {
    expect(formatTurnStamp(at, 'Asia/Kolkata')).toBe('[Sat 2026-12-05 08:12 UTC+05:30]')
    expect(formatTurnStamp(at, 'Asia/Tokyo')).toBe('[Sat 2026-12-05 11:42 UTC+09:00]')
    expect(formatTurnStamp(at, 'America/St_Johns')).toBe('[Fri 2026-12-04 23:12 UTC-03:30]')
  })

  test('defaults to the machine timezone, weekday always included', () => {
    expect(formatTurnStamp(at)).toMatch(/^\[(Mon|Tue|Wed|Thu|Fri|Sat|Sun) 2026-12-0[45] /)
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(formatTurnStamp(at)).toBe(formatTurnStamp(at, zone))
  })
})

describe('stampTurn / stripTurnStamp', () => {
  const at = new Date('2026-12-05T02:42:00Z')

  test('prefixes once, and strips back to the text as typed', () => {
    const stamped = stampTurn('hello', at, 'America/New_York')
    expect(stamped).toBe('[Fri 2026-12-04 21:42 EST] hello')
    expect(hasTurnStamp(stamped)).toBe(true)
    expect(stampTurn(stamped, new Date('2026-12-09T12:00:00Z'), 'UTC')).toBe(stamped)
    expect(stripTurnStamp(stamped)).toBe('hello')
    expect(stripTurnStamp(stampTurn('x', at, 'Asia/Kolkata'))).toBe('x')
  })

  test('leaves other leading brackets alone', () => {
    for (const text of ['[System: nudge]', '[report:notify] From Kira', '[Fri] hi', 'plain']) {
      expect(hasTurnStamp(text)).toBe(false)
      expect(stripTurnStamp(text)).toBe(text)
    }
  })
})

/** A provider that records each request's messages and answers from `script`. */
function recording(script: (n: number, req: ChatRequest) => ChatResponse): {
  provider: LLMProvider
  requests: ChatMessage[][]
} {
  const requests: ChatMessage[][] = []
  return {
    requests,
    provider: {
      name: 'stub',
      async chat(req) {
        requests.push(req.messages.map((m) => ({ ...m })))
        return script(requests.length, req)
      },
    },
  }
}

function loop(config: RuntimeConfig, provider: LLMProvider, sessionId: string): AgentLoop {
  return new AgentLoop({
    config,
    toolExecutor: makeExecutorWithNoop(),
    localProvider: provider,
    sessionId,
  })
}

const text = (m: ChatMessage | undefined): string => (m ? getTextContent(m.content) : '')

describe('the local loop', () => {
  test('each user turn carries when it arrived, kept in history across days', async () => {
    const { provider, requests } = recording(() => stubResponse({ content: 'ok' }))
    const agent = loop(stampingConfig(), provider, 'test:stamp-days')
    const monday = new Date(2026, 10, 30, 9, 15)
    const friday = new Date(2026, 11, 4, 21, 42)

    setSystemTime(monday)
    await agent.run('start the migration')
    setSystemTime(friday)
    await agent.run('how did it go?')

    const users = agent.getContext().messages.filter((m) => m.role === 'user')
    expect(users.map(text)).toEqual([
      `${formatTurnStamp(monday)} start the migration`,
      `${formatTurnStamp(friday)} how did it go?`,
    ])
    expect(formatTurnStamp(monday)).toMatch(/^\[Mon 2026-11-30 09:15 /)
    expect(formatTurnStamp(friday)).toMatch(/^\[Fri 2026-12-04 21:42 /)
    // Friday's request still shows Monday's message with Monday's time.
    const sent = requests[1] ?? []
    expect(sent.filter((m) => m.role === 'user').map(text)).toEqual(users.map(text))
    // The assistant's own messages are not stamped.
    for (const m of agent.getContext().messages.filter((x) => x.role === 'assistant')) {
      expect(text(m)).toBe('ok')
    }
  })

  test('the system prompt keeps the day only, so it is the same all day', async () => {
    const { provider, requests } = recording(() => stubResponse({ content: 'ok' }))
    const agent = loop(stampingConfig(), provider, 'test:stamp-system')
    setSystemTime(new Date(2026, 11, 4, 9, 0))
    await agent.run('morning')
    setSystemTime(new Date(2026, 11, 4, 21, 42))
    await agent.run('evening')
    const systems = requests.map((r) =>
      r
        .filter((m) => m.role === 'system')
        .map(text)
        .join('\n'),
    )
    expect(systems[0]).toBe(systems[1] as string)
    expect(systems[0]).toContain('Current date: 2026-12-04 (Friday), timezone ')
    expect(systems[0]).not.toMatch(/\d{2}:\d{2}/)
  })

  test('tool results and loop nudges are not stamped; the user turn is stamped once', async () => {
    const { provider } = recording((n) =>
      n === 1
        ? stubResponse({
            tool_calls: [{ id: 'c1', name: 'noop', arguments: {} }],
            finish_reason: 'tool_calls',
          })
        : stubResponse({ content: 'done' }),
    )
    const agent = loop(stampingConfig(), provider, 'test:stamp-tools')
    await agent.run('go')
    const messages = agent.getContext().messages
    const stamped = messages.filter((m) => STAMP.test(text(m)))
    expect(stamped).toHaveLength(1)
    expect(stamped[0]?.role).toBe('user')
    const tool = messages.find((m) => m.role === 'tool')
    expect(tool).toBeDefined()
    expect(text(tool)).not.toMatch(STAMP)
  })

  test('a mid-run interjection gets the time it arrived, inside the nudge', async () => {
    let agent!: AgentLoop
    const start = new Date(2026, 11, 4, 21, 0)
    const later = new Date(2026, 11, 4, 21, 17)
    const { provider } = recording((n) => {
      if (n === 1) {
        setSystemTime(later)
        expect(agent.inject('also check the tests')).toBe(true)
        return stubResponse({
          tool_calls: [{ id: 'c1', name: 'noop', arguments: {} }],
          finish_reason: 'tool_calls',
        })
      }
      return stubResponse({ content: 'done' })
    })
    agent = loop(stampingConfig(), provider, 'test:stamp-inject')
    setSystemTime(start)
    await agent.run('work')
    const users = agent
      .getContext()
      .messages.filter((m) => m.role === 'user')
      .map(text)
    expect(users[0]).toBe(`${formatTurnStamp(start)} work`)
    const interjection = users.find((u) => u.includes('also check the tests'))
    expect(interjection).toStartWith('[System: The operator interjected')
    expect(interjection).toEndWith(`${formatTurnStamp(later)} also check the tests`)
  })

  test('planning mode wraps the stamped request', async () => {
    const { provider } = recording(() => stubResponse({ content: '1. plan' }))
    const agent = loop(stampingConfig(), provider, 'test:stamp-plan')
    await agent.run('ship it', { planningMode: true })
    const first = text(agent.getContext().messages.find((m) => m.role === 'user'))
    expect(first).toStartWith('[PLANNING MODE]')
    expect(first).toMatch(/\n\n\[(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [^\]]+\] ship it$/)
  })

  test('a turn that already carries a stamp is not stamped again', async () => {
    const { provider } = recording(() => stubResponse({ content: 'ok' }))
    const agent = loop(stampingConfig(), provider, 'test:stamp-twice')
    const replayed = '[Mon 2026-11-30 09:15 EST] start the migration'
    await agent.run(replayed)
    expect(text(agent.getContext().messages[0])).toBe(replayed)
  })

  test('turn_timestamps = false leaves turns and interjections as typed', async () => {
    let agent!: AgentLoop
    const { provider } = recording((n) => {
      if (n === 1) {
        agent.inject('and this')
        return stubResponse({
          tool_calls: [{ id: 'c1', name: 'noop', arguments: {} }],
          finish_reason: 'tool_calls',
        })
      }
      return stubResponse({ content: 'ok' })
    })
    agent = loop(stampingConfig(false), provider, 'test:stamp-off')
    await agent.run('hello')
    const users = agent
      .getContext()
      .messages.filter((m) => m.role === 'user')
      .map(text)
    expect(users[0]).toBe('hello')
    expect(users.some((u) => STAMP.test(u) || /\] and this$/.test(u))).toBe(false)
    expect(users.find((u) => u.includes('and this'))).toEndWith('\n\nand this')
  })
})

describe('memory extraction', () => {
  test('sees the words without the stamp, and still drops stamped scaffolding', async () => {
    let prompt = ''
    const provider: LLMProvider = {
      name: 'stub',
      async chat(req): Promise<ChatResponse> {
        prompt = text(req.messages[req.messages.length - 1])
        return stubResponse({ content: '[]' })
      },
    }
    const at = new Date('2026-12-05T02:42:00Z')
    await extractMemories(
      [
        { role: 'user', content: stampTurn('I prefer tea over coffee in the evenings', at) },
        { role: 'assistant', content: 'Noted, tea it is for the evenings from now on.' },
        { role: 'user', content: stampTurn('[report:notify] From Kira, reporting to you.', at) },
        { role: 'user', content: stampTurn('and I live in Pittsburgh, by the way', at) },
      ],
      provider,
      { minMessages: 1 },
    )
    expect(prompt).toContain('User: I prefer tea over coffee in the evenings')
    expect(prompt).toContain('User: and I live in Pittsburgh, by the way')
    expect(prompt).not.toContain('reporting to you')
    expect(prompt).not.toContain('2026-12-0')
  })
})
