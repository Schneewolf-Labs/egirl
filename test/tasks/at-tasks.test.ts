/**
 * One-shot tasks at a time: task_add with `at` (a wake-up) or `at` + `remind` (a reminder),
 * driven through the runner on a fake clock. A reminder goes to the principal verbatim with no
 * model run, falls back to the task's channel, waits out the hourly limit instead of being
 * dropped, and says when it is late; a wake-up runs the agent at its time and is told when late.
 */

import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OutboundChannel } from '../../src/channels/types'
import { createPrincipalLine } from '../../src/principal/line'
import { PrincipalRateLimit } from '../../src/principal/rate-limit'
import type { ChatRequest, ChatResponse, LLMProvider } from '../../src/providers/types'
import { parseReportTarget } from '../../src/report/tool'
import { REMINDER_RETRY_MS } from '../../src/tasks/reminder'
import { createTaskRunner, type TaskRunner } from '../../src/tasks/runner'
import { createTaskStore } from '../../src/tasks/store'
import type { Task } from '../../src/tasks/types'
import { createTaskTools } from '../../src/tools/builtin/tasks'
import { createToolExecutor } from '../../src/tools/executor'
import { makeConfig } from '../agent/helpers'

const NY = 'America/New_York'
// Sat 2026-12-19 12:00 EST
const NOW = Date.parse('2026-12-19T17:00:00Z')

let dir: string | undefined
let runner: TaskRunner | undefined
// Every SQLite handle a test opens: Windows refuses to delete an open file (EBUSY).
let open: Array<{ close(): void }> = []

afterEach(() => {
  runner?.stop()
  runner = undefined
  for (const handle of open) handle.close()
  open = []
  if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  dir = undefined
  setSystemTime()
})

interface Sent {
  to: string
  text: string
}

function recorder(fail = false): OutboundChannel & { sent: Sent[] } {
  const sent: Sent[] = []
  return {
    sent,
    send: async (to, text) => {
      if (fail) throw new Error('Discord 403: Missing Access')
      sent.push({ to, text })
    },
  }
}

function llm(): LLMProvider & { requests: ChatRequest[] } {
  const p = {
    name: 'stub',
    requests: [] as ChatRequest[],
    chat(req: ChatRequest): Promise<ChatResponse> {
      p.requests.push(req)
      return Promise.resolve({ content: 'woke up', usage: { input_tokens: 1, output_tokens: 1 } })
    },
  }
  return p
}

interface SetupOptions {
  /** `[principal] to` is discord:dm:42; true = it sends, 'fail' = it throws. */
  principal?: true | 'fail'
  /** Connect the task channel ("api") in this process. */
  taskChannel?: boolean
  maxPerHour?: number
  maxPendingAt?: number
}

function setup(opts: SetupOptions = {}) {
  setSystemTime(new Date(NOW))
  dir = mkdtempSync(join(tmpdir(), 'egirl-at-tasks-'))
  const config = makeConfig(dir)
  const store = createTaskStore(join(dir, 'tasks.db'))
  open.push(store)
  const discord = recorder(opts.principal === 'fail')
  const api = recorder()
  const rateLimit = new PrincipalRateLimit(join(dir, 'principal.db'), opts.maxPerHour ?? 6)
  open.push(rateLimit)
  const target = parseReportTarget('discord:dm:42')
  if (target?.kind !== 'channel') throw new Error('bad target')
  const principal = opts.principal
    ? createPrincipalLine({
        to: { target, raw: 'discord:dm:42' },
        selfName: 'juno',
        outbound: new Map([['discord', discord]]),
        rateLimit,
      })
    : undefined
  const outbound = new Map<string, OutboundChannel>(opts.taskChannel ? [['api', api]] : [])
  const provider = llm()
  runner = createTaskRunner({
    config,
    tasksConfig: { ...config.tasks, tickIntervalMs: 10 },
    store,
    toolExecutor: createToolExecutor(),
    localProvider: provider,
    memory: undefined,
    outbound,
    ...(principal && { principal }),
  })
  const tools = createTaskTools(
    store,
    runner,
    20,
    () => ({ channel: 'api', channelTarget: 'api:default' }),
    {
      maxPendingAt: opts.maxPendingAt ?? 50,
      hasPrincipal: principal !== undefined,
      canSendTo: (channel) => outbound.has(channel),
      timeZone: NY,
    },
  )
  return { store, runner, tools, discord, api, rateLimit, provider }
}

async function add(
  tools: ReturnType<typeof setup>['tools'],
  params: Record<string, unknown>,
): Promise<{ success: boolean; output: string }> {
  return tools.taskAddTool.execute(
    { name: 'r', description: 'd', kind: 'oneshot', ...params },
    '/tmp',
    { sessionId: 'discord:dm:42' },
  )
}

