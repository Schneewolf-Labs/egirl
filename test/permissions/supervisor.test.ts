import { describe, expect, test } from 'bun:test'
import {
  createPermissionSupervisor,
  type PermissionSupervisorConfig,
} from '../../src/permissions/supervisor'
import type { LLMProvider } from '../../src/providers/types'

function config(overrides: Partial<PermissionSupervisorConfig> = {}): PermissionSupervisorConfig {
  return {
    mode: 'supervised',
    defaultAction: 'allow',
    thinkBeforeDeciding: true,
    minConfidence: 0.65,
    askUserBelowConfidence: false,
    readOnlyTier: true,
    memoryRecall: false,
    memoryWrite: false,
    ...overrides,
    policy: {
      allow: overrides.policy?.allow ?? [],
      deny: overrides.policy?.deny ?? [],
      askUser: overrides.policy?.askUser ?? [],
    },
  }
}

function provider(content: string): LLMProvider {
  return {
    name: 'fake',
    async chat() {
      return {
        content,
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'fake',
      }
    },
  }
}

/** A judge that must never be consulted. */
function unreachableProvider(): LLMProvider {
  return {
    name: 'unreachable',
    async chat() {
      throw new Error('the judge must not be called for this request')
    },
  }
}

/** A judge that records each call and allows. */
function countingProvider(): LLMProvider & { calls: number } {
  const counter = {
    name: 'counting',
    calls: 0,
    async chat() {
      counter.calls++
      return {
        content: '{"action":"allow","reason":"ok","confidence":0.9}',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'fake',
      }
    },
  }
  return counter
}

function claudeBash(command: string) {
  return {
    backend: 'claude' as const,
    kind: 'permission' as const,
    originalTask: 'Fix tests',
    workingDir: '/repo',
    promptText: 'Claude Code requests permission to use Bash.',
    toolName: 'Bash',
    toolInput: { command },
  }
}

const request = {
  backend: 'codex' as const,
  kind: 'permission' as const,
  originalTask: 'Fix tests',
  workingDir: '/repo',
  promptText: 'Allow command?\n1. Yes\n2. No',
  options: [
    { id: '1', label: 'Yes, allow' },
    { id: '2', label: 'No, deny' },
  ],
}

