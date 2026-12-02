import { describe, expect, test } from 'bun:test'
import type { AgentContext } from '../../src/agent/context'
import { ConversationHistory } from '../../src/agent/history'
import { ConversationStore } from '../../src/conversation/store'
import type { ChatMessage } from '../../src/providers/types'

function pair(label: string): ChatMessage[] {
  return [
    { role: 'user', content: label },
    { role: 'assistant', content: 'noted' },
  ]
}

function context(): AgentContext {
  return {
    systemPrompt: '',
    stablePromptPrefix: '',
    volatilePromptSuffix: '',
    messages: [],
    workspaceDir: '',
    sessionId: 'test:extraction-window',
  }
}

describe('extraction windows', () => {
  test('counts user messages, leaves a short window pending and consumes it once', () => {
    const history = new ConversationHistory(null, 'test:extraction-window')
    const messages: ChatMessage[] = [
      { role: 'system', content: 'context' },
      ...pair('first'),
      { role: 'tool', content: 'result', tool_call_id: 'call-1' },
    ]
    expect(history.takeUnextracted(messages, 2)).toEqual([])
    expect(history.takeUnextracted(messages, 2)).toEqual([])
    messages.push(...pair('second'))
    expect(history.takeUnextracted(messages, 2)).toEqual(messages)
    expect(history.takeUnextracted(messages, 2)).toEqual([])

    const next = [...pair('third'), ...pair('fourth')]
    messages.push(...next)
    expect(history.takeUnextracted(messages, 2)).toEqual(next)
    expect(history.takeUnextracted(messages, 2)).toEqual([])
  })

  test('the one-argument API still consumes messages without a user threshold', () => {
    const history = new ConversationHistory(null, 'test:extraction-window')
    const messages: ChatMessage[] = [{ role: 'assistant', content: 'reply' }]
    expect(history.takeUnextracted(messages)).toEqual(messages)
    expect(history.takeUnextracted(messages)).toEqual([])
  })

  test('reset discards both consumed and pending history', () => {
    const history = new ConversationHistory(null, 'test:extraction-window')
    const old = [...pair('first'), ...pair('second')]
    expect(history.takeUnextracted(old, 2)).toEqual(old)
    old.push(...pair('pending'))
    expect(history.takeUnextracted(old, 2)).toEqual([])

    history.reset()
    const fresh = pair('after reset')
    expect(history.takeUnextracted(fresh, 2)).toEqual([])
    fresh.push(...pair('another new turn'))
    expect(history.takeUnextracted(fresh, 2)).toEqual(fresh)
    expect(history.takeUnextracted(fresh, 2)).toEqual([])
  })

  for (const source of ['seed', 'hydrate'] as const) {
    test(`${source} excludes existing messages and accumulates only new turns`, () => {
      const store = new ConversationStore(':memory:')
      try {
        const ctx = context()
        const history = new ConversationHistory(store, ctx.sessionId)
        const existing = [...pair('old first'), ...pair('old second')]
        if (source === 'seed') {
          history.seed(ctx, existing)
        } else {
          store.appendMessages(ctx.sessionId, existing)
          history.hydrate(ctx)
        }
        expect(history.takeUnextracted(ctx.messages, 2)).toEqual([])
        const fresh = pair('new first')
        ctx.messages.push(...fresh)
        expect(history.takeUnextracted(ctx.messages, 2)).toEqual([])
        const next = pair('new second')
        ctx.messages.push(...next)
        expect(history.takeUnextracted(ctx.messages, 2)).toEqual([...fresh, ...next])
        expect(history.takeUnextracted(ctx.messages, 2)).toEqual([])
      } finally {
        store.close()
      }
    })
  }

  test('rollover excludes the handoff and retires pending messages', () => {
    const history = new ConversationHistory(null, 'test:extraction-window')
    const old = [...pair('first'), ...pair('second')]
    expect(history.takeUnextracted(old, 2)).toEqual(old)
    old.push(...pair('pending'))
    expect(history.takeUnextracted(old, 2)).toEqual([])
    const record: ChatMessage = { role: 'user', content: '[System: Context rollover. Handoff]' }
    history.rollover(old, record)

    const fresh = pair('new first')
    const messages = [record, ...fresh]
    expect(history.takeUnextracted(messages, 2)).toEqual([])
    const next = pair('new second')
    messages.push(...next)
    expect(history.takeUnextracted(messages, 2)).toEqual([...fresh, ...next])
    expect(history.takeUnextracted(messages, 2)).toEqual([])
  })

  test('pruning consumed messages preserves the pending window', () => {
    const history = new ConversationHistory(null, 'test:extraction-window')
    let messages = [...pair('first'), ...pair('second')]
    expect(history.takeUnextracted(messages, 2)).toEqual(messages)
    const fresh = pair('pending')
    messages.push(...fresh)
    messages = history.prune(messages, messages.slice(0, 2))
    expect(history.takeUnextracted(messages, 2)).toEqual([])
    const next = pair('next')
    messages.push(...next)
    expect(history.takeUnextracted(messages, 2)).toEqual([...fresh, ...next])
    expect(history.takeUnextracted(messages, 2)).toEqual([])
  })
})
