/**
 * Missing-image recovery: a reply that shows a workspace image no tool made.
 *
 * Lily's send_selfie tool writes images/selfie-<stamp>.webp and hands back the markdown line to
 * put in the reply. After four real calls, the model wrote that line three times by itself with
 * fresh stamps and no tool call; no file existed, and Discord got the markdown as literal text.
 * The loop must hand such a reply back, let the retried turn call the tool, and keep the made-up
 * line out of history so it is not one more example to copy.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentLoop } from '../../src/agent/loop'
import { ConversationStore } from '../../src/conversation/store'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import type { ToolExecutor } from '../../src/tools'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig, makeWorkspace, stubResponse } from './helpers'

const FAKE = 'images/selfie-20261209T143614Z.webp'
const REAL = 'images/selfie-real.webp'
const NUDGE_MARK = 'no such file exists'

const stores: ConversationStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
})

/** A send_selfie stand-in: writes the image into the workspace and returns the line to use. */
function selfieExecutor(ws: string): ToolExecutor {
  const executor = createToolExecutor()
  executor.register({
    definition: {
      name: 'send_selfie',
      description: 'take a selfie',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => {
      mkdirSync(join(ws, 'images'), { recursive: true })
      writeFileSync(join(ws, REAL), 'webp')
      return {
        success: true,
        output: `Selfie ready. Put this exact line in your reply: ![selfie](${REAL})`,
      }
    },
  })
  return executor
}

function scripted(replies: Array<(req: ChatRequest) => ChatResponse>): {
  provider: LLMProvider
  requests: ChatRequest[]
} {
  const requests: ChatRequest[] = []
  const provider: LLMProvider = {
    name: 'stub',
    async chat(req: ChatRequest): Promise<ChatResponse> {
      requests.push(req)
      const next = replies[Math.min(requests.length, replies.length) - 1]
      if (!next) throw new Error('no scripted reply')
      return next(req)
    },
  }
  return { provider, requests }
}

function agentFor(ws: string, provider: LLMProvider, sessionId: string, store?: ConversationStore) {
  return new AgentLoop({
    config: makeConfig(ws),
    toolExecutor: selfieExecutor(ws),
    localProvider: provider,
    sessionId,
    ...(store && { conversationStore: store }),
  })
}

const text = (content: string) => () => stubResponse({ content })
const selfieCall = () =>
  stubResponse({
    tool_calls: [{ id: 'c1', name: 'send_selfie', arguments: {} }],
    finish_reason: 'tool_calls',
  })

describe('missing-image recovery', () => {
  test('a made-up image is handed back, and the retried turn calls the tool', async () => {
    const ws = makeWorkspace()
    const store = new ConversationStore(join(ws, 'conv.db'), { retentionDays: 1, maxMessages: 100 })
    stores.push(store)
    const { provider, requests } = scripted([
      text(`here's me ✨\n\n![selfie](${FAKE})`),
      selfieCall,
      text(`here's me ✨\n\n![selfie](${REAL})`),
    ])
    const result = await agentFor(ws, provider, 'test:fake-selfie', store).run('selfie pls')

    expect(requests).toHaveLength(3)
    const retried = JSON.stringify(requests[1]?.messages)
    expect(retried).toContain(NUDGE_MARK)
    expect(retried).toContain(FAKE)
    expect(result.content).toContain(`![selfie](${REAL})`)
    expect(result.content).not.toContain(FAKE)

    // Only the delivered exchange is stored: no made-up line, no nudge.
    const stored = store.loadMessages('test:fake-selfie').map((m) => JSON.stringify(m.content))
    expect(stored.some((t) => t.includes(FAKE))).toBe(false)
    expect(stored.some((t) => t.includes(NUDGE_MARK))).toBe(false)
    expect(stored.some((t) => t.includes(`![selfie](${REAL})`))).toBe(true)
  })

  test('an image that exists is accepted as is', async () => {
    const ws = makeWorkspace()
    mkdirSync(join(ws, 'images'), { recursive: true })
    writeFileSync(join(ws, REAL), 'webp')
    const { provider, requests } = scripted([text(`again: ![selfie](${REAL})`)])
    const result = await agentFor(ws, provider, 'test:real-selfie').run('that one again')
    expect(requests).toHaveLength(1)
    expect(result.content).toBe(`again: ![selfie](${REAL})`)
  })

  test('remote and inline images, and a bare path in prose, are left alone', async () => {
    const ws = makeWorkspace()
    const reply = [
      '![a](https://example.com/cat.png)',
      '![b](http://127.0.0.1:1/x.webp)',
      '![c](data:image/png;base64,iVBORw0KGgo=)',
      `the file would be at ${FAKE} if I had made it`,
    ].join('\n')
    const { provider, requests } = scripted([text(reply)])
    const result = await agentFor(ws, provider, 'test:not-local').run('hm')
    expect(requests).toHaveLength(1)
    expect(result.content).toBe(reply)
  })

  test('after the nudge cap it gives up, and the made-up image is removed from reply and history', async () => {
    const ws = makeWorkspace()
    const store = new ConversationStore(join(ws, 'conv.db'), { retentionDays: 1, maxMessages: 100 })
    stores.push(store)
    const { provider, requests } = scripted([text(`cute right?\n\n![selfie](${FAKE})`)])
    const result = await agentFor(ws, provider, 'test:stubborn', store).run('selfie pls')

    // 1 original + 3 nudged retries (default nudgeRetries).
    expect(requests).toHaveLength(4)
    expect(result.content).toBe('cute right?')
    const stored = store.loadMessages('test:stubborn').map((m) => JSON.stringify(m.content))
    expect(stored.some((t) => t.includes(FAKE))).toBe(false)
    expect(stored.some((t) => t.includes('cute right?'))).toBe(true)
  })
})
