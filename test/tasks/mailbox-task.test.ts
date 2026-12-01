/**
 * The seeded mailbox task runs on the ordinary task machinery but never calls the model: the
 * runner polls instead. And a oneshot — what a mailbox request becomes — runs once, not on
 * every tick after, which for a mailbox task would answer the sender again each time.
 */

import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChatResponse, LLMProvider } from '../../src/providers/types'
import { MAILBOX_TASK_NAME, seedMailboxTask } from '../../src/tasks/mailbox-task'
import { createTaskRunner } from '../../src/tasks/runner'
import { createTaskStore } from '../../src/tasks/store'
import { createToolExecutor } from '../../src/tools/executor'
import { log } from '../../src/util/logger'
import { makeConfig, stubResponse } from '../agent/helpers'

function setup(pollMailbox?: () => Promise<string>) {
  const workspace = mkdtempSync(join(tmpdir(), 'egirl-mailbox-task-'))
  const config = makeConfig(workspace)
  const store = createTaskStore(join(workspace, 'tasks.db'))
  let modelCalls = 0
  const provider: LLMProvider = {
    name: 'stub',
    async chat(): Promise<ChatResponse> {
      modelCalls++
      return stubResponse({ content: 'done' })
    },
  }
  const runner = createTaskRunner({
    config,
    tasksConfig: config.tasks,
    store,
    toolExecutor: createToolExecutor(),
    localProvider: provider,
    memory: undefined,
    outbound: new Map(),
    pollMailbox,
  })
  return { runner, store, modelCalls: () => modelCalls }
}

describe('mailbox task', () => {
  test('polls without a model call', async () => {
    let polls = 0
    const { runner, store, modelCalls } = setup(async () => {
      polls++
      return 'Mailbox: 1 task'
    })
    seedMailboxTask({ store, runner, schedule: '*/5 * * * *', channel: 'api', channelTarget: 'x' })
    const task = store.list().find((t) => t.name === MAILBOX_TASK_NAME)

    const run = await runner.runNow(task?.id as string)

    expect(polls).toBe(1)
    expect(modelCalls()).toBe(0)
    expect(run?.result).toBe('Mailbox: 1 task')
    expect(store.get(task?.id as string)?.nextRunAt).toBeGreaterThan(Date.now())
  })

  test('seeding twice keeps one task', () => {
    const { runner, store } = setup()
    const seed = { store, runner, schedule: '*/5 * * * *', channel: 'api', channelTarget: 'x' }
    seedMailboxTask(seed)
    seedMailboxTask({ ...seed, schedule: '*/10 * * * *' })
    const seeded = store.list().filter((t) => t.name === MAILBOX_TASK_NAME)
    expect(seeded).toHaveLength(1)
    expect(seeded[0]?.cronExpression).toBe('*/10 * * * *')
  })
})

