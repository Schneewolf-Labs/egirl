import { describe, expect, test } from 'bun:test'
import {
  PermissionSupervisor,
  type PermissionSupervisorConfig,
} from '../../src/permissions/supervisor'
import type { LLMProvider } from '../../src/providers/types'
import { runCodexSession } from '../../src/tools/builtin/code-agent/codex'
import type {
  CodexConnection,
  CodexEvents,
  RpcObject,
} from '../../src/tools/builtin/code-agent/codex-rpc'
import type { CodeAgentConfig, CodeAgentRunOptions } from '../../src/tools/builtin/code-agent/types'

function supervisor(
  action: 'allow' | 'deny' | 'ask_user',
  mode: PermissionSupervisorConfig['mode'] = 'rules_only',
  localProvider?: LLMProvider,
): PermissionSupervisor {
  return new PermissionSupervisor({
    localProvider,
    config: {
      mode,
      defaultAction: action,
      thinkBeforeDeciding: false,
      minConfidence: 0,
      askUserBelowConfidence: false,
      readOnlyTier: true,
      memoryRecall: false,
      memoryWrite: false,
      policy: { allow: [], deny: [], askUser: [] },
    },
  })
}
function fixture(
  run: (events: CodexEvents) => void | Promise<void>,
  config: Partial<CodeAgentConfig> = {},
  images: string[] = [],
  options: CodeAgentRunOptions = {},
) {
  const requests: { method: string; params: RpcObject }[] = []
  const replies: RpcObject[] = []
  let forced: boolean | undefined
  const promise = runCodexSession(
    { permissionMode: 'default', workingDir: '/project', timeoutMs: 100, ...config },
    'Fix the tests',
    '/project',
    images,
    (_cwd, events): CodexConnection => ({
      async request(method, params) {
        requests.push({ method, params })
        if (method === 'thread/start' || method === 'thread/resume') {
          return { thread: { id: 'thread' } }
        }
        if (method === 'turn/start') {
          events.notification('turn/started', { threadId: 'thread', turn: { id: 'turn' } })
          queueMicrotask(() => {
            void Promise.resolve(run(events)).catch(events.failure)
          })
          return { turn: { id: 'turn' } }
        }
        return {}
      },
      notify() {},
      respond(_id, result) {
        replies.push(result)
      },
      reject(_id, message) {
        replies.push({ error: message })
      },
      async close(force) {
        forced = force
      },
    }),
    options,
  )
  return { promise, requests, replies, forced: () => forced }
}
function message(
  events: CodexEvents,
  text = 'The regression now passes.',
  phase = 'final_answer',
): void {
  events.notification('item/completed', {
    threadId: 'thread',
    turnId: 'turn',
    item: { type: 'agentMessage', text, phase },
  })
}
function complete(events: CodexEvents, status = 'completed'): void {
  events.notification('turn/completed', {
    threadId: 'thread',
    turn: { id: 'turn', status, error: { message: 'failure detail' } },
  })
}
const approval = { threadId: 'thread', turnId: 'turn', command: 'run tests' }

