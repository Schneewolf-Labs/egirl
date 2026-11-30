import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, PermissionResult, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { ApprovalStore, requestFingerprint, requestSubject } from '../../src/permissions/grants'
import {
  createPermissionSupervisor,
  type EscalationConfig,
  type PermissionApprover,
  type PermissionRequest,
  type PermissionSupervisor,
  type PermissionSupervisorConfig,
} from '../../src/permissions/supervisor'
import type { LLMProvider } from '../../src/providers/types'
import { runClaudeSession } from '../../src/tools/builtin/code-agent/claude'
import { shouldFailover } from '../../src/tools/builtin/code-agent/failover'
import { createCodeAgentTool } from '../../src/tools/builtin/code-agent/index'
import { TIMEOUT_PREFIX } from '../../src/tools/builtin/code-agent/timeout-report'

function config(
  overrides: Partial<PermissionSupervisorConfig> & { askUser?: string[]; deny?: string[] } = {},
): PermissionSupervisorConfig {
  const { askUser = [], deny = [], ...rest } = overrides
  return {
    mode: 'supervised',
    defaultAction: 'allow',
    thinkBeforeDeciding: false,
    minConfidence: 0.65,
    askUserBelowConfidence: false,
    readOnlyTier: true,
    memoryRecall: false,
    memoryWrite: false,
    policy: { allow: [], deny, askUser },
    ...rest,
  }
}

/** A judge that always answers `ask_user`, counting its calls. */
function escalatingJudge(): LLMProvider & { calls: number } {
  const judge = {
    name: 'escalating',
    calls: 0,
    async chat() {
      judge.calls++
      return {
        content: '{"action":"ask_user","reason":"pushes to a shared remote","confidence":0.9}',
        usage: { input_tokens: 1, output_tokens: 1 },
        model: 'fake',
      }
    },
  }
  return judge
}

function bash(command: string, description = 'run it'): PermissionRequest {
  return {
    backend: 'claude',
    kind: 'permission',
    originalTask: 'Ship it',
    workingDir: '/repo',
    promptText: 'Claude Code requests permission to use Bash.',
    toolName: 'Bash',
    toolInput: { command, description },
  }
}

function recordingApprover(answer: 'allow' | 'deny' | undefined): PermissionApprover & {
  calls: number
} {
  const approver = Object.assign(
    async () => {
      approver.calls++
      return answer
    },
    { calls: 0 },
  )
  return approver
}

const HALT: EscalationConfig = { timeoutMs: 1000, onUnanswered: 'halt' }

