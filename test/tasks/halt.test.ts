/**
 * The task runner under a halt: nothing starts while halted (a due task stays due, and runs once
 * on resume), a run in flight is aborted and booked as interrupted, and the task itself is never
 * marked failed or paused because of the halt.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHaltSwitch, type HaltSwitch } from '../../src/halt/state'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { createTaskRunner, type TaskRunner } from '../../src/tasks/runner'
import { createTaskStore, type TaskStore } from '../../src/tasks/store'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig } from '../agent/helpers'

let runner: TaskRunner | undefined
let store: TaskStore | undefined
let halt: HaltSwitch | undefined

afterEach(() => {
  runner?.stop()
  store?.close()
  halt?.close()
  runner = undefined
  store = undefined
  halt = undefined
})

/** Answers at once, or (hang) never until aborted. Counts calls: a call is a run started. */
function provider(hang: boolean): LLMProvider & { calls: number } {
  const p = {
    name: 'stub',
    calls: 0,
    chat(req: ChatRequest): Promise<ChatResponse> {
      p.calls++
      if (!hang) {
        return Promise.resolve({ content: 'did it', usage: { input_tokens: 1, output_tokens: 1 } })
      }
      return new Promise((_, reject) => {
        if (req.signal?.aborted) return reject(new Error('aborted'))
        req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  }
  return p
}

function setup(hang: boolean) {
  const workspace = mkdtempSync(join(tmpdir(), 'egirl-task-halt-'))
  const config = makeConfig(workspace)
  store = createTaskStore(join(workspace, 'tasks.db'))
  halt = createHaltSwitch({ dbPath: join(workspace, 'halt.db') })
  const llm = provider(hang)
  runner = createTaskRunner({
    config,
    tasksConfig: { ...config.tasks, tickIntervalMs: 10 },
    store,
    toolExecutor: createToolExecutor(),
    localProvider: llm,
    memory: undefined,
    outbound: new Map(),
    halt,
  })
  const task = store.create({
    name: 'hourly',
    description: 'check things',
    kind: 'scheduled',
    prompt: 'check',
    intervalMs: 3_600_000,
    channel: 'api',
    channelTarget: 'api:default',
    createdBy: 'user',
  })
  store.update(task.id, { nextRunAt: Date.now() - 1000 })
  return { runner, store, halt, task, llm }
}

describe('task runner while halted', () => {
  test('does not start a due task while halted, and does after resume', async () => {
    const { runner, store, halt, task, llm } = setup(false)
    halt.halt({ by: 'cli' })
    runner.start()
    await Bun.sleep(100)

    expect(llm.calls).toBe(0)
    expect(store.getRecentRuns(task.id)).toHaveLength(0)
    // Still due, still active: nothing about the task was changed by the halt.
    expect(store.get(task.id)?.status).toBe('active')
    expect(store.getDueTasks(Date.now()).map((t) => t.id)).toContain(task.id)

    halt.resume({ by: 'cli' })
    for (let i = 0; i < 100 && store.getRecentRuns(task.id).length === 0; i++) await Bun.sleep(10)
    for (let i = 0; i < 100 && store.getRecentRuns(task.id)[0]?.status === 'running'; i++)
      await Bun.sleep(10)

    expect(llm.calls).toBeGreaterThan(0)
    expect(store.getRecentRuns(task.id)[0]?.status).toBe('success')
  })

  test('refuses to run a task by hand while halted', async () => {
    const { runner, halt, task, llm } = setup(false)
    halt.halt({ by: 'api' })
    await expect(runner.runNow(task.id)).rejects.toThrow(/halted/)
    expect(llm.calls).toBe(0)
  })

  test('a halt aborts a running task, booked as interrupted, task left active', async () => {
    const { runner, store, halt, task } = setup(true)
    runner.start()
    for (let i = 0; i < 100 && runner.getRunningTaskIds().length === 0; i++) await Bun.sleep(10)
    expect(runner.getRunningTaskIds()).toContain(task.id)

    halt.halt({ by: 'discord:42' })
    for (let i = 0; i < 200 && store.getRecentRuns(task.id)[0]?.status === 'running'; i++)
      await Bun.sleep(10)

    const [run] = store.getRecentRuns(task.id)
    expect(run?.status).toBe('failure')
    expect(run?.error).toMatch(/interrupted by halt/i)
    const after = store.get(task.id)
    expect(after?.status).toBe('active')
    expect(after?.consecutiveFailures).toBe(0)
    expect(after?.lastErrorKind).toBeUndefined()
    // Re-armed soon, so it runs once after resume rather than waiting a whole interval.
    expect(after?.nextRunAt).toBeLessThanOrEqual(Date.now() + 60_000)
    // And nothing starts again while the halt stands.
    await Bun.sleep(100)
    expect(runner.getRunningTaskIds()).toHaveLength(0)
  })
})