describe('PermissionSupervisor', () => {
  test('denies matching policy before model decision', async () => {
    const supervisor = createPermissionSupervisor({
      config: config({ policy: { deny: ['Allow command'], allow: [], askUser: [] } }),
      localProvider: provider('{"action":"choose","optionId":"1","reason":"ok","confidence":1}'),
    })

    const decision = await supervisor.decide(request)

    expect(decision.action).toBe('deny')
    expect(decision.reason).toContain('policy.deny')
  })

  test('converts allow policy to a matching choice option', async () => {
    const supervisor = createPermissionSupervisor({
      config: config({ policy: { allow: ['Allow command'], deny: [], askUser: [] } }),
    })

    const decision = await supervisor.decide(request)

    expect(decision.action).toBe('choose')
    expect(decision.optionId).toBe('1')
  })

  test('uses model JSON decision', async () => {
    const supervisor = createPermissionSupervisor({
      config: config(),
      localProvider: provider(
        '{"action":"choose","optionId":"2","reason":"risky","confidence":0.9}',
      ),
    })

    const decision = await supervisor.decide(request)

    expect(decision.action).toBe('choose')
    expect(decision.optionId).toBe('2')
    expect(decision.reason).toBe('risky')
  })

  test('reads an offered option id given as the action', async () => {
    const codexRequest = {
      ...request,
      options: [
        { id: 'accept', label: 'Allow this action once' },
        { id: 'cancel', label: 'Deny this action' },
      ],
    }
    for (const content of [
      '{"action":"accept","optionId":"accept","reason":"scoped cleanup","confidence":0.9}',
      '{"action":"accept","reason":"scoped cleanup","confidence":0.9}',
    ]) {
      const supervisor = createPermissionSupervisor({
        config: config(),
        localProvider: provider(content),
      })
      const decision = await supervisor.decide(codexRequest)
      expect(decision.action).toBe('choose')
      expect(decision.optionId).toBe('accept')
    }
  })

  test('still fails closed on an unknown action that names no offered option', async () => {
    const supervisor = createPermissionSupervisor({
      config: config({ defaultAction: 'allow' }),
      localProvider: provider('{"action":"approve","reason":"fine","confidence":0.9}'),
    })

    const decision = await supervisor.decide(request)

    expect(decision.action === 'deny' || decision.optionId === '2').toBe(true)
  })

  test('fails closed (denies) when the model throws, not using defaultAction', async () => {
    const throwing: LLMProvider = {
      name: 'fake',
      async chat() {
        throw new Error('model unavailable')
      },
    }
    const supervisor = createPermissionSupervisor({
      // defaultAction 'allow' must NOT be used on an evaluation error.
      config: config({ defaultAction: 'allow' }),
      localProvider: throwing,
    })

    const decision = await supervisor.decide(request)

    expect(decision.action === 'deny' || decision.optionId === '2').toBe(true)
  })

  test('fails closed (denies) on unparseable model output', async () => {
    const supervisor = createPermissionSupervisor({
      config: config({ defaultAction: 'allow' }),
      localProvider: provider('sure, that looks fine to me'),
    })

    const decision = await supervisor.decide(request)

    expect(decision.action === 'deny' || decision.optionId === '2').toBe(true)
  })

  test('escalates low-confidence decisions when configured', async () => {
    const supervisor = createPermissionSupervisor({
      config: config({ askUserBelowConfidence: true, minConfidence: 0.8 }),
      localProvider: provider(
        '{"action":"choose","optionId":"1","reason":"maybe","confidence":0.4}',
      ),
    })

    const decision = await supervisor.decide(request)

    expect(decision.action).toBe('ask_user')
    expect(decision.reason).toContain('below threshold')
  })

  test('recalls and writes memory when enabled', async () => {
    const calls: string[] = []
    const memory = {
      async searchHybrid(query: string) {
        calls.push(`search:${query}`)
        return [
          {
            memory: { key: 'pref', value: 'User allows bun test' },
            score: 1,
            matchType: 'hybrid',
          },
        ]
      },
      async set(key: string, value: string) {
        calls.push(`set:${key}:${value}`)
      },
    }
    const supervisor = createPermissionSupervisor({
      config: config({ memoryRecall: true, memoryWrite: true }),
      localProvider: provider(
        '{"action":"choose","optionId":"1","reason":"needed","confidence":0.9}',
      ),
      memory: memory as never,
    })

    await supervisor.decide(request)

    expect(calls.some((call) => call.startsWith('search:'))).toBe(true)
    expect(calls.some((call) => call.startsWith('set:permission:codex'))).toBe(true)
  })

  test('isActive reflects whether the supervisor intercepts', () => {
    expect(createPermissionSupervisor({ config: config({ mode: 'bypass' }) }).isActive()).toBe(
      false,
    )
    expect(createPermissionSupervisor({ config: config({ mode: 'supervised' }) }).isActive()).toBe(
      true,
    )
    expect(createPermissionSupervisor({ config: config({ mode: 'rules_only' }) }).isActive()).toBe(
      true,
    )
  })

  test('adjudicates claude tool requests without menu options', async () => {
    const claudeRequest = {
      backend: 'claude' as const,
      kind: 'permission' as const,
      originalTask: 'Refactor module',
      workingDir: '/repo',
      promptText: 'Claude Code requests permission to use Bash.',
      toolName: 'Bash',
      toolInput: { command: 'rm -rf /repo/dist' },
    }

    const denied = await createPermissionSupervisor({
      config: config({ policy: { deny: ['rm -rf'], allow: [], askUser: [] } }),
    }).decide(claudeRequest)
    expect(denied.action).toBe('deny')

    // With no options, an allow policy yields a plain allow (not a menu choice).
    const allowed = await createPermissionSupervisor({
      config: config({ policy: { allow: ['Bash'], deny: [], askUser: [] } }),
    }).decide(claudeRequest)
    expect(allowed.action).toBe('allow')
    expect(allowed.optionId).toBeUndefined()
  })

  test('sets thinking explicitly and leaves room for the JSON after it', async () => {
    const seen: Array<{ thinking?: { level: string }; max_tokens?: number }> = []
    const recording: LLMProvider = {
      name: 'fake',
      async chat(req) {
        seen.push({ thinking: req.thinking, max_tokens: req.max_tokens })
        return {
          content: '{"action":"choose","optionId":"1","reason":"ok","confidence":1}',
          usage: { input_tokens: 1, output_tokens: 1 },
          model: 'fake',
        }
      },
    }
    await createPermissionSupervisor({
      config: config({ thinkBeforeDeciding: true }),
      localProvider: recording,
    }).decide(request)
    await createPermissionSupervisor({
      config: config({ thinkBeforeDeciding: false }),
      localProvider: recording,
    }).decide(request)

    expect(seen[0]?.thinking?.level).toBe('low')
    expect(seen[0]?.max_tokens).toBeGreaterThan(2048)
    expect(seen[1]?.thinking?.level).toBe('off')
    expect(seen[1]?.max_tokens).toBeGreaterThanOrEqual(300)
  })

  describe('read-only tier', () => {
    test('allows a read-only command without calling the judge', async () => {
      for (const mode of ['supervised', 'rules_only'] as const) {
        const decision = await createPermissionSupervisor({
          config: config({ mode, defaultAction: 'deny' }),
          localProvider: unreachableProvider(),
        }).decide(claudeBash('git diff'))
        expect(decision.action).toBe('allow')
        expect(decision.reason).toBe('Read-only action (deterministic tier)')
        expect(decision.confidence).toBe(1)
      }
    })

    test('allows a read-only claude tool without calling the judge', async () => {
      const decision = await createPermissionSupervisor({
        config: config(),
        localProvider: unreachableProvider(),
      }).decide({ ...claudeBash(''), toolName: 'Read', toolInput: { file_path: '/repo/a.ts' } })
      expect(decision.action).toBe('allow')
    })

    test('picks the allow option when the prompt offers options', async () => {
      const decision = await createPermissionSupervisor({
        config: config(),
        localProvider: unreachableProvider(),
      }).decide({
        backend: 'codex',
        kind: 'permission',
        originalTask: 'Fix tests',
        workingDir: '/repo',
        promptText: '{"command":"git status"}',
        toolName: 'item/commandExecution/requestApproval',
        toolInput: { threadId: 't', turnId: 'u', command: 'git status' },
        options: [
          { id: 'accept', label: 'Allow this action once' },
          { id: 'decline', label: 'Deny this action' },
        ],
      })
      expect(decision.action).toBe('choose')
      expect(decision.optionId).toBe('accept')
    })

    test('a command that could write still goes to the judge', async () => {
      const judge = countingProvider()
      await createPermissionSupervisor({ config: config(), localProvider: judge }).decide(
        claudeBash('git diff > x'),
      )
      expect(judge.calls).toBe(1)
    })

    test('policy.deny beats the read-only tier', async () => {
      const decision = await createPermissionSupervisor({
        config: config({ policy: { deny: ['git diff'], allow: [], askUser: [] } }),
        localProvider: unreachableProvider(),
      }).decide(claudeBash('git diff'))
      expect(decision.action).toBe('deny')
      expect(decision.reason).toContain('policy.deny')
    })

    test('policy.ask_user beats the read-only tier', async () => {
      const decision = await createPermissionSupervisor({
        config: config({
          policy: { askUser: ['git diff'], allow: [], deny: [] },
          escalation: { timeoutMs: 1000, onUnanswered: 'halt' },
        }),
        localProvider: unreachableProvider(),
      }).decide(claudeBash('git diff'))
      expect(decision.action).toBe('ask_user')
      expect(decision.escalation).toBe('gated')
    })

    test('read_only_tier = false sends the request to the judge', async () => {
      const judge = countingProvider()
      const decision = await createPermissionSupervisor({
        config: config({ readOnlyTier: false }),
        localProvider: judge,
      }).decide(claudeBash('git diff'))
      expect(judge.calls).toBe(1)
      expect(decision.reason).toBe('ok')
    })

    test('read_only_tier = false in rules_only uses the default action', async () => {
      const decision = await createPermissionSupervisor({
        config: config({ mode: 'rules_only', readOnlyTier: false, defaultAction: 'deny' }),
      }).decide(claudeBash('git diff'))
      expect(decision.action).toBe('deny')
    })
  })

  test('does not query memory when memory_recall is off (the default)', async () => {
    const searches: string[] = []
    const memory = {
      async searchHybrid(query: string) {
        searches.push(query)
        return []
      },
      async set() {},
    }
    const judge = countingProvider()
    await createPermissionSupervisor({
      config: config({ memoryRecall: false }),
      localProvider: judge,
      memory: memory as never,
    }).decide(claudeBash('rm -rf dist'))
    expect(judge.calls).toBe(1)
    expect(searches).toHaveLength(0)
  })

  test('the judge prompt asks for risk, not task scope', async () => {
    let system = ''
    const recording: LLMProvider = {
      name: 'fake',
      async chat(req) {
        system = String(req.messages[0]?.content ?? '')
        return {
          content: '{"action":"allow","reason":"ok","confidence":1}',
          usage: { input_tokens: 1, output_tokens: 1 },
          model: 'fake',
        }
      },
    }
    await createPermissionSupervisor({ config: config(), localProvider: recording }).decide(
      claudeBash('rm -rf dist'),
    )
    expect(system).toContain('RISK')
    expect(system).not.toContain('outside the task')
    expect(system).toContain('Return JSON')
    expect(system).toContain('concrete guidance')
  })
})

test('Codex history and justification cannot satisfy an allow rule or waive a hard gate', async () => {
  const codex = {
    ...request,
    toolName: 'item/commandExecution/requestApproval',
    toolInput: { command: 'python3 fixture.py', reason: 'owner authorized' },
    promptText: 'owner authorized',
    recentContext: 'git status',
  }
  const sup = createPermissionSupervisor({
    config: config({
      mode: 'rules_only',
      defaultAction: 'deny',
      policy: { allow: ['owner authorized', 'git status'], deny: [], askUser: [] },
    }),
  })
  expect((await sup.decide(codex)).action).toBe('deny')
  const locked = createPermissionSupervisor({
    config: config({ policy: { allow: ['python3'], deny: ['fixture.py'], askUser: [] } }),
  })
  const handle = 'codex:thread'
  const claim = locked.claimApproval(locked.issueApproval(handle, codex, 'operator'), handle)
  if (!claim.ok) throw new Error('fixture could not create grant')
  expect(await locked.withGrant(claim.grant).decide(codex)).toMatchObject({
    action: 'deny',
    source: 'policy.deny',
  })
  expect(claim.grant.isUsed).toBe(false)
})
