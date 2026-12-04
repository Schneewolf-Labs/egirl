import { afterEach, describe, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import type { MemoryManager } from '../../src/memory'
import { HostedSession } from '../../src/operator/hosted'
import { emptyOutcome } from '../../src/operator/hosted-types'
import type { Operator } from '../../src/operator/types'
import { createPermissionSupervisor } from '../../src/permissions/supervisor'
import { createProviderRegistry } from '../../src/providers'
import { createCodexProvider } from '../../src/providers/codex'
import { makeConfig, makeExecutorWithNoop, makeWorkspace } from '../agent/helpers'
import { fakeCodex } from '../providers/codex-fixture'

const workspaces: string[] = []
afterEach(() => {
  for (const path of workspaces.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('Codex side work', () => {
  test('hosted extraction uses the helper without changing the operator', async () => {
    const workspace = makeWorkspace()
    workspaces.push(workspace)
    const config = makeConfig(workspace)
    config.operator = { provider: 'codex', model: 'gpt-6-astra' }
    config.local.isCodex = true
    config.local.model = 'gpt-6.2-sol'
    config.memory.autoExtract = true
    const registry = createProviderRegistry(config)
    expect(registry.local.name).toBe('codex:gpt-6.2-sol')
    expect(registry.auxiliary).toBeUndefined()
    const server = fakeCodex({
      play(turn) {
        turn.text('[{"key":"style","value":"Use explicit types.","category":"preference"}]')
        turn.complete()
      },
    })
    registry.local = createCodexProvider(config.local.model, server)
    let stored: () => void = () => {}
    const written = new Promise<void>((resolve) => {
      stored = resolve
    })
    const keys: string[] = []
    const memory = {
      checkDuplicate: async () => undefined,
      set: async (key: string) => {
        keys.push(key)
        stored()
      },
    } as unknown as MemoryManager
    const session = new HostedSession(
      {
        config,
        toolExecutor: makeExecutorWithNoop(),
        sessionId: 'test:codex-helper',
        localProvider: registry.local,
        auxProvider: registry.auxiliary,
        memory,
      },
      {} as Operator,
      'codex',
      200_000,
    )
    let operatorTurns = 0
    const run = (text: string) =>
      session.run(text, {}, async () => {
        operatorTurns++
        return { ...emptyOutcome(), content: 'Noted.', turns: 1, sawAssistant: true }
      })
    await run('For this synthetic project, please use explicit types and small functions.')
    expect(server.connections).toHaveLength(0)
    await run('Please remember that preference when we next work on this synthetic project.')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        written,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('extraction did not finish')), 1000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
    expect(keys).toEqual(['auto/style'])
    expect(server.connections).toHaveLength(1)
    expect(server.closed).toEqual([true])
    expect(operatorTurns).toBe(2)
    expect(config.operator.model).toBe('gpt-6-astra')
    expect(server.sent.find((call) => call.method === 'thread/start')?.params.model).toBe(
      'gpt-6.2-sol',
    )
  })

  for (const mode of ['allow', 'malformed', 'failed'] as const) {
    test('unchanged permission supervisor handles helper ' + mode, async () => {
      const server = fakeCodex({
        play(turn) {
          turn.text(
            mode === 'malformed'
              ? 'not JSON'
              : '{"action":"allow","reason":"ordinary action","confidence":1}',
          )
          turn.complete(mode === 'failed' ? 'failed' : 'completed')
        },
      })
      const supervisor = createPermissionSupervisor({
        config: {
          mode: 'supervised',
          defaultAction: 'allow',
          thinkBeforeDeciding: true,
          minConfidence: 0.65,
          askUserBelowConfidence: false,
          readOnlyTier: false,
          memoryRecall: false,
          memoryWrite: false,
          policy: { allow: [], deny: [], askUser: [] },
        },
        localProvider: createCodexProvider('gpt-6.2-sol', server),
      })
      const decision = await supervisor.decide({
        backend: 'codex',
        kind: 'permission',
        originalTask: 'Fix synthetic tests',
        workingDir: '/synthetic',
        promptText: 'Allow a synthetic test command?',
      })
      expect(decision.action).toBe(mode === 'allow' ? 'allow' : 'deny')
      expect(server.connections).toHaveLength(1)
      expect(server.closed).toEqual([true])
    })
  }
})
