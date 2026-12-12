/**
 * A task run its turn cap stopped before it wrote a reply delivered nothing: its result is only
 * the stand-in. Issue #349: such a run was booked as success and a oneshot set done, so nothing
 * resumed it and the ledger hid the stall. Now it is a failure of kind `turn_limit`, the task
 * stays runnable on its own schedule, and the next run continues the stopped one.
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isNoReply, NO_FINAL_RESPONSE } from '../../src/agent/turn-limit'
import { createConversationStore } from '../../src/conversation'
import type { Operator, OperatorDeps } from '../../src/operator'
import { capPlaceholder } from '../../src/operator/run-cap'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { createTaskRunner } from '../../src/tasks/runner'
import { createTaskStore } from '../../src/tasks/store'
import { createTaskTools } from '../../src/tools/builtin/tasks'
import { createToolExecutor } from '../../src/tools/executor'
import type { Tool } from '../../src/tools/types'
import { makeConfig, stubResponse } from '../agent/helpers'

/**
 * The model: with tools offered it answers from `onTools` (a tool call by default, so the run
 * spends its turns); with none offered (the forced summary at the cap) it answers `final`.
 */
interface Model {
  final: string
  onTools?: (req: ChatRequest) => Partial<ChatResponse> | undefined
}

let callN = 0
const noopCall = (): Partial<ChatResponse> => ({
  tool_calls: [{ id: `n-${callN++}`, name: 'noop', arguments: { n: callN } }],
  finish_reason: 'tool_calls',
})

function setup(opts: { notify?: boolean } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'egirl-turn-limit-'))
  const config = makeConfig(workspace)
  const store = createTaskStore(join(workspace, 'tasks.db'))
  const executor = createToolExecutor()
  const noop: Tool = {
    definition: {
      name: 'noop',
      description: 'does nothing',
      parameters: { type: 'object', properties: {} },
    },
    execute: async () => ({ success: true, output: 'noop ok' }),
  }
  const write: Tool = {
    definition: {
      name: 'write_file',
      description: 'stub write',
      parameters: { type: 'object', properties: {} },
    },
    async execute(args) {
      writeFileSync(join(workspace, String(args.path)), 'content\n')
      return { success: true, output: `wrote ${args.path}` }
    },
  }
  executor.register(noop)
  executor.register(write)
  const model: Model = { final: '' }
  const requests: string[] = []
  const provider: LLMProvider = {
    name: 'stub',
    async chat(req: ChatRequest): Promise<ChatResponse> {
      requests.push(JSON.stringify(req.messages))
      if (!req.tools?.length) return stubResponse({ content: model.final })
      return stubResponse(model.onTools?.(req) ?? noopCall())
    },
  }
  const notices: string[] = []
  const runner = createTaskRunner({
    config,
    tasksConfig: config.tasks,
    store,
    toolExecutor: executor,
    localProvider: provider,
    memory: undefined,
    outbound: new Map([
      [
        'api',
        {
          send: async (_target: string, text: string) => void notices.push(text),
        },
      ],
    ]),
    conversationStore: createConversationStore(join(workspace, 'conversations.db')),
  })
  const create = (
    kind: 'oneshot' | 'scheduled',
    extra: { deliverables?: string[]; maxTurns?: number } = {},
  ) =>
    store.create({
      name: `t-${kind}-${Math.random()}`,
      description: 'turn limit test',
      kind,
      prompt: 'DO THE WORK',
      maxTurns: 2,
      ...(kind === 'scheduled' && { intervalMs: 3_600_000 }),
      ...(opts.notify && { notify: 'always' as const }),
      ...extra,
      channel: 'api',
      channelTarget: 'api:default',
      createdBy: 'user',
    })
  return { runner, store, model, requests, notices, create, workspace }
}

