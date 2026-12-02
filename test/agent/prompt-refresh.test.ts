import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { buildSystemPrompt } from '../../src/agent/context'
import { AgentLoop } from '../../src/agent/loop'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import type { Skill } from '../../src/skills/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace, stubResponse } from './helpers'

const workspaces: string[] = []

afterEach(() => {
  setSystemTime()
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true })
})

/** The system text of every request the loop sends, in order. */
function capturingProvider(reply?: (req: ChatRequest) => ChatResponse): {
  provider: LLMProvider
  systems: string[]
} {
  const systems: string[] = []
  const provider: LLMProvider = {
    name: 'stub',
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const system = req.messages[0]
      systems.push(system?.role === 'system' ? String(system.content) : '')
      return reply ? reply(req) : stubResponse({ content: 'ok' })
    },
  }
  return { provider, systems }
}

function setup(provider: LLMProvider) {
  const workspace = makeWorkspace()
  workspaces.push(workspace)
  writeFileSync(join(workspace, 'SOUL.md'), 'Original test persona.')
  writeFileSync(join(workspace, 'MEMORY.md'), 'Original working memory.')
  const config = makeConfig(workspace)
  const toolExecutor = makeExecutorWithNoop()
  const skills: Skill[] = [
    {
      name: 'test-review',
      description: 'Review the test plan.',
      content: 'Private skill body.',
      metadata: {},
      baseDir: workspace,
      enabled: true,
    },
  ]
  const additionalContext = 'Channel: local prompt refresh'
  const agent = new AgentLoop({
    config,
    toolExecutor,
    localProvider: provider,
    sessionId: 'test:local-prompt-refresh',
    skills,
    additionalContext,
  })
  return { agent, workspace, config, toolExecutor, skills, additionalContext }
}

describe('local loop prompt refresh', () => {
  test('a turn sees persona, working memory and date edits made since the last turn', async () => {
    setSystemTime(new Date(2026, 10, 30, 12))
    const { provider, systems } = capturingProvider()
    const { agent, workspace, config, toolExecutor, skills, additionalContext } = setup(provider)
    const context = agent.getContext()
    const messages = context.messages

    await agent.run('one')
    expect(systems[0]).toContain('Original test persona.')
    expect(systems[0]).toContain('Original working memory.')
    expect(systems[0]).toContain('Current date: 2026-11-30')

    context.conversationSummary = 'Retain this summary.'
    setSystemTime(new Date(2026, 11, 1, 12))
    writeFileSync(join(workspace, 'SOUL.md'), 'Updated persona.')
    writeFileSync(join(workspace, 'MEMORY.md'), 'Updated working memory.')
    await agent.run('two')

    expect(systems[1]).toContain('Updated persona.')
    expect(systems[1]).toContain('Updated working memory.')
    expect(systems[1]).toContain('Current date: 2026-12-01')
    expect(systems[1]).not.toContain('Original test persona.')
    expect(systems[1]).not.toContain('Original working memory.')
    expect(systems[1]).not.toContain('Current date: 2026-11-30')

    const expected = buildSystemPrompt(config, {
      tools: toolExecutor.getDefinitions(),
      skills,
      additionalContext,
    })
    expect(context.systemPrompt).toBe(expected.full)
    expect(context.stablePromptPrefix).toBe(expected.stable)
    expect(context.volatilePromptSuffix).toBe(expected.volatile)
    expect(agent.getContext()).toBe(context)
    expect(context.messages).toBe(messages)
    expect(context.conversationSummary).toBe('Retain this summary.')
    expect(messages).toEqual([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'two' },
      { role: 'assistant', content: 'ok' },
    ])
  })

  test('unchanged files give a byte-identical system prompt, so the KV cache prefix holds', async () => {
    setSystemTime(new Date(2026, 10, 30, 9))
    const { provider, systems } = capturingProvider()
    const { agent } = setup(provider)
    const stable = agent.getContext().stablePromptPrefix

    await agent.run('one')
    setSystemTime(new Date(2026, 10, 30, 23, 59))
    await agent.run('two')

    expect(systems).toHaveLength(2)
    expect(systems[1]).toBe(systems[0])
    expect(agent.getContext().stablePromptPrefix).toBe(stable)
  })

  test('a working-memory edit changes only the volatile suffix', async () => {
    const { provider, systems } = capturingProvider()
    const { agent, workspace } = setup(provider)

    await agent.run('one')
    const stable = agent.getContext().stablePromptPrefix
    writeFileSync(join(workspace, 'MEMORY.md'), 'Updated working memory.')
    await agent.run('two')

    expect(agent.getContext().stablePromptPrefix).toBe(stable)
    expect(systems[0]?.startsWith(stable)).toBe(true)
    expect(systems[1]?.startsWith(stable)).toBe(true)
    expect(systems[1]).not.toBe(systems[0])
  })

  test('an edit during a turn waits for the next turn, not the next inference step', async () => {
    let step = 0
    const { provider, systems } = capturingProvider(() => {
      step++
      if (step === 1) {
        return stubResponse({
          tool_calls: [{ id: 'call_1', name: 'noop', arguments: {} }],
          finish_reason: 'tool_calls',
        })
      }
      return stubResponse({ content: 'ok' })
    })
    const { agent, workspace } = setup(provider)
    const original = agent.getContext()
    // The tool round of the first turn edits the persona, as a model editing SOUL.md would.
    await agent.run('one', {
      events: {
        onToolCallStart: () => {
          writeFileSync(join(workspace, 'SOUL.md'), 'Persona edited mid-turn.')
        },
      },
    })

    expect(systems).toHaveLength(2)
    expect(systems[1]).toBe(systems[0])
    expect(systems[1]).not.toContain('Persona edited mid-turn.')

    await agent.run('two')
    expect(systems[2]).toContain('Persona edited mid-turn.')
    expect(agent.getContext()).toBe(original)
  })
})
