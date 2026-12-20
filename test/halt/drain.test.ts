/**
 * Drain: restart when idle. Nothing new starts, what is running finishes, and the process exits
 * 0 once it is idle, for its supervisor to restart it. The respawn does not drain again, a drain
 * that never finds the process idle gives up, and a halt holds through the restart.
 */

import type { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentLoop } from '../../src/agent'
import { anyRunning, resetSessionEvents } from '../../src/agent/session-events'
import { callerFor } from '../../src/channels/discord-commands'
import { runTurn, type Surface } from '../../src/channels/spine'
import { DrainSwitch } from '../../src/halt/drain'
import { exitWhenDrained } from '../../src/halt/drain-exit'
import { createHaltSwitch, type HaltSwitch } from '../../src/halt/state'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { createTaskRunner } from '../../src/tasks/runner'
import { createTaskStore, type TaskStore } from '../../src/tasks/store'
import { createToolExecutor } from '../../src/tools/executor'
import { openDatabase } from '../../src/util/db'
import { log } from '../../src/util/logger'
import { makeConfig } from '../agent/helpers'

const cleanups: Array<() => void> = []
afterEach(() => {
  setSystemTime()
  for (const fn of cleanups.splice(0).reverse()) fn()
  resetSessionEvents()
})

function dbPath(): string {
  return join(mkdtempSync(join(tmpdir(), 'egirl-drain-')), 'halt.db')
}

function haltSwitch(path: string): HaltSwitch {
  const h = createHaltSwitch({ dbPath: path })
  cleanups.push(() => h.close())
  return h
}

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = performance.now() + ms
  while (!cond()) {
    if (performance.now() > end) throw new Error('timed out waiting')
    await Bun.sleep(5)
  }
}

/** A model call that finishes only when released: a run in flight for as long as a test needs. */
function gatedProvider(): LLMProvider & { calls: number; release: () => void } {
  let release = (): void => {}
  const gate = new Promise<void>((r) => {
    release = r
  })
  const p = {
    name: 'stub',
    calls: 0,
    release: () => release(),
    async chat(_req: ChatRequest): Promise<ChatResponse> {
      p.calls++
      await gate
      return { content: 'done', usage: { input_tokens: 1, output_tokens: 1 } }
    },
  }
  return p
}

function surface(): { surface: Surface; sent: string[] } {
  const sent: string[] = []
  return {
    sent,
    surface: {
      channel: 'discord',
      target: 'c1',
      maxLength: 2000,
      format: 'markdown',
      send: async (chunk) => {
        sent.push(chunk)
      },
    },
  }
}

function watch(halt: HaltSwitch, isIdle: () => boolean): { exits: number[] } {
  const exits: number[] = []
  cleanups.push(
    exitWhenDrained(halt.drain, {
      isIdle,
      exit: (code) => exits.push(code),
      pollMs: 10,
      graceMs: 50,
    }),
  )
  return { exits }
}

describe('draining', () => {
  test('blocks new work, lets the run in flight finish, and exits once idle and not before', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'egirl-drain-run-'))
    const config = makeConfig(workspace)
    const halt = haltSwitch(join(workspace, 'halt.db'))
    const store: TaskStore = createTaskStore(join(workspace, 'tasks.db'))
    cleanups.push(() => store.close())
    const llm = gatedProvider()
    const runner = createTaskRunner({
      config,
      tasksConfig: { ...config.tasks, tickIntervalMs: 10 },
      store,
      toolExecutor: createToolExecutor(),
      localProvider: llm,
      memory: undefined,
      outbound: new Map(),
      halt,
    })
    cleanups.push(() => runner.stop())
    const task = (name: string) => {
      const t = store.create({
        name,
        description: name,
        kind: 'oneshot',
        prompt: name,
        channel: 'api',
        channelTarget: 'api:default',
        createdBy: 'user',
      })
      store.update(t.id, { nextRunAt: Date.now() - 1000 })
      return t
    }
    const { exits } = watch(halt, () => !anyRunning() && runner.isIdle())

    // A task is running when the drain arrives.
    const first = task('first')
    runner.start()
    await until(() => llm.calls === 1)
    halt.drain.request({ by: 'test', reason: 'update' })
    expect(halt.drain.isDraining()).toBe(true)

    // Nothing new: a task that comes due, a task run by hand, a chat turn.
    const second = task('second')
    await Bun.sleep(100)
    expect(llm.calls).toBe(1)
    await expect(runner.runNow(second.id)).rejects.toThrow(/restarting for an update/i)
    const chatAgent = {
      async run() {
        throw new Error('a turn ran while draining')
      },
    } as unknown as AgentLoop
    const { surface: s, sent } = surface()
    await runTurn(chatAgent, s, 'hello?', undefined, {
      caller: callerFor('42', { allowedUsers: ['42'], ownerUsers: [] }),
      halt,
    })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('restarting for an update')

    // Not idle, so no exit, however long it waits.
    expect(exits).toEqual([])

    // The run in flight was not aborted: it finishes as a success.
    llm.release()
    await until(() => store.getRecentRuns(first.id)[0]?.status === 'success')
    await until(() => exits.length > 0)
    expect(exits).toEqual([0])
    expect(store.getRecentRuns(second.id)).toHaveLength(0)
  })

  test('an answer to a running turn still gets through; only a new turn is refused', async () => {
    const halt = createHaltSwitch()
    cleanups.push(() => halt.close())
    halt.drain.register()
    halt.drain.request({ by: 'test' })
    const delivered: string[] = []
    const broker = {
      tryDeliver: (_c: string, _t: string, text: string) => {
        delivered.push(text)
        return true
      },
    }
    const { surface: s, sent } = surface()
    const agent = {} as AgentLoop
    await runTurn(agent, s, 'yes, go ahead', broker as never, { halt })
    expect(delivered).toEqual(['yes, go ahead'])
    expect(sent).toEqual([])
  })

  test('a stranger hears nothing', async () => {
    const halt = createHaltSwitch()
    cleanups.push(() => halt.close())
    halt.drain.register()
    halt.drain.request({ by: 'test' })
    const { surface: s, sent } = surface()
    await runTurn({} as AgentLoop, s, 'hi', undefined, {
      caller: callerFor('99', { allowedUsers: ['42', '*'], ownerUsers: [] }),
      halt,
    })
    expect(sent).toEqual([])
  })

  test('a process the drain does not apply to (the terminal, unregistered) keeps working', () => {
    const halt = createHaltSwitch()
    cleanups.push(() => halt.close())
    halt.drain.request({ by: 'test' })
    expect(halt.drain.state().active).toBe(true)
    expect(halt.drain.isDraining()).toBe(false)
  })
})