describe('gated requests go to a human', () => {
  test('no approver, on_unanswered continue: a plain deny that says to carry on', async () => {
    const decision = await createPermissionSupervisor({
      config: config({ askUser: ['git push'] }),
    }).decide(bash('git push origin main'))
    expect(decision.action).toBe('deny')
    expect(decision.escalation).toBeUndefined()
    expect(decision.reason).toContain('Do not retry it')
    expect(decision.reason).toContain('continue')
  })

  test('a plain deny reaches Claude without interrupting the run', async () => {
    const sup = createPermissionSupervisor({ config: config({ askUser: ['git push'] }) })
    const escalated: unknown[] = []
    const { buildCanUseTool } = await import('../../src/tools/builtin/code-agent/claude')
    const canUseTool = buildCanUseTool(sup, 'Ship it', '/repo', (e) => escalated.push(e))
    const result = (await canUseTool('Bash', { command: 'git push origin main' }, {
      signal: new AbortController().signal,
      toolUseID: 't1',
    } as Parameters<typeof canUseTool>[2])) as { behavior: string; interrupt?: boolean }
    expect(result.behavior).toBe('deny')
    expect(result.interrupt).toBeUndefined()
    expect(escalated).toEqual([])
  })

  test('on_unanswered halt: the decision stops the run, marked gated', async () => {
    const decision = await createPermissionSupervisor({
      config: config({ askUser: ['git push'], escalation: HALT }),
    }).decide(bash('git push origin main'))
    expect(decision.action).toBe('ask_user')
    expect(decision.escalation).toBe('gated')
  })

  test('mode ask_user is gated too', async () => {
    const decision = await createPermissionSupervisor({
      config: config({ mode: 'ask_user', escalation: HALT }),
    }).decide(bash('make'))
    expect(decision.escalation).toBe('gated')
  })

  test('mode ask_user: policy.deny wins before the approver is asked', async () => {
    const approver = recordingApprover('allow')
    const decision = await createPermissionSupervisor({
      config: config({ mode: 'ask_user', deny: ['rm -rf'] }),
      approver,
    }).decide(bash('rm -rf /'))
    expect(decision.action).toBe('deny')
    expect(decision.reason).toContain('policy.deny')
    expect(approver.calls).toBe(0)
  })

  test('the approver answers allow and deny; unanswered follows on_unanswered', async () => {
    const run = async (answer: 'allow' | 'deny' | undefined, escalation?: EscalationConfig) => {
      const approver = recordingApprover(answer)
      const decision = await createPermissionSupervisor({
        config: config({ askUser: ['git push'], ...(escalation && { escalation }) }),
        approver,
      }).decide(bash('git push origin main'))
      expect(approver.calls).toBe(1)
      return decision
    }
    expect((await run('allow')).action).toBe('allow')
    const denied = await run('deny')
    expect(denied.action).toBe('deny')
    expect(denied.reason).toContain('The user denied')
    const timedOut = await run(undefined)
    expect(timedOut.action).toBe('deny')
    expect(timedOut.reason).toContain('Nobody approved it within')
    expect((await run(undefined, HALT)).escalation).toBe('gated')
  })

  test('the wait on a human is reported, so the run can pause its clocks', async () => {
    const waits: boolean[] = []
    await createPermissionSupervisor({
      config: config({ askUser: ['git push'] }),
      approver: recordingApprover('allow'),
    }).decide(bash('git push'), { onHumanWait: (isWaiting) => waits.push(isWaiting) })
    expect(waits).toEqual([true, false])
  })
})

describe('the judge escalates to the operator', () => {
  test('judge ask_user is an operator escalation and never reaches the approver', async () => {
    const approver = recordingApprover('allow')
    const decision = await createPermissionSupervisor({
      config: config(),
      localProvider: escalatingJudge(),
      approver,
    }).decide(bash('git push origin main'))
    expect(decision.action).toBe('ask_user')
    expect(decision.escalation).toBe('operator')
    expect(approver.calls).toBe(0)
  })

  test('below-confidence ask_user is an operator escalation too', async () => {
    const lowConfidence: LLMProvider = {
      name: 'unsure',
      async chat() {
        return {
          content: '{"action":"allow","reason":"maybe","confidence":0.2}',
          usage: { input_tokens: 1, output_tokens: 1 },
          model: 'fake',
        }
      },
    }
    const approver = recordingApprover('allow')
    const decision = await createPermissionSupervisor({
      config: config({ askUserBelowConfidence: true }),
      localProvider: lowConfidence,
      approver,
    }).decide(bash('rm -rf dist'))
    expect(decision.escalation).toBe('operator')
    expect(approver.calls).toBe(0)
  })
})