function idOf(output: string): string {
  const id = /\(([0-9a-f]{8})\)/.exec(output)?.[1]
  if (!id) throw new Error(`no task id in: ${output}`)
  return id
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  for (let i = 0; i < ms / 10 && !check(); i++) await Bun.sleep(10)
}

describe('task_add with at', () => {
  test('echoes the resolved time with weekday and zone, and is active, not proposed', async () => {
    const { tools, store } = setup({ principal: true })
    const result = await add(tools, { prompt: 'check the deploy', at: 'today 17:00' })
    expect(result.success).toBe(true)
    expect(result.output).toContain('Due: Sat 2026-12-19 17:00 EST')
    expect(result.output).toContain('Mode: wake')
    const task = store.get(idOf(result.output)) as Task
    // task_add from a chat turn books as the user's: active at once, never a proposal.
    expect(task.status).toBe('active')
    expect(task.nextRunAt).toBe(Date.parse('2026-12-19T22:00:00Z'))
    expect(task.dueAt).toBe(Date.parse('2026-12-19T22:00:00Z'))
    expect(task.origin).toBe('session discord:dm:42')
  })

  test('at on a scheduled task is refused', async () => {
    const { tools } = setup({ principal: true })
    const result = await add(tools, {
      kind: 'scheduled',
      prompt: 'p',
      interval: '1h',
      at: 'in 2h',
    })
    expect(result.success).toBe(false)
    expect(result.output).toContain('only for kind=oneshot')
  })

  test('a time in the past or garbage is refused with the reason', async () => {
    const { tools } = setup({ principal: true })
    const past = await add(tools, { prompt: 'p', at: '2026-12-18 09:00' })
    expect(past.success).toBe(false)
    expect(past.output).toContain('in the past')
    const garbage = await add(tools, { prompt: 'p', at: 'next tuesday' })
    expect(garbage.success).toBe(false)
    expect(garbage.output).toContain('Could not parse at')
  })

  test('a reminder may not also have a prompt, and needs at', async () => {
    const { tools } = setup({ principal: true })
    const both = await add(tools, { prompt: 'p', remind: 'call mom', at: 'in 1h' })
    expect(both.success).toBe(false)
    expect(both.output).toContain('no prompt')
    const noAt = await add(tools, { remind: 'call mom' })
    expect(noAt.success).toBe(false)
    expect(noAt.output).toContain('remind needs at')
  })

  test('a reminder with no principal and no reachable task channel is refused', async () => {
    const { tools } = setup()
    const result = await add(tools, { remind: 'call mom', at: 'in 1h' })
    expect(result.success).toBe(false)
    expect(result.output).toContain('Nowhere to deliver')
  })

  test('caps pending timed tasks', async () => {
    const { tools, store } = setup({ principal: true, maxPendingAt: 2 })
    expect((await add(tools, { remind: 'a', at: 'in 1h' })).success).toBe(true)
    const second = await add(tools, { prompt: 'b', at: 'in 2h' })
    expect(second.success).toBe(true)
    const third = await add(tools, { remind: 'c', at: 'in 3h' })
    expect(third.success).toBe(false)
    expect(third.output).toContain('2 timed tasks are already pending')
    // A finished one frees its place.
    store.update(idOf(second.output), { status: 'done' })
    expect((await add(tools, { remind: 'c', at: 'in 3h' })).success).toBe(true)
  })

  test('task_list shows the due time and the mode', async () => {
    const { tools } = setup({ principal: true })
    await add(tools, { name: 'ping', remind: 'call mom', at: 'tomorrow 09:00' })
    await add(tools, { name: 'wake', prompt: 'check ci', at: 'today 17:00' })
    const list = await tools.taskListTool.execute({}, '/tmp')
    expect(list.output).toContain('Due: Sun 2026-12-20 09:00 EST (reminder)')
    expect(list.output).toContain('Due: Sat 2026-12-19 17:00 EST (wake)')
  })
})