describe('a run stopped at its turn limit with no reply', () => {
  test('oneshot: a failure, not done, and the next run continues the conversation', async () => {
    const { runner, store, model, requests, create } = setup()
    const task = create('oneshot')
    const before = Date.now()
    const run = await runner.runNow(task.id)

    expect(run?.status).toBe('failure')
    expect(run?.errorKind).toBe('turn_limit')
    expect(run?.error).toMatch(/^Stopped at the \d+-turn limit before writing a reply/)
    expect(run?.result).toBe(NO_FINAL_RESPONSE)

    const after = store.get(task.id)
    expect(after?.status).toBe('active')
    expect(after?.lastErrorKind).toBe('turn_limit')
    expect(after?.consecutiveFailures).toBe(1)
    expect(after?.nextRunAt).toBeGreaterThanOrEqual(before)

    const stored = store.getRecentRuns(task.id, 1)[0]
    expect(stored?.status).toBe('failure')
    expect(stored?.turnLimitReached).toBe(true)

    // The retry continues the stopped run: its transcript, then the turn-limit nudge.
    model.final = 'Finished: the work is done.'
    model.onTools = () => ({ content: 'Finished: the work is done.' })
    requests.length = 0
    const second = await runner.runNow(task.id)
    expect(second?.status).toBe('success')
    expect(requests[0]).toContain('DO THE WORK')
    expect(requests[0]).toContain('turn limit and was stopped before it wrote a reply')
    expect(store.get(task.id)?.status).toBe('done')
  })

  test('scheduled: a failure, and the next run stays on its regular schedule', async () => {
    const { runner, store, create } = setup()
    const task = create('scheduled')
    const before = Date.now()
    const run = await runner.runNow(task.id)
    const after = Date.now()

    expect(run?.status).toBe('failure')
    expect(run?.errorKind).toBe('turn_limit')
    const next = store.get(task.id)?.nextRunAt ?? 0
    expect(next).toBeGreaterThanOrEqual(before + 3_600_000)
    expect(next).toBeLessThanOrEqual(after + 3_600_000)
    expect(store.get(task.id)?.status).toBe('active')
    expect(store.get(task.id)?.runCount).toBe(0)
  })

  test('three in a row pause the task', async () => {
    const { runner, store, create } = setup()
    const task = create('oneshot')
    for (let i = 0; i < 3; i++) await runner.runNow(task.id)
    expect(store.get(task.id)?.status).toBe('paused')
  })

  test('history and notifications say it stopped at the turn limit', async () => {
    const { runner, store, notices, create } = setup({ notify: true })
    const task = create('oneshot')
    await runner.runNow(task.id)
    expect(notices.join('\n')).toContain('stopped at the 2-turn limit before writing a reply')

    const history = createTaskTools(store, runner, 20, () => ({
      channel: 'api',
      channelTarget: 'api:default',
    })).taskHistoryTool
    const out = await history.execute({ id: task.id }, '/tmp')
    expect(out.output).toContain('[failure]')
    expect(out.output).toContain('[turn_limit]')
    expect(out.output).toContain('Stopped at the 2-turn limit before writing a reply')
  })
})

describe('a run stopped at its turn limit after writing a reply', () => {
  test('is a success, flagged in the record and the result', async () => {
    const { runner, store, model, create } = setup()
    model.final = 'I ran out of steps before finishing. Done so far: A.'
    const task = create('oneshot')
    const run = await runner.runNow(task.id)

    expect(run?.status).toBe('success')
    expect(run?.turnLimitReached).toBe(true)
    expect(run?.result).toStartWith('[Stopped at its turn/tool-call limit: the reply below')
    expect(run?.result).toContain('Done so far: A.')
    expect(store.getRecentRuns(task.id, 1)[0]?.turnLimitReached).toBe(true)
    expect(store.get(task.id)?.status).toBe('done')
  })
})

