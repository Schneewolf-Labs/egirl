import { describe, expect, test } from 'bun:test'
import { ConversationStore } from '../../src/conversation/store'
import { HostedSession } from '../../src/operator/hosted'
import type { Operator } from '../../src/operator/types'
import type { LLMProvider } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace } from '../agent/helpers'

/**
 * A hosted operator's harness keeps its own session, but egirl's mirror of the conversation
 * has the request as soon as the turn starts: a restart mid-turn does not lose it.
 */

const silentProvider: LLMProvider = {
  name: 'stub',
  chat: async () => ({ content: '', usage: { input_tokens: 0, output_tokens: 0 }, model: 'stub' }),
}

describe('hosted operator mirror', () => {
  test('the user message is stored before the harness answers, and the reply once after', async () => {
    let markStarted = () => {}
    const started = new Promise<void>((r) => {
      markStarted = r
    })
    let release = () => {}
    const gate = new Promise<void>((r) => {
      release = r
    })
    const store = new ConversationStore(':memory:')
    const owner = { interrupt: () => false, inject: () => false } as unknown as Operator
    const session = new HostedSession(
      {
        config: makeConfig(makeWorkspace()),
        toolExecutor: makeExecutorWithNoop(),
        sessionId: 'discord:channel:1',
        localProvider: silentProvider,
        conversationStore: store,
      },
      owner,
      'codex',
      128_000,
    )

    const running = session.run('rebuild the index', {}, async () => {
      markStarted()
      await gate
      return { content: 'all done', turns: 1, usage: { input_tokens: 1, output_tokens: 1 } }
    })
    await started
    expect(store.loadMessages('discord:channel:1')).toEqual([
      { role: 'user', content: 'rebuild the index' },
    ])

    release()
    await running
    expect(store.loadMessages('discord:channel:1')).toEqual([
      { role: 'user', content: 'rebuild the index' },
      { role: 'assistant', content: 'all done' },
    ])
  })
})