describe('reminders', () => {
  test('delivered verbatim to the principal at the time, with no model call', async () => {
    const { tools, store, runner, discord, provider } = setup({ principal: true })
    const text = 'Call Nina about the *lease* — she said "before 6".'
    const id = idOf((await add(tools, { name: 'nina', remind: text, at: 'in 1h' })).output)

    runner.start()
    await Bun.sleep(50)
    expect(discord.sent).toHaveLength(0)

    setSystemTime(new Date(NOW + 3_600_000))
    await until(() => store.get(id)?.status === 'done')

    expect(discord.sent).toHaveLength(1)
    const sent = discord.sent[0] as Sent
    expect(sent.to).toBe('dm:42')
    expect(sent.text).toContain('[reminder] nina')
    expect(sent.text).toContain(text)
    expect(sent.text).toContain('set by juno from session discord:dm:42')
    expect(sent.text).not.toContain('late')
    expect(provider.requests).toHaveLength(0)
    expect(store.getRecentRuns(id)[0]?.status).toBe('success')
  })

  test('with no principal it goes to the task channel', async () => {
    const { tools, store, runner, api } = setup({ taskChannel: true })
    const created = await add(tools, { remind: 'stretch', at: 'in 5m' })
    expect(created.output).toContain('sent verbatim to api:api:default')
    const id = idOf(created.output)
    setSystemTime(new Date(NOW + 5 * 60_000))
    runner.start()
    await until(() => store.get(id)?.status === 'done')
    expect(api.sent).toHaveLength(1)
    expect(api.sent[0]?.to).toBe('api:default')
    expect(api.sent[0]?.text).toContain('stretch')
  })

  test('when the principal cannot be reached it falls back to the task channel', async () => {
    const { tools, store, runner, api } = setup({ principal: 'fail', taskChannel: true })
    const id = idOf((await add(tools, { remind: 'stretch', at: 'in 5m' })).output)
    setSystemTime(new Date(NOW + 5 * 60_000))
    runner.start()
    await until(() => store.get(id)?.status === 'done')
    expect(api.sent).toHaveLength(1)
  })

  test('over the hourly limit it is delayed, not dropped, then says it is late', async () => {
    const { tools, store, runner, discord, rateLimit } = setup({
      principal: true,
      maxPerHour: 1,
    })
    expect(rateLimit.take().ok).toBe(true) // the hour's one message is already spent
    const id = idOf((await add(tools, { name: 'pills', remind: 'take pills', at: 'in 5m' })).output)

    const due = NOW + 5 * 60_000
    setSystemTime(new Date(due))
    runner.start()
    await until(() => (store.get(id)?.nextRunAt ?? 0) === due + REMINDER_RETRY_MS)
    expect(discord.sent).toHaveLength(0)
    const waiting = store.get(id) as Task
    expect(waiting.status).toBe('active')
    expect(waiting.nextRunAt).toBe(due + REMINDER_RETRY_MS)
    expect(store.getRecentRuns(id)).toHaveLength(0)

    // An hour on, the slot has freed and the retry is due.
    setSystemTime(new Date(NOW + 65 * 60_000))
    await until(() => store.get(id)?.status === 'done')
    expect(discord.sent).toHaveLength(1)
    expect(discord.sent[0]?.text).toContain('[reminder, 1h late] pills')
    expect(discord.sent[0]?.text).toContain('take pills')
  })

  test('an overdue reminder is sent once, labelled late', async () => {
    const { tools, store, runner, discord } = setup({ principal: true })
    const id = idOf(
      (await add(tools, { name: 'call', remind: 'call the bank', at: 'in 1h' })).output,
    )
    // The instance was down: it comes back two hours after the due time.
    setSystemTime(new Date(NOW + 3 * 3_600_000))
    runner.start()
    await until(() => store.get(id)?.status === 'done')
    await Bun.sleep(60)
    expect(discord.sent).toHaveLength(1)
    expect(discord.sent[0]?.text).toContain('[reminder, 2h late] call')
  })
})

describe('wake-ups', () => {
  test('the prompt runs at the time, not before', async () => {
    const { tools, store, runner, provider } = setup({ principal: true })
    const id = idOf((await add(tools, { prompt: 'check the CI on main', at: 'in 2h' })).output)
    runner.start()
    await Bun.sleep(60)
    expect(provider.requests).toHaveLength(0)

    setSystemTime(new Date(NOW + 2 * 3_600_000))
    await until(() => store.get(id)?.status === 'done')
    expect(provider.requests.length).toBeGreaterThan(0)
    const user = JSON.stringify(provider.requests[0]?.messages)
    expect(user).toContain('check the CI on main')
    expect(user).not.toContain('Running late')
    expect(store.getRecentRuns(id)[0]?.result).toBe('woke up')
  })

  test('an overdue wake-up runs once and is told how late it is', async () => {
    const { tools, store, runner, provider } = setup({ principal: true })
    const id = idOf((await add(tools, { prompt: 'check the CI on main', at: 'in 1h' })).output)
    setSystemTime(new Date(NOW + 3 * 3_600_000))
    runner.start()
    await until(() => store.get(id)?.status === 'done')
    await Bun.sleep(60)
    expect(store.getRecentRuns(id)).toHaveLength(1)
    const user = JSON.stringify(provider.requests[0]?.messages)
    expect(user).toContain('Running late')
    expect(user).toContain('2h late')
    expect(user).toContain('check the CI on main')
  })
})