describe('mailbox task across processes', () => {
  // Two processes of one instance on one tasks.db: `egirl cli` started before [mailbox] was on
  // (no mailbox) and `egirl serve` after (mailbox). Only serve may take the task.
  function runnerOn(
    dbPath: string,
    config: ReturnType<typeof makeConfig>,
    mailbox: { poll: () => Promise<string>; has: () => boolean },
  ) {
    const store = createTaskStore(dbPath)
    const runner = createTaskRunner({
      config,
      tasksConfig: { ...config.tasks, tickIntervalMs: 10 },
      store,
      toolExecutor: createToolExecutor(),
      localProvider: {
        name: 'stub',
        async chat(): Promise<ChatResponse> {
          return stubResponse({ content: 'done' })
        },
      },
      memory: undefined,
      outbound: new Map(),
      pollMailbox: mailbox.poll,
      hasMailbox: mailbox.has,
    })
    return { runner, store }
  }

  test('only the process with a mailbox claims and runs it', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'egirl-mailbox-shared-'))
    const config = makeConfig(workspace)
    const dbPath = join(workspace, 'tasks.db')
    let polls = 0
    const cli = runnerOn(dbPath, config, {
      poll: async () => 'Mailbox is not enabled',
      has: () => false,
    })
    const serve = runnerOn(dbPath, config, {
      poll: async () => {
        polls++
        return 'Mailbox: empty'
      },
      has: () => true,
    })
    seedMailboxTask({
      store: cli.store,
      runner: cli.runner,
      schedule: '*/2 * * * *',
      channel: 'api',
      channelTarget: 'x',
    })
    const task = cli.store.list().find((t) => t.name === MAILBOX_TASK_NAME)
    if (!task) throw new Error('not seeded')
    cli.store.update(task.id, { nextRunAt: Date.now() })

    const debug = spyOn(log, 'debug').mockImplementation(() => {})
    try {
      // The CLI alone, many ticks: it neither runs the task nor leases it away from serve.
      cli.runner.start()
      await Bun.sleep(100)
      expect(cli.store.getRecentRuns(task.id)).toHaveLength(0)
      expect(cli.store.getDueTasks(Date.now()).map((t) => t.id)).toContain(task.id)
      const skips = debug.mock.calls.filter((c) => String(c[1]).startsWith('No mailbox'))
      expect(skips).toHaveLength(1)

      serve.runner.start()
      await Bun.sleep(150)
    } finally {
      cli.runner.stop()
      serve.runner.stop()
      debug.mockRestore()
    }

    const runs = serve.store.getRecentRuns(task.id)
    expect(polls).toBe(1)
    expect(runs).toHaveLength(1)
    expect(runs.map((r) => r.result)).toEqual(['Mailbox: empty'])
  })
})

describe('oneshot', () => {
  test('is not due again after its run', async () => {
    const { runner, store } = setup()
    const task = store.create({
      name: 'mail from luna',
      description: 'd',
      kind: 'oneshot',
      prompt: 'answer luna',
      channel: 'api',
      channelTarget: 'x',
      createdBy: 'wald:luna',
    })
    runner.activateTask(task.id)
    expect(store.getDueTasks(Date.now()).map((t) => t.id)).toContain(task.id)

    await runner.runNow(task.id)

    expect(store.getDueTasks(Date.now() + 60_000).map((t) => t.id)).not.toContain(task.id)
    expect(store.get(task.id)?.status).toBe('done')
  })

  test('finished mailbox requests do not use up the active task limit', async () => {
    const { runner, store } = setup()
    const limit = 20
    for (let i = 0; i < limit + 1; i++) {
      const task = store.create({
        name: `mail from luna ${i}`,
        description: 'd',
        kind: 'oneshot',
        prompt: 'answer luna',
        channel: 'api',
        channelTarget: 'x',
        createdBy: 'wald:luna',
      })
      runner.activateTask(task.id)
      await runner.runNow(task.id)
    }

    expect(store.activeCount()).toBe(0)
    expect(store.activeCount()).toBeLessThan(limit)
  })
})

describe('start log', () => {
  function startLines(spy: ReturnType<typeof spyOn>): unknown[][] {
    return spy.mock.calls.filter((c) => String(c[1]).startsWith('Executing task:'))
  }

  test('a mailbox poll logs its start at debug, not info', async () => {
    const { runner, store } = setup(async () => 'Mailbox: empty')
    seedMailboxTask({ store, runner, schedule: '*/2 * * * *', channel: 'api', channelTarget: 'x' })
    const task = store.list().find((t) => t.name === MAILBOX_TASK_NAME)
    const info = spyOn(log, 'info').mockImplementation(() => {})
    const debug = spyOn(log, 'debug').mockImplementation(() => {})
    try {
      await runner.runNow(task?.id as string)
      expect(startLines(info)).toHaveLength(0)
      expect(startLines(debug)).toHaveLength(1)
    } finally {
      info.mockRestore()
      debug.mockRestore()
    }
  })

  test('other tasks still log their start at info', async () => {
    const { runner, store } = setup()
    const task = store.create({
      name: 'nightly report',
      description: 'd',
      kind: 'oneshot',
      prompt: 'write the report',
      channel: 'api',
      channelTarget: 'x',
      createdBy: 'user',
    })
    const info = spyOn(log, 'info').mockImplementation(() => {})
    try {
      await runner.runNow(task.id)
      expect(startLines(info)).toEqual([['tasks', `Executing task: nightly report (${task.id})`]])
    } finally {
      info.mockRestore()
    }
  })
})
