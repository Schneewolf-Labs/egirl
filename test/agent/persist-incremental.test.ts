import { describe, expect, test } from 'bun:test'
import { AgentLoop } from '../../src/agent/loop'
import { ConversationStore } from '../../src/conversation/store'
import type { ChatMessage, ChatRequest, LLMProvider } from '../../src/providers/types'
import { getTextContent } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace, stubResponse } from './helpers'

/**
 * A turn is written to the conversation store as it happens, not when the run ends. A process
 * restarted 77 minutes into a long Discord turn lost the request and every completed tool step,
 * and the next "continue" resumed an older, unrelated exchange.
 */

const call = (id: string, name: string) => ({ id, name, arguments: {} })

/** Plays the given tool rounds, then answers; records what each request carried. */
function scriptedProvider(rounds: string[][]): { provider: LLMProvider; requests: ChatRequest[] } {
  const requests: ChatRequest[] = []
  let n = 0
  const provider: LLMProvider = {
    name: 'stub',
    async chat(req: ChatRequest) {
      requests.push(req)
      const names = rounds[n++]
      if (!names) return stubResponse({ content: 'done' })
      return stubResponse({ tool_calls: names.map((name, i) => call(`c${n}_${i}`, name)) })
    },
  }
  return { provider, requests }
}

/** The noop tool, plus `long_step`, which runs until `release` is called. */
function executorWithLongStep(): {
  executor: ReturnType<typeof makeExecutorWithNoop>
  started: Promise<void>
  release: () => void
} {
  const executor = makeExecutorWithNoop()
  let markStarted = () => {}
  const started = new Promise<void>((r) => {
    markStarted = r
  })
  let release = () => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  executor.register({
    definition: {
      name: 'long_step',
      description: 'takes a long time',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => {
      markStarted()
      await gate
      return { success: true, output: 'long step finished' }
    },
  })
  return { executor, started, release }
}

function agent(store: ConversationStore, provider: LLMProvider, executor = makeExecutorWithNoop()) {
  return new AgentLoop({
    config: makeConfig(makeWorkspace()),
    toolExecutor: executor,
    localProvider: provider,
    sessionId: 'discord:channel:1',
    conversationStore: store,
  })
}

const shape = (m: ChatMessage) => [
  m.role,
  getTextContent(m.content),
  (m.tool_calls ?? []).map((c) => c.name).join(','),
]

describe('incremental turn persistence', () => {
  test('a restart mid-turn keeps the request and every completed tool round, and no dangling call', async () => {
    const store = new ConversationStore(':memory:')
    const { executor, started, release } = executorWithLongStep()
    const first = agent(store, scriptedProvider([['noop'], ['long_step']]).provider, executor)

    const running = first.run('port the decoder')
    await started

    // The process dies here. A fresh instance loads the same store.
    const stored = store.loadMessages('discord:channel:1')
    expect(stored.map(shape)).toEqual([
      ['user', 'port the decoder', ''],
      ['assistant', '', 'noop'],
      ['tool', 'ok', ''],
    ])
    expect(stored.some((m) => m.tool_calls?.some((c) => c.name === 'long_step'))).toBe(false)

    const after = scriptedProvider([])
    const restarted = agent(store, after.provider)
    expect(restarted.getContext().messages.map(shape)).toEqual(stored.map(shape))

    // The next run is told the last turn was cut off; the note itself is never stored.
    await restarted.run('continue')
    const sent = after.requests[0]?.messages.map((m) => getTextContent(m.content) ?? '') ?? []
    const note = sent.find((t) => t.includes('stopped after tool results came back'))
    expect(note).toBeDefined()
    expect(note).toContain("The operator's last request: port the decoder")
    expect(store.loadMessages('discord:channel:1').map(shape)).toEqual([
      ...stored.map(shape),
      ['user', 'continue', ''],
      ['assistant', 'done', ''],
    ])

    release()
    await running
  })

  test('a restart before the first model reply keeps the request, and the next run hears it', async () => {
    const store = new ConversationStore(':memory:')
    let markStarted = () => {}
    const started = new Promise<void>((r) => {
      markStarted = r
    })
    let release = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const slow: LLMProvider = {
      name: 'stub',
      async chat() {
        markStarted()
        await gate
        return stubResponse({ content: 'late' })
      },
    }
    const running = agent(store, slow).run('summarize the logs')
    await started

    expect(store.loadMessages('discord:channel:1').map(shape)).toEqual([
      ['user', 'summarize the logs', ''],
    ])

    const after = scriptedProvider([])
    await agent(store, after.provider).run('continue')
    const sent = after.requests[0]?.messages.map((m) => getTextContent(m.content) ?? '') ?? []
    expect(sent.some((t) => t.includes('stopped before you answered'))).toBe(true)

    release()
    await running
  })

  test('a complete run stores each message exactly once', async () => {
    const store = new ConversationStore(':memory:')
    const loop = agent(store, scriptedProvider([['noop'], ['noop', 'noop']]).provider)

    await loop.run('go')
    await loop.run('again')

    expect(store.loadMessages('discord:channel:1').map(shape)).toEqual([
      ['user', 'go', ''],
      ['assistant', '', 'noop'],
      ['tool', 'ok', ''],
      ['assistant', '', 'noop,noop'],
      ['tool', 'ok', ''],
      ['tool', 'ok', ''],
      // The second identical call is flagged as a repeat after its round.
      ['user', expect.stringContaining('[Warning:'), ''],
      ['assistant', 'done', ''],
      ['user', 'again', ''],
      ['assistant', 'done', ''],
    ])
  })
})