describe('operator approvals', () => {
  const SESSION = 'claude:s-1'

  function approved(sup: PermissionSupervisor, request: PermissionRequest): PermissionSupervisor {
    const id = sup.issueApproval(SESSION, request, 'operator')
    const claim = sup.claimApproval(id, SESSION)
    if (!claim.ok) throw new Error(claim.error)
    return sup.withGrant(claim.grant)
  }

  test('allows the matching request once, without the judge, and not a second time', async () => {
    const judge = escalatingJudge()
    const sup = createPermissionSupervisor({ config: config(), localProvider: judge })
    const resumed = approved(sup, bash('git push origin main'))

    // Claude re-issues the same command with a different description: still the same request.
    const first = await resumed.decide(bash('git push origin main', 'push the branch'))
    expect(first.action).toBe('allow')
    expect(first.reason).toContain('Approved by the operator')
    expect(judge.calls).toBe(0)

    const second = await resumed.decide(bash('git push origin main'))
    expect(second.escalation).toBe('operator')
    expect(judge.calls).toBe(1)
  })

  test('a different command is not covered', async () => {
    const judge = escalatingJudge()
    const sup = createPermissionSupervisor({ config: config(), localProvider: judge })
    const decision = await approved(sup, bash('git push origin main')).decide(
      bash('git push --force origin main'),
    )
    expect(decision.escalation).toBe('operator')
    expect(judge.calls).toBe(1)
  })

  test('policy.deny beats an approval', async () => {
    const sup = createPermissionSupervisor({
      config: config({ deny: ['git push'] }),
      localProvider: escalatingJudge(),
    })
    const decision = await approved(sup, bash('git push origin main')).decide(
      bash('git push origin main'),
    )
    expect(decision.action).toBe('deny')
    expect(decision.reason).toContain('policy.deny')
  })

  test('gating beats an approval', async () => {
    const sup = createPermissionSupervisor({
      config: config({ askUser: ['git push'], escalation: HALT }),
    })
    const decision = await approved(sup, bash('git push origin main')).decide(
      bash('git push origin main'),
    )
    expect(decision.escalation).toBe('gated')
  })

  test('a claim is refused for another session, a gated id, a used id, or an expired one', () => {
    let now = 0
    const store = new ApprovalStore(1000, () => now)
    const request = bash('git push')

    const id = store.issue(SESSION, request, 'operator')
    expect(store.claim(id, 'claude:other')).toMatchObject({ ok: false })
    expect(store.claim(id, SESSION).ok).toBe(true)
    expect(store.claim(id, SESSION)).toMatchObject({ ok: false })

    const gated = store.issue(SESSION, request, 'gated')
    const refused = store.claim(gated, SESSION)
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.error).toContain('only the user can approve')

    const old = store.issue(SESSION, request, 'operator')
    now = 2000
    expect(store.claim(old, SESSION)).toMatchObject({ ok: false })
  })
})

describe('request fingerprint', () => {
  test('a Bash description does not change it; the command does', () => {
    expect(requestFingerprint(bash('ls', 'a'))).toBe(requestFingerprint(bash('ls', 'b')))
    expect(requestFingerprint(bash('ls'))).not.toBe(requestFingerprint(bash('ls -a')))
  })

  test('file tools by path, web tools by url or query, codex by command', () => {
    expect(requestSubject({ file_path: '/a.ts', content: 'x' })).toBe('file_path:/a.ts')
    expect(requestSubject({ url: 'https://x.test', prompt: 'p' })).toBe('url:https://x.test')
    expect(requestSubject({ query: 'bun', allowed_domains: [] })).toBe('query:bun')
    expect(requestSubject({ threadId: 't1', turnId: 'u1', command: ['git', 'push'] })).toBe(
      'command:git push',
    )
  })

  test('anything else is its input with keys sorted and per-turn ids dropped', () => {
    expect(requestSubject({ b: 1, a: { d: 2, c: 3 }, turnId: 'x' })).toBe(
      requestSubject({ a: { c: 3, d: 2 }, b: 1, turnId: 'y' }),
    )
  })
})

// --- Through the Claude backend -------------------------------------------------

type FakeQuery = Parameters<typeof runClaudeSession>[5]

/** Session s-1 asks permission for one Bash command, then reports what it was told. */
function askingQuery(command: string): FakeQuery {
  return (({ options }: { options: Options }) =>
    (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 's-1' } as unknown as SDKMessage
      const answer = (await options.canUseTool?.('Bash', { command, description: 'push' }, {
        signal: new AbortController().signal,
        toolUseID: 't1',
      } as never)) as PermissionResult
      if (answer.behavior === 'deny' && answer.interrupt) {
        throw new Error('Claude Code process aborted by user')
      }
      yield {
        type: 'result',
        result: `answer: ${answer.behavior}`,
        num_turns: 1,
      } as unknown as SDKMessage
    })()) as unknown as FakeQuery
}