describe('deliverables on a turn-limit run', () => {
  test('are checked, and the corrective turn writing them and replying makes it a success', async () => {
    const { runner, store, model, requests, create, workspace } = setup()
    const task = create('oneshot', { deliverables: ['out.md'] })
    let corrective = false
    model.onTools = (req) => {
      if (!JSON.stringify(req.messages).includes('out.md')) return undefined
      if (!corrective) {
        corrective = true
        return {
          tool_calls: [{ id: 'w', name: 'write_file', arguments: { path: 'out.md' } }],
          finish_reason: 'tool_calls',
        }
      }
      return { content: 'Wrote out.md.' }
    }
    const run = await runner.runNow(task.id)

    expect(requests.some((r) => r.includes('out.md'))).toBe(true)
    expect(existsSync(join(workspace, 'out.md'))).toBe(true)
    expect(run?.status).toBe('success')
    expect(run?.result).toContain('written on a corrective turn')
    expect(store.get(task.id)?.status).toBe('done')
  })

  test('still missing with no reply: incomplete, and the result says what is missing', async () => {
    const { runner, store, requests, create } = setup()
    const task = create('oneshot', { deliverables: ['out.md'] })
    const run = await runner.runNow(task.id)

    expect(requests.some((r) => r.includes('out.md'))).toBe(true)
    expect(run?.status).toBe('failure')
    expect(run?.errorKind).toBe('turn_limit')
    expect(run?.result).toContain('Deliverable check FAILED')
    expect(store.get(task.id)?.status).toBe('active')
  })
})

describe('a Codex operator stopped at its tool-call cap with no reply', () => {
  const STAND_IN = '(Stopped at the 30-tool-call limit before writing a reply.)'

  function codexSetup() {
    const workspace = mkdtempSync(join(tmpdir(), 'egirl-turn-limit-codex-'))
    const config = makeConfig(workspace)
    const store = createTaskStore(join(workspace, 'tasks.db'))
    const buildOperator = (deps: OperatorDeps): Operator =>
      ({
        // What hosted.ts returns when Codex reached its 30-call cap and never wrote a reply:
        // the stand-in, with turns counting model turns, not the calls the cap counted.
        async run() {
          return {
            content: STAND_IN,
            provider: 'codex',
            usage: { input_tokens: 1, output_tokens: 1 },
            turns: 14,
            turnLimitReached: true,
          }
        },
        getContext: () => ({
          systemPrompt: '',
          stablePromptPrefix: '',
          volatilePromptSuffix: '',
          messages: [],
          workspaceDir: workspace,
          sessionId: deps.sessionId,
        }),
      }) as unknown as Operator
    const runner = createTaskRunner({
      config,
      tasksConfig: config.tasks,
      store,
      toolExecutor: createToolExecutor(),
      localProvider: {
        name: 'unused',
        chat: async () => {
          throw new Error('a task on a hosted operator must not run on the local model')
        },
      },
      memory: undefined,
      outbound: new Map(),
      buildOperator,
    })
    return { runner, store }
  }

  test('the stand-in is the one run-cap builds, and is no reply', () => {
    expect(capPlaceholder({ max: 30, unit: 'tool call' })).toBe(STAND_IN)
    expect(isNoReply(STAND_IN)).toBe(true)
  })

  test('is a turn_limit failure naming the tool-call limit, not a success', async () => {
    const { runner, store } = codexSetup()
    const task = store.create({
      name: 'codex-cap',
      description: 'codex cap test',
      kind: 'oneshot',
      prompt: 'DO THE WORK',
      maxTurns: 30,
      channel: 'api',
      channelTarget: 'api:default',
      createdBy: 'user',
    })
    const run = await runner.runNow(task.id)

    expect(run?.status).toBe('failure')
    expect(run?.errorKind).toBe('turn_limit')
    expect(run?.error).toBe('Stopped at the 30-tool-call limit before writing a reply')
    expect(run?.result).toBe(STAND_IN)
    expect(store.getRecentRuns(task.id, 1)[0]?.turnLimitReached).toBe(true)
    expect(store.get(task.id)?.status).toBe('active')
    expect(store.get(task.id)?.lastErrorKind).toBe('turn_limit')
  })
})