describe('Codex structured lifecycle', () => {
  test('ordinary final text completes without terminal magic words', async () => {
    const f = fixture((events) => {
      message(events)
      complete(events)
    })
    expect((await f.promise).success).toBe(true)
    expect(f.forced()).toBe(false)
  })
  test('attached images reach the turn as local image inputs', async () => {
    const f = fixture(
      (events) => {
        message(events)
        complete(events)
      },
      {},
      ['/ws/attachments/s/img1-abc.png'],
    )
    await f.promise
    const turn = f.requests.find((r) => r.method === 'turn/start')
    expect(turn?.params.input).toEqual([
      { type: 'text', text: 'Fix the tests', text_elements: [] },
      { type: 'localImage', path: '/ws/attachments/s/img1-abc.png' },
    ])
  })
  test.each(['failed', 'interrupted'])('%s cannot be hidden by Completed text', async (status) => {
    const f = fixture((events) => {
      message(events, '• Completed')
      complete(events, status)
    })
    expect((await f.promise).success).toBe(false)
  })
  test('an interrupted turn reports what it had done', async () => {
    const f = fixture((events) => {
      events.notification('item/started', {
        threadId: 'thread',
        turnId: 'turn',
        item: { type: 'commandExecution', command: 'copy raw.png art\\slime.png' },
      })
      message(events, 'Saved art/slime.png; checking its alpha next.', 'commentary')
      complete(events, 'interrupted')
    })
    const result = await f.promise
    expect(result.success).toBe(false)
    expect(result.output).toContain('Codex turn interrupted')
    expect(result.output).toContain('failure detail')
    expect(result.output).toContain('- command: copy raw.png art\\slime.png')
    expect(result.output).toContain('Saved art/slime.png')
    expect(result.output).toContain('check the files before running it again')
  })
  test('empty response and commentary alone are not success', async () => {
    for (const text of ['', '• Completed']) {
      const f = fixture((events) => {
        message(events, text, 'commentary')
        complete(events)
      })
      expect((await f.promise).success).toBe(false)
    }
  })
  test('a timeout after Completed text fails and kills the process tree', async () => {
    const f = fixture((events) => message(events, '• Completed'))
    expect((await f.promise).success).toBe(false)
    expect(f.forced()).toBe(true)
  })
  test('early process exit fails even with plausible text', async () => {
    const f = fixture((events) => {
      message(events)
      events.failure(new Error('exited code 0'))
    })
    expect((await f.promise).success).toBe(false)
  })
  test('foreign turn and thread events cannot complete this task', async () => {
    const f = fixture((events) => {
      message(events)
      events.notification('turn/completed', {
        threadId: 'other',
        turn: { id: 'turn', status: 'completed' },
      })
      events.notification('turn/completed', {
        threadId: 'thread',
        turn: { id: 'other', status: 'completed' },
      })
    })
    expect((await f.promise).success).toBe(false)
  })
  test.each([
    'default',
    'plan',
    'bypassPermissions',
  ] as const)('%s sends the correct sandbox', async (permissionMode) => {
    const f = fixture(
      (events) => {
        message(events)
        complete(events)
      },
      { permissionMode },
    )
    await f.promise
    const params = f.requests.find((r) => r.method === 'thread/start')?.params
    expect(params?.sandbox).toBe(
      permissionMode === 'plan'
        ? 'read-only'
        : permissionMode === 'default'
          ? 'workspace-write'
          : 'danger-full-access',
    )
    expect(params?.approvalPolicy).toBe(
      permissionMode === 'bypassPermissions' ? 'never' : 'on-request',
    )
  })
  test.each([
    'allow',
    'deny',
    'ask_user',
  ] as const)('supervisor %s maps explicitly', async (action) => {
    const f = fixture(
      async (events) => {
        await events.request(7, 'item/commandExecution/requestApproval', approval)
        message(events)
        complete(events)
      },
      { permissionSupervisor: supervisor(action) },
    )
    const result = await f.promise
    expect(f.replies[0]?.decision).toBe(action === 'allow' ? 'accept' : 'decline')
    expect(result.success).toBe(action !== 'ask_user')
  })
  test('missing supervisor cannot silently approve', async () => {
    const f = fixture((events) => events.request(7, 'item/fileChange/requestApproval', approval))
    expect((await f.promise).success).toBe(false)
    expect(f.replies[0]?.decision).toBe('decline')
  })
  test('supervisor rejection is caught and fails closed', async () => {
    const broken = supervisor('allow')
    broken.decide = async () => {
      throw new Error('supervisor unavailable')
    }
    const f = fixture(
      (events) => events.request(7, 'item/commandExecution/requestApproval', approval),
      { permissionSupervisor: broken },
    )
    expect((await f.promise).output).toContain('supervisor unavailable')
    expect(f.replies).toHaveLength(0)
  })
  test('unsupported questions are surfaced rather than guessed', async () => {
    const f = fixture((events) =>
      events.request('q1', 'item/tool/requestUserInput', {
        ...approval,
        questions: ['Which project?'],
      }),
    )
    expect((await f.promise).output).toContain('Which project?')
    expect(f.replies[0]?.error).toBeDefined()
  })
  test('a declined escalation explains the cancel response without leaking approval data', async () => {
    const f = fixture(
      async (events) => {
        const ids = { threadId: 'thread', turnId: 'turn' }
        const item = { type: 'commandExecution', id: 'item', command: 'printf fixture' }
        events.notification('item/started', { ...ids, item })
        await events.request(7, 'item/commandExecution/requestApproval', {
          ...ids,
          itemId: item.id,
          command: item.command,
          reason: 'private approval details',
          availableDecisions: ['accept', { acceptWithExecpolicyAmendment: {} }, 'cancel'],
        })
        events.notification('item/completed', { ...ids, item: { ...item, status: 'declined' } })
        events.notification('turn/completed', {
          threadId: 'thread',
          turn: { id: 'turn', status: 'interrupted', error: null },
        })
      },
      { permissionSupervisor: supervisor('deny') },
      [],
      { resumeSession: 'thread' },
    )
    const result = await f.promise
    expect(result.success).toBe(false)
    expect(f.replies).toEqual([{ decision: 'cancel' }])
    expect(result.output).toContain('permission supervisor denied command execution')
    expect(result.output).toContain('sent "cancel"')
    expect(result.output).toContain('no "decline"')
    expect(result.output).not.toContain('private approval details')
    expect(result.output).toContain('printf fixture')
    expect(result.output).toContain('thread: thread')
    expect(f.requests.map((r) => r.method)).toEqual(['initialize', 'thread/resume', 'turn/start'])
    expect(f.forced()).toBe(false)
  })
  test('a nonterminal decline does not explain a later unrelated interruption', async () => {
    const f = fixture(
      async (events) => {
        await events.request(7, 'item/commandExecution/requestApproval', {
          ...approval,
          availableDecisions: ['accept', 'decline', 'cancel'],
        })
        message(events, 'Working on something else', 'commentary')
        events.notification('turn/completed', {
          threadId: 'thread',
          turn: { id: 'turn', status: 'interrupted', error: null },
        })
      },
      { permissionSupervisor: supervisor('deny') },
    )
    const result = await f.promise
    expect(f.replies).toEqual([{ decision: 'decline' }])
    expect(result.success).toBe(false)
    expect(result.output).toContain('cause unknown')
    expect(result.output).not.toContain('sent "cancel"')
  })
  test('caller abort wins over a racing completion and only stops its own connection', async () => {
    const caller = new AbortController()
    const stopped = fixture(
      (events) => {
        caller.abort('interrupt')
        message(events)
        complete(events)
      },
      {},
      [],
      { signal: caller.signal },
    )
    const other = fixture((events) => {
      message(events)
      complete(events)
    })
    const result = await stopped.promise
    expect(result.success).toBe(false)
    expect(result.output).toContain('stopped by the caller')
    expect(result.output).not.toContain('timed out')
    expect(stopped.forced()).toBe(true)
    expect((await other.promise).success).toBe(true)
    expect(other.forced()).toBe(false)
  })
  test('a stopped caller never starts a new app-server request', async () => {
    const f = fixture(() => {}, {}, [], { signal: AbortSignal.abort() })
    expect((await f.promise).success).toBe(false)
    expect(f.requests).toHaveLength(0)
  })
  test('caller abort withdraws a pending human approval', async () => {
    const caller = new AbortController()
    const gated = supervisor('deny', 'ask_user')
    let pending: AbortSignal | undefined
    gated.setApprover(async (_request, _reason, signal) => {
      pending = signal
      caller.abort('interrupt')
      return new Promise((resolve) => {
        signal?.addEventListener('abort', () => resolve(undefined), { once: true })
      })
    })
    const f = fixture(
      (events) => events.request(7, 'item/commandExecution/requestApproval', approval),
      { permissionSupervisor: gated },
      [],
      { signal: caller.signal },
    )
    expect((await f.promise).success).toBe(false)
    expect(pending?.aborted).toBe(true)
    expect(f.replies).toHaveLength(0)
  })
  test('abort during approval cannot send a late accept', async () => {
    const caller = new AbortController()
    const delayed = supervisor('allow')
    delayed.decide = async () => {
      caller.abort('halt')
      return { action: 'allow', reason: 'late', confidence: 1 }
    }
    const f = fixture(
      (events) => events.request(7, 'item/commandExecution/requestApproval', approval),
      { permissionSupervisor: delayed },
      [],
      { signal: caller.signal },
    )
    expect((await f.promise).success).toBe(false)
    expect(f.replies).toHaveLength(0)
    expect(f.forced()).toBe(true)
  })
  test('a foreign start cannot switch which turn can interrupt this task', async () => {
    const f = fixture((events) => {
      events.notification('turn/started', { threadId: 'thread', turn: { id: 'other' } })
      events.notification('turn/completed', {
        threadId: 'thread',
        turn: { id: 'other', status: 'interrupted' },
      })
      message(events)
      complete(events)
    })
    expect((await f.promise).success).toBe(true)
  })
  test('uses cancel when decline is not offered', async () => {
    const f = fixture(
      async (events) => {
        await events.request(7, 'item/commandExecution/requestApproval', {
          ...approval,
          availableDecisions: ['accept', 'cancel'],
        })
        complete(events, 'interrupted')
      },
      { permissionSupervisor: supervisor('deny') },
    )
    expect((await f.promise).success).toBe(false)
    expect(f.replies[0]?.decision).toBe('cancel')
  })
  test('supervisor evaluation failure explains a fail-closed cancel even with default allow', async () => {
    const broken = supervisor('allow', 'supervised', {
      name: 'fixture',
      async chat() {
        throw new Error('fixture provider unavailable')
      },
    })
    const f = fixture(
      async (events) => {
        await events.request(7, 'item/commandExecution/requestApproval', {
          ...approval,
          availableDecisions: ['accept', 'cancel'],
        })
        complete(events, 'interrupted')
      },
      { permissionSupervisor: broken },
    )
    const result = await f.promise
    expect(f.replies).toEqual([{ decision: 'cancel' }])
    expect(result.success).toBe(false)
    expect(result.output).toContain('could not evaluate')
    expect(result.output).not.toContain('fixture provider unavailable')
    expect(result.output).toContain('failure detail')
  })
  test('never sends an acceptance that was not offered', async () => {
    const f = fixture(
      async (events) => {
        await events.request(7, 'item/commandExecution/requestApproval', {
          ...approval,
          availableDecisions: ['cancel'],
        })
        complete(events, 'interrupted')
      },
      { permissionSupervisor: supervisor('allow') },
    )
    expect((await f.promise).output).toContain('did not offer one-time approval')
    expect(f.replies[0]?.decision).toBe('cancel')
  })
  test('late supervisor approval cannot revive a timed-out task', async () => {
    const delayed = supervisor('allow')
    let approve: (() => void) | undefined
    delayed.decide = () =>
      new Promise((resolve) => {
        approve = () => resolve({ action: 'allow', reason: 'late', confidence: 1 })
      })
    const f = fixture(
      (events) => events.request(7, 'item/commandExecution/requestApproval', approval),
      { permissionSupervisor: delayed },
    )
    expect((await f.promise).success).toBe(false)
    approve?.()
    await Promise.resolve()
    expect(f.replies).toHaveLength(0)
  })
})