function claudeRun(sup: PermissionSupervisor, query: FakeQuery, idleTimeoutMs = 60_000) {
  const dir = mkdtempSync(join(tmpdir(), 'egirl-escalation-'))
  return runClaudeSession(
    {
      permissionMode: 'default',
      workingDir: dir,
      timeoutMs: 60_000,
      idleTimeoutMs,
      permissionSupervisor: sup,
    },
    'Ship it',
    dir,
    [],
    {},
    query,
  )
}

describe('claude backend', () => {
  test('a judge escalation pauses with an approval id and the resume handle', async () => {
    const sup = createPermissionSupervisor({ config: config(), localProvider: escalatingJudge() })
    const result = await claudeRun(sup, askingQuery('git push origin main'))
    expect(result.success).toBe(false)
    expect(result.output).toStartWith(
      'Paused: the code agent wants approval for Bash: `git push origin main`',
    )
    expect(result.output).toContain('Supervisor: pushes to a shared remote.')
    const id = result.output.match(/Approval id: (apr-[0-9a-f]+)\./)?.[1]
    expect(id).toBeDefined()
    expect(result.output).toContain(
      `code_agent({resume_session: "claude:s-1", approve: "${id}", task: "continue"})`,
    )
    expect(result.output).toContain('ask it with report first')
    expect(shouldFailover(result)).toBe(false)

    // The id works once, for this session.
    const claim = sup.claimApproval(id ?? '', 'claude:s-1')
    expect(claim.ok).toBe(true)
    if (!claim.ok) return
    const resumed = await claudeRun(sup.withGrant(claim.grant), askingQuery('git push origin main'))
    expect(resumed.success).toBe(true)
    expect(resumed.output).toStartWith('answer: allow')
  })

  test('a gated halt is resumable but says only the user can approve', async () => {
    const sup = createPermissionSupervisor({
      config: config({ askUser: ['git push'], escalation: HALT }),
    })
    const result = await claudeRun(sup, askingQuery('git push origin main'))
    expect(result.success).toBe(false)
    expect(result.output).toStartWith('Paused:')
    expect(result.output).toContain('Only the user can approve this')
    expect(result.output).toContain('resume_session: "claude:s-1"')
    expect(result.output).not.toContain('approve:')
  })

  test('the stall clock does not fire while a human decides', async () => {
    const slowApprover: PermissionApprover = async () => {
      await Bun.sleep(200)
      return 'allow'
    }
    const sup = createPermissionSupervisor({
      config: config({ askUser: ['git push'] }),
      approver: slowApprover,
    })
    const result = await claudeRun(sup, askingQuery('git push origin main'), 50)
    expect(result.output.startsWith(TIMEOUT_PREFIX)).toBe(false)
    expect(result.success).toBe(true)
    expect(result.output).toStartWith('answer: allow')
  })
})

describe('code_agent approve param', () => {
  function tool(sup: PermissionSupervisor) {
    return createCodeAgentTool({
      provider: 'claude',
      permissionMode: 'default',
      workingDir: tmpdir(),
      permissionSupervisor: sup,
    })
  }

  test('needs resume_session', async () => {
    const sup = createPermissionSupervisor({ config: config() })
    const result = await tool(sup).execute({ task: 'continue', approve: 'apr-1' }, tmpdir())
    expect(result.success).toBe(false)
    expect(result.output).toContain('approve needs resume_session')
  })

  test('refuses a gated id and an id from another session', async () => {
    const sup = createPermissionSupervisor({ config: config() })
    const gated = sup.issueApproval('claude:s-1', bash('git push'), 'gated')
    const refused = await tool(sup).execute(
      { task: 'continue', resume_session: 'claude:s-1', approve: gated },
      tmpdir(),
    )
    expect(refused.success).toBe(false)
    expect(refused.output).toContain('only the user can approve')

    const id = sup.issueApproval('claude:s-1', bash('git push'), 'operator')
    const foreign = await tool(sup).execute(
      { task: 'continue', resume_session: 'claude:s-2', approve: id },
      tmpdir(),
    )
    expect(foreign.success).toBe(false)
    expect(foreign.output).toContain('was issued for session claude:s-1')
  })
})
