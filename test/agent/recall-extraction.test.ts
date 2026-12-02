import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { AgentLoop } from '../../src/agent/loop'
import type { MemoryManager } from '../../src/memory'
import { getTextContent, type LLMProvider } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace, stubResponse } from './helpers'

const workspaces: string[] = []

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true })
})

const turn = (n: number): string =>
  `turn ${n}: I prefer explicit types and small functions in this project.`

describe('automatic extraction with proactive recall', () => {
  test('a recalled-memory message does not count as a user turn and is not mined', async () => {
    const workspace = makeWorkspace()
    workspaces.push(workspace)
    const config = makeConfig(workspace)
    config.memory.autoExtract = true
    config.memory.extractionMinMessages = 2
    config.memory.proactiveRetrieval = true
    const extractions: string[] = []
    const auxProvider: LLMProvider = {
      name: 'aux-stub',
      async chat(request) {
        extractions.push(request.messages.map((m) => getTextContent(m.content)).join('\n'))
        return stubResponse({ content: '[]' })
      },
    }
    const memory = {
      checkDuplicate: async () => undefined,
      set: async () => {},
      searchHybrid: async () => [
        {
          matchType: 'hybrid' as const,
          score: 0.9,
          memory: {
            id: 'm0',
            key: 'project/style',
            value: 'RECALLED-ONLY: prefers tabs',
            category: 'preference',
            source: 'manual',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        },
      ],
    } as unknown as MemoryManager
    const agent = new AgentLoop({
      config,
      toolExecutor: makeExecutorWithNoop(),
      sessionId: 'test:recall-extraction',
      localProvider: { name: 'reply-stub', chat: async () => stubResponse({ content: 'noted' }) },
      auxProvider,
      memory,
    })

    // One real user turn plus its recall: two user-role messages, one user turn.
    await agent.run(turn(1))
    expect(agent.getContext().messages.filter((m) => m.role === 'user')).toHaveLength(2)
    expect(extractions).toHaveLength(0)

    await agent.run(turn(2))
    expect(extractions).toHaveLength(1)
    expect(extractions[0]).toContain('turn 1:')
    expect(extractions[0]).toContain('turn 2:')
    // The recall is already stored; mining it again would store it a second time.
    expect(extractions[0]).not.toContain('RECALLED-ONLY')
  })
})
