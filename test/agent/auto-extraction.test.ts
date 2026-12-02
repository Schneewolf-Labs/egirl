import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'fs'
import { AgentLoop } from '../../src/agent/loop'
import type { AgentResponse } from '../../src/agent/types'
import type { MemoryManager } from '../../src/memory'
import { HostedSession } from '../../src/operator/hosted'
import { emptyOutcome } from '../../src/operator/hosted-types'
import type { Operator } from '../../src/operator/types'
import { getTextContent, type LLMProvider } from '../../src/providers/types'
import { makeConfig, makeExecutorWithNoop, makeWorkspace, stubResponse } from './helpers'

const workspaces: string[] = []

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true })
})

describe('automatic extraction across ordinary turns', () => {
  for (const mode of ['hosted', 'local'] as const) {
    for (const minMessages of [2, 3]) {
      test(`${mode} consumes ${minMessages}-user windows once even with empty results`, async () => {
        const workspace = makeWorkspace()
        workspaces.push(workspace)
        const config = makeConfig(workspace)
        config.local.isHosted = true
        config.memory.autoExtract = true
        config.memory.extractionMinMessages = minMessages
        const prompts: string[] = []
        const auxProvider: LLMProvider = {
          name: 'extraction-stub',
          async chat(request) {
            prompts.push(request.messages.map((m) => getTextContent(m.content)).join('\n'))
            return stubResponse({ content: '[]' })
          },
        }
        let writes = 0
        const memory = {
          checkDuplicate: async () => undefined,
          set: async () => {
            writes++
          },
        } as unknown as MemoryManager
        const deps = {
          config,
          toolExecutor: makeExecutorWithNoop(),
          sessionId: `test:extraction:${mode}:${minMessages}`,
          localProvider: {
            name: 'reply-stub',
            chat: async () => stubResponse({ content: 'noted' }),
          },
          auxProvider,
          memory,
        }
        let run: (message: string) => Promise<AgentResponse>
        if (mode === 'hosted') {
          const session = new HostedSession(deps, {} as Operator, 'codex', 200_000)
          run = (message) =>
            session.run(message, {}, async () => ({
              ...emptyOutcome(),
              content: 'noted',
              turns: 1,
              sawAssistant: true,
            }))
        } else {
          const agent = new AgentLoop(deps)
          run = (message) => agent.run(message)
        }

        for (let turn = 1; turn <= minMessages * 2; turn++) {
          await run(`turn ${turn}: I prefer explicit types and small functions in this project.`)
          expect(prompts).toHaveLength(Math.floor(turn / minMessages))
        }
        for (let turn = 1; turn <= minMessages * 2; turn++) {
          const window = turn <= minMessages ? 0 : 1
          expect(prompts[window]).toContain(`turn ${turn}:`)
          expect(prompts[1 - window]).not.toContain(`turn ${turn}:`)
        }
        await run('one more pending turn: keep using explicit types in this project.')
        expect(prompts).toHaveLength(2)
        expect(writes).toBe(0)
      })
    }
  }
})
