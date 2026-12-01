import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { ConversationStore } from '../../src/conversation/store'
import { ClaudeOperator, type QueryFn } from '../../src/operator/claude'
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
    const query = (() =>
      (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sdk-1' } as unknown as SDKMessage
        markStarted()
        await gate
        yield {
          type: 'result',
          subtype: 'success',
          result: 'all done',
          num_turns: 1,
          usage: { input_tokens: 1, output_tokens: 1 },
        } as unknown as SDKMessage
      })()) as unknown as QueryFn
    const store = new ConversationStore(':memory:')
    const entries = new Map<string, string>()
    const op = new ClaudeOperator({
      config: makeConfig(makeWorkspace()),
      toolExecutor: makeExecutorWithNoop(),
      sessionId: 'discord:channel:1',
      localProvider: silentProvider,
      conversationStore: store,
      sessions: {
        get: (k) => entries.get(k),
        set: (k, v) => void entries.set(k, v),
        delete: (k) => void entries.delete(k),
      },
      queryFn: query,
    })

    const running = op.run('rebuild the index')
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