describe('the restart', () => {
  test('a process started after the request ignores it, and the drain closes once the old one is gone', async () => {
    const path = dbPath()
    const old = haltSwitch(path)
    const { exits } = watch(old, () => true)
    old.drain.request({ by: 'api' })
    expect(old.drain.isDraining()).toBe(true)
    await until(() => exits.length > 0)

    // The supervisor respawns it: a new process on the same workspace, started after the request.
    await Bun.sleep(2)
    const respawn = haltSwitch(path)
    const second = watch(respawn, () => true)
    expect(respawn.drain.isDraining()).toBe(false)
    // The old process unregistered on its way out, so the drain is done.
    await until(() => respawn.drain.state().outcome === 'restarted')
    expect(respawn.drain.state()).toMatchObject({ active: false, generation: 1 })
    await Bun.sleep(100)
    expect(second.exits).toEqual([])
  })

  test('the drain stays open while a process it applies to is still alive, and a dead one cannot hold it', async () => {
    const path = dbPath()
    const busy = new DrainSwitch(openHalt(path), {
      startedAt: Date.now() - 1000,
      pid: 999_999,
      isAlive: () => true,
    })
    busy.register()
    const fresh = haltSwitch(path)
    fresh.drain.request({ by: 'api' })
    await Bun.sleep(2)
    let alive = true
    const respawn = new DrainSwitch(openHalt(path), { isAlive: (pid) => pid !== 999_999 || alive })
    respawn.register()
    expect(respawn.settle()).toBeUndefined()
    expect(respawn.state().waitingOn).toContain(999_999)
    // It crashed: its pid is gone, so the drain is over.
    alive = false
    expect(respawn.settle()).toBe('restarted')
  })

  test('a halt wins: a halted process drains (it is idle) and comes back halted', async () => {
    const path = dbPath()
    const old = haltSwitch(path)
    old.halt({ by: 'api', reason: 'runaway' })
    const { exits } = watch(old, () => !anyRunning())
    old.drain.request({ by: 'api' })
    await until(() => exits.length > 0)
    expect(exits).toEqual([0])

    await Bun.sleep(2)
    const respawn = haltSwitch(path)
    expect(respawn.isHalted()).toBe(true)
    expect(respawn.state().reason).toBe('runaway')
    respawn.drain.register()
    expect(respawn.drain.isDraining()).toBe(false)
  })
})

describe('the timeout', () => {
  test('a drain that never finds the process idle gives up, resumes, and warns; nothing is killed', async () => {
    const start = new Date('2026-12-20T12:00:00Z')
    setSystemTime(start)
    const warn = spyOn(log, 'warn')
    cleanups.push(() => warn.mockRestore())
    const halt = haltSwitch(dbPath())
    const { exits } = watch(halt, () => false)
    halt.drain.request({ by: 'api', timeoutMs: 60_000 })
    expect(halt.drain.isDraining()).toBe(true)

    // Let the watcher observe the active drain before advancing the clock past its deadline.
    await until(() => warn.mock.calls.some((c) => String(c[1]).includes('DRAINING')))

    setSystemTime(new Date(start.getTime() + 60_001))
    await until(() => halt.drain.state().outcome === 'timed_out')
    expect(halt.drain.isDraining()).toBe(false)
    await until(() => warn.mock.calls.some((c) => String(c[1]).includes('timed out')))
    expect(exits).toEqual([])
  })

  test('cancel resumes at once', () => {
    const halt = haltSwitch(dbPath())
    halt.drain.register()
    halt.drain.request({ by: 'api' })
    expect(halt.drain.cancel('api')).toMatchObject({ active: false, outcome: 'cancelled' })
    expect(halt.drain.isDraining()).toBe(false)
  })
})

/** Another process's handle on the same file. */
function openHalt(path: string): Database {
  const db = openDatabase(path)
  cleanups.push(() => db.close())
  return db
}
