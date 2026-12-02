/**
 * The local loop and a chat reaction that is the whole answer: an empty reply right after a
 * successful react is accepted, not nudged for text (ToolResult.canEndSilently). After a react on
 * a question, or after any other tool, the empty-after-tools nudge still applies.
 */
import { describe, expect, test } from 'bun:test'
import { AgentLoop } from '../../src/agent/loop'
import { REACT_TOOL_NAME, startReactReply } from '../../src/channels/react-reply'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace, stubResponse } from './helpers'

/** Calls `tool` once, then answers `then` every time after. */
function scripted(tool: string, then: string): { provider: LLMProvider; calls: () => number } {
  let calls = 0
  const provider: LLMProvider = {
    name: 'stub',
    async chat(req: ChatRequest): Promise<ChatResponse> {
      calls++
      if (calls === 1) {
        expect(req.tools?.map((t) => t.name)).toContain(REACT_TOOL_NAME)
        return stubResponse({
          tool_calls: [{ id: 'c1', name: tool, arguments: { emoji: '😂' } }],
        })
      }
      return stubResponse({ content: then })
    },
  }
  return { provider, calls: () => calls }
}

function agentWith(provider: LLMProvider, id: string): AgentLoop {
  return new AgentLoop({
    config: makeConfig(makeWorkspace()),
    toolExecutor: makeExecutorWithNoop(),
    localProvider: provider,
    sessionId: id,
  })
}

describe('react on the local loop', () => {
  test('an empty reply after a reaction ends the run with no nudge', async () => {
    const reacted: string[] = []
    const reactions = startReactReply(async (e) => {
      reacted.push(e)
    }, 'haha')
    const { provider, calls } = scripted(REACT_TOOL_NAME, '')
    const res = await agentWith(provider, 'test:react-silent').run('haha', {
      extraTools: reactions.tools,
    })
    expect(reacted).toEqual(['😂'])
    expect(calls()).toBe(2)
    expect(res.content).toBe('')
    expect(await reactions.settle(res.content, res.content)).toEqual({
      text: '',
      isReactOnly: true,
      isUnansweredQuestion: false,
    })
  })

  test('after a reaction to a question the empty reply is still nudged', async () => {
    const reactions = startReactReply(async () => {}, 'you there?')
    const { provider, calls } = scripted(REACT_TOOL_NAME, '')
    await agentWith(provider, 'test:react-question').run('you there?', {
      extraTools: reactions.tools,
    })
    expect(calls()).toBeGreaterThan(2)
  })

  test('after any other tool the empty reply is still nudged', async () => {
    const reactions = startReactReply(async () => {}, 'haha')
    const { provider, calls } = scripted('noop', '')
    await agentWith(provider, 'test:react-other').run('haha', { extraTools: reactions.tools })
    expect(calls()).toBeGreaterThan(2)
  })
})
