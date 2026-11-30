import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, PermissionResult, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { channelApprover } from '../../src/permissions/channel-approver'
import { consoleApprover } from '../../src/permissions/console-approver'
import { firstAnswer, labeled } from '../../src/permissions/first-answer'
import { HumanDecisionLog } from '../../src/permissions/human-decisions'
import {
  createPermissionSupervisor,
  type PermissionApprover,
  type PermissionRequest,
  type PermissionSupervisorConfig,
} from '../../src/permissions/supervisor'
import { ReplyBroker } from '../../src/report/broker'
import { ConsoleInbox } from '../../src/report/console-channel'
import { runClaudeSession } from '../../src/tools/builtin/code-agent/claude'

/**
 * What a human decided during a code_agent run comes back in its result, naming who answered:
 * an operator that cannot see the approval wait otherwise reports that the gate never fired.
 */

function config(
  escalation: PermissionSupervisorConfig['escalation'] = {
    timeoutMs: 1000,
    onUnanswered: 'continue',
  },
): PermissionSupervisorConfig {
  return {
    mode: 'supervised',
    defaultAction: 'allow',
    thinkBeforeDeciding: false,
    minConfidence: 0.65,
    askUserBelowConfidence: false,
    readOnlyTier: true,
    memoryRecall: false,
    memoryWrite: false,
    policy: { allow: [], deny: [], askUser: ['npm publish', 'git push', 'gh release'] },
    escalation,
  }
}

function bash(command: string): PermissionRequest {
  return {
    backend: 'claude',
    kind: 'permission',
    originalTask: 'Ship it',
    workingDir: '/repo',
    promptText: 'Claude Code requests permission to use Bash.',
    toolName: 'Bash',
    toolInput: { command },
  }
}

/** Answers by command, as different humans on different surfaces would. */
function scripted(): PermissionApprover {
  const discord = labeled('discord:dm-1', async () => 'allow' as const)
  const terminal = labeled('terminal', async () => 'deny' as const)
  return (request, reason, signal, onAnswered) => {
    const command = (request.toolInput as { command: string }).command
    if (command.startsWith('npm')) return discord(request, reason, signal, onAnswered)
    if (command.startsWith('git')) return terminal(request, reason, signal, onAnswered)
    return Promise.resolve(undefined)
  }
}

describe('HumanDecisionLog', () => {
  test('allow, deny and unanswered, each with who answered', async () => {
    const decisions = new HumanDecisionLog()
    const sup = createPermissionSupervisor({ config: config(), approver: scripted() })
      .forSession('discord:channel:1')
      .withDecisionLog(decisions)

    expect((await sup.decide(bash('npm publish'))).action).toBe('allow')
    expect((await sup.decide(bash('git push --force'))).action).toBe('deny')
    expect((await sup.decide(bash('gh release create v1'))).action).toBe('deny')

    expect(decisions.summary()).toBe(
      'During this run your principal was asked: allowed `npm publish` on discord:dm-1 · ' +
        'denied `git push --force` in the terminal · ' +
        '`gh release create v1` went unanswered (denied, continued).',
    )
  })

  test('on_unanswered halt says the run stopped', async () => {
    const decisions = new HumanDecisionLog()
    const sup = createPermissionSupervisor({
      config: config({ timeoutMs: 1000, onUnanswered: 'halt' }),
      approver: async () => undefined,
    }).withDecisionLog(decisions)
    expect((await sup.decide(bash('gh release create v1'))).action).toBe('ask_user')
    expect(decisions.summary()).toContain('`gh release create v1` went unanswered (run stopped)')
  })

  test('nothing to say when no human was asked', async () => {
    const decisions = new HumanDecisionLog()
    // A gate with no approver: nobody waited on anyone.
    await createPermissionSupervisor({ config: config() })
      .withDecisionLog(decisions)
      .decide(bash('npm publish'))
    // Not gated at all: the read-only tier allows it.
    await createPermissionSupervisor({ config: config(), approver: scripted() })
      .withDecisionLog(decisions)
      .decide(bash('ls'))
    expect(decisions.summary()).toBeUndefined()
  })

  test('the log rides the scoped views, and another run’s view does not share it', async () => {
    const decisions = new HumanDecisionLog()
    const base = createPermissionSupervisor({ config: config(), approver: scripted() })
    await base.withDecisionLog(decisions).forSession('s-2').decide(bash('npm publish'))
    await base.forSession('s-3').decide(bash('npm publish'))
    expect(decisions.entries).toHaveLength(1)
  })

  test('a code agent backend run fills it through the supervisor it was handed', async () => {
    const decisions = new HumanDecisionLog()
    const sup = createPermissionSupervisor({ config: config(), approver: scripted() })
    const dir = mkdtempSync(join(tmpdir(), 'egirl-decisions-'))
    const query = (({ options }: { options: Options }) =>
      (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 's-1' } as unknown as SDKMessage
        const answer = (await options.canUseTool?.('Bash', { command: 'npm publish' }, {
          signal: new AbortController().signal,
          toolUseID: 't1',
        } as never)) as PermissionResult
        yield {
          type: 'result',
          result: `answer: ${answer.behavior}`,
          num_turns: 1,
        } as unknown as SDKMessage
      })()) as unknown as Parameters<typeof runClaudeSession>[5]
    const result = await runClaudeSession(
      {
        permissionMode: 'default',
        workingDir: dir,
        timeoutMs: 60_000,
        permissionSupervisor: sup.withDecisionLog(decisions),
      },
      'Ship it',
      dir,
      [],
      {},
      query,
    )
    expect(result.output).toStartWith('answer: allow')
    expect(decisions.summary()).toContain('allowed `npm publish` on discord:dm-1')
  })
})

describe('who answered', () => {
  const request = bash('git push --force')

  test('firstAnswer reports the approver that won, not the ones withdrawn', async () => {
    const broker = new ReplyBroker()
    const inbox = new ConsoleInbox('kira')
    const chat = channelApprover({
      selfName: 'kira',
      channelName: 'discord',
      target: 'dm-1',
      channel: { send: async () => {} },
      broker,
      timeoutMs: 5000,
    })
    const heard: string[] = []
    const answer = firstAnswer(consoleApprover(inbox, 5000), chat)(
      request,
      'gated',
      undefined,
      (by) => void heard.push(by),
    )
    await new Promise((r) => setTimeout(r, 5))
    broker.tryDeliver('discord', 'dm-1', 'yes')
    expect(await answer).toBe('allow')
    expect(heard).toEqual(['discord:dm-1'])
  })

  test('the console, when it answers first', async () => {
    const inbox = new ConsoleInbox('kira')
    const slow: PermissionApprover = labeled(
      'terminal',
      () => new Promise((r) => setTimeout(() => r('allow'), 200)),
    )
    const heard: string[] = []
    const answer = firstAnswer(slow, consoleApprover(inbox, 5000))(
      request,
      'gated',
      undefined,
      (by) => void heard.push(by),
    )
    await new Promise((r) => setTimeout(r, 5))
    const ask = inbox.list().find((a) => a.kind === 'permission')
    inbox.answerPermission(ask?.id ?? '', 'deny')
    expect(await answer).toBe('deny')
    expect(heard).toEqual(['console'])
  })

  test('nobody is named when nobody answered', async () => {
    const heard: string[] = []
    const silent = labeled('terminal', async () => undefined)
    expect(
      await firstAnswer(silent, silent)(request, 'g', undefined, (by) => void heard.push(by)),
    ).toBeUndefined()
    expect(heard).toEqual([])
  })
})
